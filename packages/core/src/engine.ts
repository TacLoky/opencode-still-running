import { randomUUID } from "node:crypto";
import { aggregateMetrics, matchesPlan, sharedInfrastructure, type SnapshotFilter, type AttributedProcessNode } from "@procscope/protocol";
import {
  createPlatformCollector,
  identity,
  NvidiaSmiProvider,
  SafeProcessTerminator,
  type HostRoot,
  type OsCollector,
  type RawProcessRecord,
  type GpuProvider,
} from "@procscope/collector";
import type {
  AttributionInfo,
  ChartQuery,
  HarnessEvent,
  SyncTabsRequest,
  SyncTabsResponse,
  LogQuery,
  KillTreeRequest,
  KillTreeResult,
  ProcessIdentity,
  OrphanAlert,
  ProcScopeSnapshot,
} from "@procscope/protocol";
import { AttributionEngine, flatten } from "./attribution.js";
import { OrphanDetector, type OrphanOptions } from "./orphan.js";
import { LogTailBuffer } from "./logs.js";
import { type HistoryQuery, RingTimeSeriesStore } from "./timeseries.js";

export interface ExternalProcessOwner {
  pid: number;
  startedAt?: number;
  sessionId: string;
  sessionTitle?: string | null;
  toolName?: string | null;
  harness?: "opencode";
}
export type ExternalProcessOwnerProvider = () => Iterable<ExternalProcessOwner>;
export interface EngineOptions {
  externalOwners?: ExternalProcessOwnerProvider;
  localOpenCode?: boolean;
  hostRoots?: readonly HostRoot[];
  autoDiscoverAgents?: boolean;
  hostRootPids?: readonly number[];
  collector?: OsCollector;
  gpu?: GpuProvider | null;
  orphan?: OrphanOptions;
  activeIntervalMs?: number;
  idleIntervalMs?: number;
  killGraceMs?: number;
  tokenTtlMs?: number;
  onError?: (error: unknown) => void;
}
type Target = Pick<KillTreeRequest, "pid" | "startedAt" | "sessionId" | "force" | "allowShared" | "allowUnlinked">;
const scope = (r: Target) => JSON.stringify([r.pid, r.startedAt, r.sessionId, r.force ?? false,
  r.allowUnlinked ?? false, r.allowShared ?? false]);
export function filterSnapshot(snapshot: ProcScopeSnapshot, filter: SnapshotFilter): ProcScopeSnapshot {
  const roots: AttributedProcessNode[] = [];
  const stack = snapshot.roots.map((node) => ({ node, dest: roots })).reverse();
  while (stack.length) {
    const { node, dest } = stack.pop()!;
    const { harness, sessionId } = node.attribution;
    let children = dest;
    if (
      (!filter.harness || harness === filter.harness) &&
      (!filter.sessionId || sessionId === filter.sessionId) &&
      (!filter.closedSessionsOnly || node.attribution.sessionClosedAt !== null) &&
      (!filter.orphan || node.orphan === filter.orphan)
    ) {
      children = [];
      dest.push({ ...node, children });
    }
    for (let i = node.children.length - 1; i >= 0; i--)
      stack.push({ node: node.children[i]!, dest: children });
  }
  const samples = flatten(roots).map((n) => n.sample);
  const visible = new Set(samples.map(identity));
  return {
    timestamp: snapshot.timestamp,
    roots,
    totals: aggregateMetrics(samples),
    alerts: snapshot.alerts.filter((a) => visible.has(identity(a))),
  };
}

