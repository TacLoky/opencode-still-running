import type { HostRoot } from "@procscope/collector";
import { identity, type RawProcessRecord } from "@procscope/collector";
import {
  aggregateMetrics,
  sharedInfrastructure,
  isOpenCodeHost,
  type AttributionInfo,
  type HarnessEvent,
  type AttributedProcessNode,
  type ProcScopeSnapshot,
} from "@procscope/protocol";

const empty: AttributionInfo = {
  sessionTitle: null,
  sessionClosedAt: null,
  sessionClosedReason: null,
  method: "unattributed",
  sessionId: null,
  harness: null,
  confidence: 0,
  agentId: null,
  toolId: null,
  toolName: null,
  command: null,
  runId: null,
};
type Launch = { owner: AttributionInfo; start: number; cwd: string | null; ended?: number };
type RootOptions = { hostRoots?: readonly HostRoot[]; hostRootPids?: readonly number[] };
export function flatten(roots: AttributedProcessNode[]) {
  const nodes = [...roots];
  for (const node of nodes) nodes.push(...node.children);
  return nodes;
}
export class AttributionEngine {
  private previous = new Map<string, AttributionInfo>();
  private launches: Launch[] = [];
  private spawns = new Map<string, Launch>();
  constructor(
    roots: readonly (number | HostRoot)[] | RootOptions = [process.pid],
    private windowMs = 3000,
    private localOpenCode = false,
  ) {
    this.setHostRoots("map" in roots ? roots : (roots.hostRoots ?? roots.hostRootPids ?? [process.pid]));
  }
  private hostRootPids: number[] = [];
  private tags = new Map<number, HostRoot["harness"]>();
  setHostRoots(roots: readonly (number | HostRoot)[]) {
    this.tags.clear();
    this.hostRootPids = roots.map((r) => {
      if (typeof r === "number") return r;
      this.tags.set(r.pid, r.harness);
      return r.pid;
    });
  }
  private sessions = new Map<
    string,
    {
      title: string | null;
      cwd: string | null;
      status: "open" | "closed";
      closedAt: number | null;
      closedReason: string | null;
    }
  >();
  session(sessionId: string, harness: string = "opencode") {
    return this.sessions.get(harness + ":" + sessionId);
  }
  closedCount() {
    let count = 0;
    for (const [key, s] of this.sessions) if (key.startsWith("opencode:") && s.status === "closed") count++;
    return count;
  }
  ingest(e: HarnessEvent) {
    const key = e.harness + ":" + e.sessionId;
    if (!this.sessions.has(key))
      this.sessions.set(key, { title: null, cwd: null, status: "open", closedAt: null, closedReason: null });
    const session = this.sessions.get(key)!;
    if ("title" in e && e.title) session.title = e.title;
    if ("cwd" in e && e.cwd && (!session.cwd || e.type === "session.start")) session.cwd = e.cwd;
    if (e.type === "session.end") {
      session.status = "closed";
      session.closedAt ??= e.timestamp;
      session.closedReason = e.reason;
    } else if (e.type === "session.start" || e.type === "session.reopened") {
      session.status = "open";
      session.closedAt = null;
      session.closedReason = null;
    }
    const same = (l: Launch) => l.owner.harness === e.harness && l.owner.sessionId === e.sessionId;
    if (e.type === "tool.end" || e.type === "session.end") {
      for (const l of this.launches)
        if (same(l) && (e.type === "session.end" || l.owner.toolId === e.toolId)) l.ended ??= e.timestamp;
      return;
    }
    if (e.type !== "shell.prepare" && e.type !== "shell.spawn" && e.type !== "tool.start") return;
    const runId = "runId" in e ? e.runId : null;
    let prior: Launch | undefined;
    if (e.type !== "tool.start") {
      if (runId) prior = this.launches.findLast((l) => same(l) && runId === l.owner.runId);
      if (!prior && e.toolId)
        prior = this.launches.findLast(
          (l) => same(l) && e.toolId === l.owner.toolId && (!runId || !l.owner.runId),
        );
      if (!prior && e.type === "shell.prepare" && !e.toolId) {
        // A pre-spawn hook need not carry a tool ID. Never guess among concurrent tools.
        const active = this.launches.filter(
          (l) =>
            same(l) &&
            !l.owner.runId &&
            l.ended === undefined &&
            (!l.owner.command || e.command === l.owner.command) &&
            (!l.cwd || l.cwd === e.cwd) &&
            (!e.agentId || !l.owner.agentId || e.agentId === l.owner.agentId),
        );
        if (active.length === 1) prior = active[0];
      }
    }
    const owner: AttributionInfo = {
      ...empty,
      harness: e.harness,
      sessionId: e.sessionId,
      toolName: e.type === "tool.start" ? e.name : (prior?.owner.toolName ?? null),
      toolId: e.toolId ?? prior?.owner.toolId ?? null,
      runId: runId ?? prior?.owner.runId ?? null,
      agentId: "agentId" in e ? e.agentId : (prior?.owner.agentId ?? null),
      command: e.command ?? prior?.owner.command ?? null,
    };
    const launch: Launch = {
      owner,
      start: e.type === "tool.start" ? e.timestamp : e.startedAt,
      cwd: e.cwd ?? prior?.cwd ?? null,
      ...(session.closedAt !== null && { ended: session.closedAt }),
    };
    this.launches.push(launch);
    if (e.type === "shell.spawn") this.spawns.set(identity(e), launch);
  }
  private external: ReadonlyMap<string, Pick<AttributionInfo, "sessionId" | "toolName">> = new Map();
  private match(p: RawProcessRecord, inherited?: AttributionInfo): AttributionInfo {
    const key = identity(p);
    const anonymous = { ...empty, harness: "opencode" as const };
    if (this.localOpenCode && sharedInfrastructure(p.name, p.commandLine)) return anonymous;
    const token = p.envTokens;
    const env =
      token?.runId &&
      this.launches.findLast(
        (l) => l.owner.runId === token.runId && (!token.harness || token.harness === l.owner.harness),
      );
    if (env) return { ...env.owner, method: "env-token", confidence: 1 };
    const spawn = this.spawns.get(key);
    if (spawn) return { ...spawn.owner, method: "pid-lineage", confidence: 1 };
    const prior = this.previous.get(key);
    if (prior?.sessionId && prior.confidence >= 0.95) return prior;
    if (inherited?.sessionId)
      return { ...inherited, method: "pid-lineage", confidence: Math.min(0.95, inherited.confidence) };
    const hint = this.external.get(key);
    if (hint) return { ...anonymous, ...hint, method: "pid-lineage", confidence: 1 };
    // Command/time proximity is not ownership, especially for long-lived MCP workers.
    if (this.localOpenCode) return anonymous;
    const matches = this.launches.filter(
      (l) =>
        (!inherited?.harness || inherited.harness === l.owner.harness) &&
        p.startedAt >= l.start &&
        p.startedAt - l.start <= this.windowMs &&
        (l.ended === undefined || p.startedAt <= l.ended) &&
        (!l.cwd || !p.cwd || l.cwd === p.cwd) &&
        (!l.owner.command || !p.commandLine || p.commandLine.includes(l.owner.command)),
    );
    const exact = matches.filter((l) => l.owner.command && p.commandLine?.includes(l.owner.command));
    const options = exact.length ? exact : matches;
    const best = options.findLast((l) => l.owner.runId) ?? options.at(-1);
    if (
      !best ||
      options.some(
        (l) =>
          l.owner.sessionId !== best.owner.sessionId ||
          l.owner.harness !== best.owner.harness ||
          l.owner.toolId !== best.owner.toolId ||
          (l.owner.runId && l.owner.runId !== best.owner.runId),
      )
    )
      return prior?.sessionId ? prior : inherited?.harness ? { ...inherited, method: "pid-lineage" } : empty;
    return { ...best.owner, method: "window-heuristic", confidence: exact.length ? 0.8 : 0.45 };
  }
  attribute(rows: readonly RawProcessRecord[], timestamp = Date.now(), external: typeof this.external = new Map()): ProcScopeSnapshot {
    this.external = external;
    const byPid = new Map(rows.map((p) => [p.pid, p]));
    const children = new Map<number, RawProcessRecord[]>();
    for (const p of rows) {
      const parent = byPid.get(p.parentPid ?? 0);
      if (!parent || parent.startedAt > p.startedAt || this.hostRootPids.includes(p.pid)) continue;
      const list = children.get(parent.pid) ?? [];
      list.push(p);
      children.set(parent.pid, list);
    }
    const roots: AttributedProcessNode[] = [];
    const current = new Map<string, AttributionInfo>();
    const visited = new Set<string>();
    const attach = (p: RawProcessRecord, a: AttributionInfo, list: AttributedProcessNode[]) => {
      if (visited.has(identity(p))) return;
      visited.add(identity(p));
      if (this.localOpenCode && isOpenCodeHost(p.name)) {
        for (const child of children.get(p.pid) ?? []) attach(child, this.match(child), list);
        return;
      }
      const { envTokens: _, ptyHost: _pty, ...sample } = p;
      const session = a.sessionId && a.harness ? this.session(a.sessionId, a.harness) : undefined;
      const node: AttributedProcessNode = {
        sample: session?.cwd && !sample.cwd ? { ...sample, cwd: session.cwd } : sample,
        attribution: {
          ...a,
          sessionTitle: session?.title ?? null,
          sessionClosedAt: session?.closedAt ?? null,
          sessionClosedReason: session?.closedReason ?? null,
        },
        orphan: "active",
        children: [],
      };
      current.set(identity(p), a);
      list.push(node);
      for (const child of children.get(p.pid) ?? []) attach(child, this.match(child, a), node.children);
    };
    for (const root of this.hostRootPids) {
      const p = byPid.get(root);
      const harness = this.tags.get(root);
      if (p && this.localOpenCode) {
        // Roots are boundaries, not jobs or candidates for future detached recovery.
        for (const child of children.get(root) ?? []) attach(child, this.match(child), roots);
      } else if (p)
        attach(p, harness ? { ...empty, harness, confidence: 0.3, method: "pid-lineage" } : empty, roots);
    }
    // Never grant ownership of a newly probed external PID without the exact start time.
    for (const p of rows) {
      if (!this.localOpenCode && this.spawns.has(identity(p)) && !current.has(identity(p)))
        attach(p, this.match(p), roots);
    }
    // Start detached trees at the highest surviving previously owned node.
    for (const p of rows) {
      const a = this.previous.get(identity(p));
      if (
        !a ||
        (!this.localOpenCode && !a.sessionId) ||
        current.has(identity(p)) ||
        this.hostRootPids.includes(p.pid)
      )
        continue;
      const parent = byPid.get(p.parentPid ?? 0);
      if (
        parent &&
        parent.startedAt <= p.startedAt &&
        (this.localOpenCode
          ? this.previous.has(identity(parent))
          : this.previous.get(identity(parent))?.sessionId)
      )
        continue;
      const retain = a.sessionId && !(this.localOpenCode && sharedInfrastructure(p.name, p.commandLine));
      attach(p, retain ? { ...a, method: "inherited-detached" } : this.match(p), roots);
    }
    this.previous = current;
    this.launches = this.launches.filter(
      (l) => l.ended === undefined || timestamp - l.ended <= this.windowMs,
    );
    for (const [key, l] of this.spawns)
      if (!current.has(key) && timestamp - l.start > this.windowMs) this.spawns.delete(key);
    return { timestamp, roots, alerts: [], totals: aggregateMetrics(flatten(roots).map((n) => n.sample)) };
  }
}
