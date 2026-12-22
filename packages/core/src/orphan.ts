import { identity } from "@procscope/collector";
import type { HarnessEvent, ProcScopeSnapshot } from "@procscope/protocol";
import { flatten } from "./attribution.js";
export interface OrphanOptions {
  closedSuspectedMs?: number;
  closedGraceMs?: number;
  softDelayMs?: number;
  graceMs?: number;
  allowlist?: readonly RegExp[];
}
export class OrphanDetector {
  private ends = new Map<string, number>();
  private emitted = new Map<string, number>();
  constructor(private options: OrphanOptions = {}) {}
  ingest(e: HarnessEvent) {
    const key = JSON.stringify([e.harness, e.sessionId, "toolId" in e ? e.toolId : null]);
    if (e.type === "session.reopened" || e.type === "session.start" || e.type === "tool.start")
      this.ends.delete(key);
    if ((e.type === "session.end" || e.type === "tool.end") && !this.ends.has(key))
      this.ends.set(key, e.timestamp);
  }
  update(snapshot: ProcScopeSnapshot) {
    const now = snapshot.timestamp;
    const live = new Set<string>();
    const nodes = flatten(snapshot.roots);
    for (const { sample } of nodes) live.add(identity(sample));
    for (const key of this.emitted.keys()) if (!live.has(key)) this.emitted.delete(key);
    for (const node of nodes) {
      const { sample, attribution: a } = node;
      node.orphan = "active";
      if (
        !a.sessionId ||
        this.options.allowlist?.some((re) =>
          [sample.name, sample.commandLine, a.command].some((s) => {
            re.lastIndex = 0;
            return s && re.test(s);
          }),
        )
      )
        continue;
      const end = (tool: string | null) =>
        this.ends.get(JSON.stringify([a.harness, a.sessionId, tool])) ?? Infinity;
      const closedAt = a.sessionClosedAt ?? end(null);
      const closed = Number.isFinite(closedAt);
      const since = closed ? closedAt : end(a.toolId);
      const age = now - since;
      const delay = closed ? (this.options.closedSuspectedMs ?? 1000) : (this.options.softDelayMs ?? 2000);
      const confirm = closed ? (this.options.closedGraceMs ?? 3000) : delay + (this.options.graceMs ?? 5000);
      const key = identity(sample);
      if (age < delay) {
        this.emitted.delete(key);
        continue;
      }
      node.orphan = age < confirm ? "suspected" : "confirmed";
      if (node.orphan === "confirmed" && this.emitted.get(key) !== since) {
        this.emitted.set(key, since);
        snapshot.alerts.push({
          pid: sample.pid,
          startedAt: sample.startedAt,
          sessionId: a.sessionId,
          detectedAt: now,
          sessionTitle: a.sessionTitle,
          closedReason: a.sessionClosedReason,
          processName: sample.name,
          reason: "Process survived tool or session end",
        });
      }
    }
    return snapshot;
  }
}
