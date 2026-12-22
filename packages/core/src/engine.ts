import { randomUUID } from "node:crypto";
import { aggregateMetrics, type SnapshotFilter, type AttributedProcessNode } from "@procscope/protocol";
import {
  createPlatformCollector,
  identity,
  NvidiaSmiProvider,
  SafeProcessTerminator,
  type HostRoot,
  type OsCollector,
  type GpuProvider,
} from "@procscope/collector";
import type {
  AttributionInfo,
  HarnessEvent,
  SyncTabsRequest,
  SyncTabsResponse,
  LogQuery,
  KillTreeRequest,
  KillTreeResult,
  OrphanAlert,
  ProcScopeSnapshot,
} from "@procscope/protocol";
import { AttributionEngine, flatten } from "./attribution.js";
import { OrphanDetector, type OrphanOptions } from "./orphan.js";
import { LogTailBuffer } from "./logs.js";
import { type HistoryQuery, RingTimeSeriesStore } from "./timeseries.js";

export interface EngineOptions {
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
type Target = Pick<KillTreeRequest, "pid" | "startedAt" | "sessionId" | "force">;
const scope = (r: Target) => JSON.stringify([r.pid, r.startedAt, r.sessionId, r.force ?? false]);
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
  private latest?: { value: ProcScopeSnapshot; at: number };
  // Native shell events may supply an exact OS identity outside the host tree.
  // Probe once; collectors track surviving identities after the first sample.
  private probes = new Set<number>();
  private fixed: readonly (number | HostRoot)[];
  private discovered: HostRoot[] = [];
  private protectedRoots: number[] = [];
  private sampleRoots: number[];
  async getLatestSnapshot(filter?: SnapshotFilter) {
    if (this.disposed) throw new Error("engine disposed");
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
    { scope: string; expires: number; preview?: Map<string, number | null> }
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
  }
  syncOpenTabs(req: SyncTabsRequest): SyncTabsResponse {
    const timestamp = Date.now();
    const base = (sessionId: string) => ({ version: 1, harness: "opencode", sessionId, timestamp }) as const;
    const open = new Set(req.openSessionIds);
    if (req.activeSessionId) open.add(req.activeSessionId);
    for (const [id, title] of Object.entries(req.sessionTitles ?? {})) {
      if (title && this.attribution.session(id)?.title !== title)
        this.ingest({ ...base(id), type: "session.update", title });
    }
    if (req.tabsEnabled) {
      for (const id of open.size ? (req.closedSessionIds ?? []) : []) {
        if (!open.has(id) && this.attribution.session(id)?.status !== "closed")
          this.ingest({ ...base(id), type: "session.end", reason: "tab-closed" });
      }
      for (const id of open)
        if (this.attribution.session(id)?.closedReason === "tab-closed")
          this.ingest({ ...base(id), type: "session.reopened", reason: "tab-opened" });
    }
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
  ingest(e: HarnessEvent) {
    if (e.type === "tool.end") {
      for (const [pid, hint] of this.shellHints) {
        if (hint.sessionId === e.sessionId && hint.toolId === e.toolId && hint.harness === e.harness)
          this.shellHints.delete(pid);
      }
    }
    if (e.type.startsWith("session.") && this.latest) this.latest.at = 0;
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
    if (this.options.localOpenCode) this.probes.clear();
    this.sampleRoots.splice(0, this.sampleRoots.length, ...roots, ...this.probes);
    this.probes.clear();
    const rows = await this.collector.sample();
    if (this.options.localOpenCode) {
      this.updateRoots(rows.filter((p) => p.ptyHost).map((p) => ({ pid: p.pid, harness: "opencode" })));
    }
    for (const [pid, hint] of this.shellHints) {
      const row = rows.find((p) => p.pid === pid);
      if (row && Math.abs(row.startedAt - hint.startedAt) <= 3000) {
        this.ingest({ ...hint, startedAt: row.startedAt });
        this.shellHints.delete(pid);
      } else if (Date.now() - hint.timestamp > 5000) this.shellHints.delete(pid);
      else this.probes.add(pid);
    }
    const fallback = this.gpu instanceof NvidiaSmiProvider && !this.gpu.available ? null : [];
    const samples = gpu ? rows.map((p) => ({ ...p, gpu: gpu.get(p.pid) ?? fallback })) : rows;
    const snapshot = this.orphan.update(this.attribution.attribute(samples));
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
    if (this.disposed || this.killing) throw new Error("engine unavailable");
    try {
      const token = req.dryRun ? undefined : this.tokens.get(req.confirmationToken);
      if (!req.dryRun) this.tokens.delete(req.confirmationToken);
      // A new or recycled descendant must not inherit an earlier confirmation,
      // even if a later collection assigned it to the same session.
      const preview = token?.preview;
      const source = this.latest?.value;
      const owners = preview ? new Map([...this.owners].filter(([key]) => preview.has(key))) : this.owners;
      this.killing = this.terminator.killTree(
        { ...req },
        owners,
        !!token && token.scope === scope(req) && token.expires > Date.now() && !!preview,
        preview,
      );
      const result = await this.killing;
      if (!req.dryRun && this.latest) this.latest.at = 0;
      if (req.dryRun && result.candidates.length && !result.blocked.length && !this.disposed) {
        result.confirmationToken = this.issueKillToken(req);
        const pids = new Set(result.candidates);
        this.tokens.get(result.confirmationToken)!.preview = new Map(
          flatten(source?.roots ?? [])
            .filter((n) => pids.has(n.sample.pid))
            .map((n) => [identity(n.sample), n.sample.parentPid]),
        );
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
