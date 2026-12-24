import type {
  AttributionInfo,
  KillTreeRequest,
  KillTreeResult,
  KillGuardrailCode,
  ProcessSample,
} from "@procscope/protocol";
import { setTimeout as wait } from "node:timers/promises";
import { identity, type OsCollector, type TerminateOptions } from "./types.js";
import { output } from "./platform/unix.js";
import { isCoreProtected, isSharedService } from "@procscope/protocol";

export function protectedPids(
  rows: readonly ProcessSample[],
  hostPid = process.pid,
  roots: readonly number[] = [],
) {
  const parents = new Map(rows.map((p) => [p.pid, p.parentPid]));
  const protectedSet = new Set<number>();
  for (let p of [process.pid, hostPid, ...roots]) {
    while (p && !protectedSet.has(p)) {
      protectedSet.add(p);
      p = parents.get(p) ?? 0;
    }
  }
  return protectedSet;
}
type Owners = ReadonlyMap<string, AttributionInfo>;
export function planKill(
  req: KillTreeRequest,
  rows: readonly ProcessSample[],
  owners: Owners,
  confirmed = false,
  opts: TerminateOptions = {},
) {
  const result: KillTreeResult = { dryRun: req.dryRun, candidates: [], blocked: [], killed: [] };
  const blocked = protectedPids(rows, opts.hostPid, opts.hostRootPids);
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  if (byPid.size !== rows.length) {
    result.blocked.push({ pid: req.pid, code: "confirmation-required" });
    return result;
  }
  function guard(pid: number): KillGuardrailCode | undefined {
    const p = byPid.get(pid);
    if (pid <= 4 || blocked.has(pid) || (p && isCoreProtected(p.name)))
      return "protected";
    if (!p) return "not-found";
    if (isSharedService(p.name, p.commandLine) && req.allowShared !== true) return "protected";
    if (pid === req.pid && !(Math.abs(req.startedAt - p.startedAt) <= (opts.toleranceMs ?? 0)))
      return "pid-reused";
    const a = owners.get(identity(p));
    if (a?.sessionId && a.sessionId !== req.sessionId) return "wrong-session";
    if (a?.sessionId && a.harness !== owners.get(identity(byPid.get(req.pid)!))?.harness) return "wrong-session";
    if (req.sessionId === null) {
      if (req.allowUnlinked !== true || a?.harness !== "opencode" || a.sessionId !== null)
        return "weak-attribution";
    } else if (
      !a?.sessionId ||
      !["pid-lineage", "inherited-detached", "env-token"].includes(a.method) ||
      !(a.confidence >= 0.95)
    )
      return "weak-attribution";
    if (!req.dryRun && !confirmed) return "confirmation-required";
  }
  const seen = new Set<number>();
  function visit(pid: number) {
    if (seen.has(pid)) return;
    seen.add(pid);
    const code = guard(pid);
    if (code) {
      result.blocked.push({ pid, code });
      return;
    }
    for (const child of rows)
      if (child.parentPid === pid && child.startedAt >= byPid.get(pid)!.startedAt) visit(child.pid);
    result.candidates.push(pid);
  }
  visit(req.pid);
  if (req.dryRun && !result.blocked.length) {
    result.identities = result.candidates.map(pid => {
      const { startedAt, parentPid } = byPid.get(pid)!;
      return { pid, startedAt, parentPid };
    });
  }
  return result;
}
export class SafeProcessTerminator {
  constructor(
    private collector: OsCollector,
    private options: TerminateOptions = {},
  ) {}
  private async signal(pid: number, force: boolean) {
    if (process.platform === "win32") {
      await output(
        "taskkill.exe",
        ["/PID", String(pid), ...(force ? ["/F"] : [])],
        new AbortController().signal,
      );
    } else process.kill(pid, force ? "SIGKILL" : "SIGTERM");
  }
  async killTree(
    req: KillTreeRequest,
    owners: Owners,
    confirmed = false,
    preview?: ReadonlyMap<string, number | null>,
  ) {
    const rows = await this.collector.sample();
    const plan = planKill(req, rows, owners, confirmed, this.options);
    // Do not let a recursive OS kill bypass any descendant guard.
    if (req.dryRun || plan.blocked.length) return plan;
    if (req.sessionId === null && !preview) {
      plan.blocked.push({ pid: req.pid, code: "confirmation-required" });
      return plan;
    }
    if (
      preview &&
      (preview.size !== plan.candidates.length ||
        plan.candidates.some((pid) => {
          const row = rows.find((p) => p.pid === pid)!;
          return preview.get(identity(row)) !== row.parentPid;
        }))
    ) {
      plan.blocked.push({ pid: req.pid, code: "confirmation-required" });
      return plan;
    }
    const remaining = new Set(plan.candidates);
    for (const pid of plan.candidates) {
      const target = rows.find((p) => p.pid === pid)!;
      const verify = async () => {
        const current = await this.collector.sample();
        const p = current.find((r) => r.pid === pid);
        if (!p) return false;
        if (identity(p) !== identity(target)) {
          plan.blocked.push({ pid, code: "pid-reused" });
          return false;
        }
        // Recheck the remaining tree, not just this leaf. A new sibling
        // between the planning sample and the first signal vetoes the stop.
        if (preview) {
          const fresh = planKill(req, current, owners, confirmed, this.options);
          if (fresh.blocked.length || fresh.candidates.length !== remaining.size ||
            fresh.candidates.some(id => !remaining.has(id)) ||
            current.some(row => remaining.has(row.pid) && preview.get(identity(row)) !== row.parentPid)) {
            plan.blocked.push(...(fresh.blocked.length ? fresh.blocked :
              [{ pid, code: "confirmation-required" as const }]));
            return false;
          }
        }
        if (
          p.parentPid !== target.parentPid ||
          !owners.has(identity(p))
        ) {
          plan.blocked.push({ pid, code: "confirmation-required" });
          return false;
        }
        if (
          protectedPids(current, this.options.hostPid, this.options.hostRootPids).has(pid) ||
          pid <= 4 || isCoreProtected(p.name) ||
          (isSharedService(p.name, p.commandLine) && req.allowShared !== true)
        ) {
          plan.blocked.push({ pid, code: "protected" });
          return false;
        }
        if (current.some((c) => c.parentPid === pid && c.startedAt >= p.startedAt)) {
          plan.blocked.push({ pid, code: "confirmation-required" });
          return false;
        }
        return true;
      };
      const gone = async (ms: number) => {
        const until = Date.now() + ms;
        do {
          if (!(await verify())) return true;
          await wait(40);
        } while (Date.now() < until);
        return false;
      };
      if (!(await verify())) {
        if (plan.blocked.length) break;
        plan.blocked.push({ pid, code: "not-found" });
        break;
      }
      if (!req.force) {
        await this.signal(pid, false).catch(() => {});
        if (await gone(this.options.graceMs ?? 1000)) {
          if (plan.blocked.length) break;
          plan.killed.push(pid);
          remaining.delete(pid);
          continue;
        }
      }
      if (await verify()) await this.signal(pid, true).catch(() => {});
      if (plan.blocked.length) break;
      if (!(await gone(1000))) plan.blocked.push({ pid, code: "permission-denied" });
      if (plan.blocked.length) break;
      plan.killed.push(pid);
      remaining.delete(pid);
    }
    return plan;
  }
}