export class ProcScopeEngine {
  private latest?: { value: ProcScopeSnapshot; at: number; titlesChanged?: boolean };
  // Native shell events may supply an exact OS identity outside the host tree.
  // Probe once; collectors track surviving identities after the first sample.
  private probes = new Set<number>();
  private fixed: readonly (number | HostRoot)[];
  private discovered: HostRoot[] = [];
  private protectedRoots: number[] = [];
  private sampleRoots: number[];
  getCachedSnapshot(filter?: SnapshotFilter): ProcScopeSnapshot | null {
    const value = this.latest?.value;
    return value && filter ? filterSnapshot(value, filter) : value ?? null;
  }
  async getLatestSnapshot(filter?: SnapshotFilter) {
    if (this.disposed) throw new Error("engine disposed");
    // Coalesce inventory/rename bursts and refresh labels without sampling the OS
    // or mutating snapshots already handed to callers.
    if (this.latest?.titlesChanged) {
      const copy = filterSnapshot(this.latest.value, {});
      let changed = false;
      for (const node of flatten(copy.roots)) {
        const { sessionId, harness, sessionTitle } = node.attribution;
        const title = sessionId && harness && this.attribution.session(sessionId, harness)?.title;
        if (title && title !== sessionTitle) {
          node.attribution = { ...node.attribution, sessionTitle: title };
          changed = true;
        }
      }
      if (changed) this.latest.value = copy;
      this.latest.titlesChanged = false;
    }
    const value =
      this.latest && Date.now() - this.latest.at < (this.options.activeIntervalMs ?? 1500)
        ? this.latest.value
        : await this.snapshot();
    return filter ? filterSnapshot(value, filter) : value;
  }
  private collector: OsCollector;
  private gpu: GpuProvider | null;
  private attribution: AttributionEngine;
  private orphan: OrphanDetector;
  private terminator: SafeProcessTerminator;
  private series = new RingTimeSeriesStore();
  private tail = new LogTailBuffer();
  private tokens = new Map<
    string,
    { scope: string; expires: number; preview?: ProcessIdentity[] }
  >();
  private owners = new Map<string, AttributionInfo>();
  private snapshots = new Set<(snapshot: ProcScopeSnapshot) => void>();
  private alerts = new Set<(alert: OrphanAlert) => void>();
  private pending?: Promise<ProcScopeSnapshot>;
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private disposed = false;
  private killing?: Promise<KillTreeResult>;
  private closing?: Promise<void>;
  setHostRoots(roots: readonly HostRoot[]) {
    this.fixed = [...roots];
    this.updateRoots(this.discovered);
  }
  private updateRoots(found: HostRoot[]) {
    this.discovered = found;
    const merged = new Map<number, HostRoot | number>();
    for (const r of [...this.fixed, ...found]) merged.set(typeof r === "number" ? r : r.pid, r);
    for (const r of this.fixed) if (typeof r !== "number") merged.set(r.pid, r);
    this.protectedRoots.splice(0, this.protectedRoots.length, ...merged.keys());
    this.attribution.setHostRoots([...merged.values()]);
  }
  constructor(private options: EngineOptions = {}) {
    this.fixed =
      options.hostRoots ?? options.hostRootPids ?? (options.autoDiscoverAgents ? [] : [process.pid]);
    const roots = this.protectedRoots;
    roots.push(...this.fixed.map((r) => (typeof r === "number" ? r : r.pid)));
    this.sampleRoots = [...roots];
    this.collector =
      options.collector ??
      createPlatformCollector({ hostRootPids: this.sampleRoots, localOpenCode: !!options.localOpenCode });
    this.gpu = options.gpu === undefined ? new NvidiaSmiProvider() : options.gpu;
    this.attribution = new AttributionEngine(this.fixed, 3000, !!options.localOpenCode);
    this.orphan = new OrphanDetector(options.orphan);
    this.terminator = new SafeProcessTerminator(this.collector, {
      hostRootPids: roots,
      graceMs: options.killGraceMs ?? 1000,
    });
  }
  // Host timestamps are approximate. Never use them as the OS identity for a kill.
  private shellHints = new Map<number, Extract<HarnessEvent, { type: "shell.spawn" }>>();
  observeShell(event: Extract<HarnessEvent, { type: "shell.spawn" }>) {
    if (event.pid <= 4 || this.shellHints.size >= 256) return;
    this.shellHints.set(event.pid, event);
    this.probes.add(event.pid);
    // Sample while the shell is still alive: the idle tick may come after
    // it has exited and its children have already detached.
    if (this.options.localOpenCode && !this.killing)
      void this.snapshot().catch(error => this.options.onError?.(error));
  }
  // Each renderer can attest only to its own tabs. A missing renderer or
  // failed inventory never contributes a close vote.
  private observers = new Map<string, { sequence: number; open: Set<string> }>();
  private overflow = false;
  private tabClosures = new Set<string>();
  syncOpenTabs(req: SyncTabsRequest): SyncTabsResponse {
    const { observer, sequence } = req;
    // Legacy, unsequenced clients may still read counts, never change state.
    if (!observer?.trim() || observer.length > 128 || sequence === undefined ||
        !Number.isSafeInteger(sequence) || sequence <= 0)
      return this.tabCounts();
    const prior = this.observers.get(observer);
    if (prior && sequence <= prior.sequence) return this.tabCounts();
    const timestamp = Date.now();
    const base = (sessionId: string) => ({ version: 1, harness: "opencode", sessionId, timestamp }) as const;
    if (!prior && this.observers.size >= 128) {
      // Evicting any watermark permits stale reports to replay. Instead fail
      // closed until this service instance is disposed, including prior guesses.
      if (!this.overflow) {
        this.overflow = true;
        for (const id of this.tabClosures)
          if (this.attribution.session(id)?.closedReason === "tab-closed")
            this.ingest({ ...base(id), type: "session.reopened", reason: "tab-opened" });
        this.tabClosures.clear();
      }
      return this.tabCounts();
    }
    const open = new Set(req.tabsEnabled ? req.openSessionIds : []);
    if (req.activeSessionId) open.add(req.activeSessionId);
    const inventory = req.tabsEnabled && (open.size > 0 || req.draftVisible === true);
    // A gap advances only the watermark; silence cannot retract an open vote.
    this.observers.set(observer, {
      sequence, open: inventory || req.activeSessionId ? open : prior?.open ?? new Set(),
    });
    if (!inventory && !req.activeSessionId) return this.tabCounts();
    for (const [id, title] of Object.entries(req.sessionTitles ?? {})) {
      if (open.has(id) && title && this.attribution.session(id)?.title !== title)
        this.ingest({ ...base(id), type: "session.update", title });
    }
    if (inventory && !this.overflow) for (const id of req.closedSessionIds ?? []) {
      if (!prior?.open.has(id) || open.has(id)) continue;
      if ([...this.observers.values()].some(window => window.open.has(id))) continue;
      if (this.attribution.session(id)?.status !== "closed") {
        this.ingest({ ...base(id), type: "session.end", reason: "tab-closed" });
        this.tabClosures.add(id);
      }
    }
    for (const id of open) {
      this.tabClosures.delete(id);
      if (this.attribution.session(id)?.closedReason === "tab-closed")
        this.ingest({ ...base(id), type: "session.reopened", reason: "tab-opened" });
    }
    return this.tabCounts();
  }
  private tabCounts(): SyncTabsResponse {
    let confirmedOrphanCount = 0;
    for (const n of flatten(this.latest?.value.roots ?? [])) {
      const a = n.attribution;
      if (
        a.harness === "opencode" &&
        a.sessionId &&
        n.orphan === "confirmed" &&
        a.sessionClosedAt !== null &&
        this.attribution.session(a.sessionId)?.closedAt === a.sessionClosedAt
      )
        confirmedOrphanCount++;
    }
    return { closedSessionCount: this.attribution.closedCount(), confirmedOrphanCount };
  }
  hasSessionTitle(sessionId: string, harness: string) {
    return !!this.attribution.session(sessionId, harness)?.title?.trim();
  }
  ingest(e: HarnessEvent) {
    if (e.type === "tool.end") {
      for (const [pid, hint] of this.shellHints) {
        if (hint.sessionId === e.sessionId && hint.toolId === e.toolId && hint.harness === e.harness)
          this.shellHints.delete(pid);
      }
    }
    if ((e.type === "session.end" || e.type === "session.reopened") && this.latest) this.latest.at = 0;
    if ((e.type === "session.start" || e.type === "session.update") && e.title && this.latest)
      this.latest.titlesChanged = true;
    if (e.type === "shell.spawn" && e.pid > 4 && e.pid <= 0x7fffffff && this.probes.size < 256)
      this.probes.add(e.pid);
    this.attribution.ingest(e);
    this.orphan.ingest(e);
    if (e.type === "log.chunk")
      for (const text of e.text.split(/\r?\n/))
        this.tail.append(e.sessionId, { text, stream: e.stream, pid: e.pid, timestamp: e.timestamp });
  }
  history(q: HistoryQuery = {}) {
    return this.series.query(q);
  }
  chart(q: ChartQuery) {
    return this.series.charts.query(q);
  }
  logs(q: LogQuery) {
    return this.tail.query(q);
  }
  onSnapshot(fn: (s: ProcScopeSnapshot) => void) {
    this.snapshots.add(fn);
    return () => this.snapshots.delete(fn);
  }
  onOrphan(fn: (a: OrphanAlert) => void) {
    this.alerts.add(fn);
    return () => this.alerts.delete(fn);
  }
  snapshot() {
    if (this.disposed) return Promise.reject(new Error("engine disposed"));
    return (this.pending ??= this.collect().finally(() => {
      delete this.pending;
    }));
  }
  private readOwners(rows: readonly RawProcessRecord[]) {
    const owners = new Map<string, Pick<AttributionInfo, "sessionId" | "toolName">>();
    if (!this.options.externalOwners) return owners;
    const sampled = new Map(rows.map(row => [row.pid, row]));
    let count = 0;
    try {
      for (const entry of this.options.externalOwners()) {
        if (++count > 512) break;
        try {
          const { pid, startedAt, sessionId, sessionTitle, toolName, harness } = entry;
          if (!Number.isSafeInteger(pid) || pid <= 4 || typeof sessionId !== "string" ||
              !sessionId.trim() || sessionId.length > 256 || (harness !== undefined && harness !== "opencode")) continue;
          const row = sampled.get(pid);
          if (!row || this.protectedRoots.includes(pid) || sharedInfrastructure(row.name, row.commandLine) ||
              (startedAt !== undefined && (!Number.isFinite(startedAt) || Math.abs(row.startedAt - startedAt) > 10000))) continue;
          const key = identity(row);
          if (owners.has(key)) continue;
          if (typeof sessionTitle === "string" && sessionTitle.trim() && !this.hasSessionTitle(sessionId, "opencode"))
            this.ingest({ version: 1, harness: "opencode", timestamp: Date.now(), sessionId,
              type: "session.update", title: sessionTitle.trim().slice(0, 256) });
          owners.set(key, { sessionId, toolName: typeof toolName === "string" ? toolName.trim().slice(0, 128) || null : null });
        } catch { /* Ignore malformed or throwing records. */ }
      }
    } catch { /* Providers are optional, never a dependency of sampling. */ }
    return owners;
  }
  private async collect() {
    const gpu = await this.gpu?.sample().catch((e) => {
      this.options.onError?.(e);
      return null;
    });
    if (this.options.autoDiscoverAgents && this.collector.discoverAgentRoots)
      this.updateRoots(await this.collector.discoverAgentRoots());
    // Never feed a previously discovered PID back as a trusted root. The worker
    // validates the daemon and reads its creation time on the same handle.
    const roots = this.options.localOpenCode
      ? this.fixed.map((r) => (typeof r === "number" ? r : r.pid))
      : this.protectedRoots;
    // Probes expand sampling only. They are never host boundaries or protected roots.
    this.sampleRoots.splice(0, this.sampleRoots.length, ...roots, ...this.probes);
    this.probes.clear();
    const rows = await this.collector.sample();
    if (this.options.localOpenCode) {
      this.updateRoots(rows.filter((p) => p.ptyHost).map((p) => ({ pid: p.pid, harness: "opencode" })));
    }
    for (const [pid, hint] of this.shellHints) {
      const row = rows.find((p) => p.pid === pid);
      if (Date.now() - hint.timestamp > 10000) this.shellHints.delete(pid);
      else if (row && Math.abs(row.startedAt - hint.startedAt) <= 5000) {
        this.ingest({ ...hint, startedAt: row.startedAt });
        this.shellHints.delete(pid);
      } else this.probes.add(pid);
    }
    // The GPU provider caches by PID. Never give a replacement process the
    // old process's cached measurement or turn a missing observation into 0.
    const gpuAt = this.gpu instanceof NvidiaSmiProvider ? this.gpu.sampledAt : Infinity;
    const samples = gpu ? rows.map((p) => ({
      ...p, gpu: p.startedAt <= gpuAt ? gpu.get(p.pid) ?? null : null,
    })) : rows;
    const snapshot = this.orphan.update(this.attribution.attribute(samples, Date.now(), this.readOwners(rows)));
    this.owners = new Map(flatten(snapshot.roots).map((n) => [identity(n.sample), { ...n.attribution }]));
    this.series.append(snapshot);
    this.latest = { value: snapshot, at: Date.now() };
    for (const a of snapshot.alerts) for (const fn of this.alerts) fn(a);
    for (const fn of this.snapshots) fn(snapshot);
    return snapshot;
  }
  issueKillToken(target: Target) {
    if (this.disposed) throw new Error("engine disposed");
    const now = Date.now();
    for (const [key, t] of this.tokens) if (t.expires <= now) this.tokens.delete(key);
    const token = randomUUID();
    this.tokens.set(token, { scope: scope(target), expires: now + (this.options.tokenTtlMs ?? 30000) });
    return token;
  }
  async killTree(req: KillTreeRequest) {
    const token = req.dryRun ? undefined : this.tokens.get(req.confirmationToken);
    if (!req.dryRun) this.tokens.delete(req.confirmationToken);
    if (this.disposed || this.killing) throw new Error("engine unavailable");
    try {
      // A new or recycled descendant must not inherit an earlier confirmation,
      // even if a later collection assigned it to the same session.
      const agreed = (frame: ProcScopeSnapshot | undefined, plan: Pick<KillTreeResult, "identities" | "candidates">) => {
        const root = flatten(frame?.roots ?? []).find(n => n.sample.pid === req.pid);
        return !!root && matchesPlan(root, plan) && flatten([root]).every(({ attribution: a }) =>
          a.sessionId === req.sessionId && a.harness === root.attribution.harness &&
          (req.sessionId === null ? req.allowUnlinked === true && a.harness === "opencode" :
            a.confidence >= 0.95 && ["pid-lineage", "inherited-detached", "env-token"].includes(a.method)));
      };
      const identities = token?.preview;
      const source = this.latest?.value;
      this.killing = (async () => {
        const preview = identities && new Map(identities.map(p => [identity(p), p.parentPid]));
        // A changed attribution/parent in the ownership refresh is a veto even
        // if the next raw planning sample happens to resemble the old tree.
        const exact = identities && agreed(await this.snapshot(), {
          identities, candidates: identities.map(p => p.pid),
        });
        const owners = preview ? new Map([...this.owners].filter(([key]) => preview.has(key))) : this.owners;
        return this.terminator.killTree(
          { ...req }, owners,
          !!token && token.scope === scope(req) && token.expires > Date.now() && !!exact,
          preview,
        );
      })();
      const result = await this.killing;
      if (!req.dryRun && this.latest) this.latest.at = 0;
      if (req.dryRun && result.candidates.length && !result.blocked.length && !this.disposed) {
        if (!agreed(source, result) || (source !== this.latest?.value && !agreed(this.latest?.value, result))) {
          result.blocked.push({ pid: req.pid, code: "confirmation-required" });
        } else {
          result.confirmationToken = this.issueKillToken(req);
          this.tokens.get(result.confirmationToken)!.preview = result.identities!.map(p => ({ ...p }));
        }
      }
      return result;
    } finally {
      delete this.killing;
    }
  }
  start() {
    if (this.running || this.disposed) return;
    this.running = true;
    const tick = async () => {
      let active = false;
      try {
        active = flatten((await this.snapshot()).roots).some((n) => n.attribution.sessionId !== null);
      } catch (e) {
        if (!this.disposed) this.options.onError?.(e);
      }
      if (!this.disposed)
        this.timer = setTimeout(
          tick,
          active ? (this.options.activeIntervalMs ?? 1500) : (this.options.idleIntervalMs ?? 5000),
        );
    };
    void tick();
  }
  dispose() {
    return (this.closing ??= this.close());
  }
  private async close() {
    this.disposed = true;
    clearTimeout(this.timer);
    this.snapshots.clear();
    this.alerts.clear();
    this.tokens.clear();
    // An already authorized termination still needs the live collector for its identity checks.
    await this.killing?.catch(() => {});
    await Promise.all([this.collector.dispose(), this.gpu?.dispose(), this.pending?.catch(() => {})]);
  }
}
