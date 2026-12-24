import type { HarnessId } from "./harness.js";
import type { LogLine } from "./metrics.js";
import type { AttributedProcessNode, OrphanStatus } from "./tree.js";

export const GUARDRAILS = [
  "not-found",
  "pid-reused",
  "protected",
  "wrong-session",
  "weak-attribution",
  "confirmation-required",
  "permission-denied",
] as const;
export type KillGuardrailCode = (typeof GUARDRAILS)[number];
export type KillTreeRequest = {
  force?: boolean;
  pid: number;
  startedAt: number;
  sessionId: string | null;
  allowUnlinked?: boolean;
  allowShared?: boolean;
} & ({ dryRun: true } | { dryRun: false; confirmationToken: string });
export type ProcessIdentity = { pid: number; startedAt: number; parentPid: number | null };
export interface KillTreeResult {
  /** From the actual planning sample, in the same leaf-first order as candidates. */
  identities?: ProcessIdentity[];
  confirmationToken?: string | null;
  dryRun: boolean;
  candidates: number[];
  killed: number[];
  blocked: { pid: number; code: KillGuardrailCode }[];
}
// Do not flatten a filtered or folded view here: every descendant, including
// anonymous and protected nodes, must be covered exactly once.
export function matchesPlan(root: AttributedProcessNode, plan: Pick<KillTreeResult, "identities" | "candidates">) {
  const { candidates, identities } = plan;
  if (!identities?.length || candidates.length !== identities.length || candidates.at(-1) !== root.sample.pid)
    return false;
  const index = new Map<number, number>();
  for (const [i, p] of identities.entries()) {
    if (!p || p.pid !== candidates[i] || index.has(p.pid) || !Number.isSafeInteger(p.pid) || p.pid <= 0 ||
        !Number.isSafeInteger(p.startedAt) || p.startedAt < 0 ||
        (p.parentPid !== null && (!Number.isSafeInteger(p.parentPid) || p.parentPid < 0))) return false;
    index.set(p.pid, i);
  }
  if (root.sample.parentPid !== null && index.has(root.sample.parentPid)) return false;
  const queue = [root];
  for (const node of queue) {
    const p = node.sample;
    const i = index.get(p.pid);
    if (i === undefined || identities[i]!.startedAt !== p.startedAt || identities[i]!.parentPid !== p.parentPid)
      return false;
    index.delete(p.pid);
    for (const child of node.children) {
      if (child.sample.parentPid !== p.pid || child.sample.startedAt < p.startedAt ||
          (index.get(child.sample.pid) ?? Infinity) >= i) return false;
      queue.push(child);
    }
  }
  return !index.size;
}
export interface LogQuery {
  sessionId: string;
  pid?: number;
  after?: string;
  limit: number;
}
export interface LogResponse {
  lines: LogLine[];
  nextCursor: string | null;
}
export interface SyncTabsRequest {
  observer?: string;
  sequence?: number;
  draftVisible?: boolean;
  /** Explicit removals only. An inventory is not evidence of closure. */
  closedSessionIds?: string[];
  openSessionIds: string[];
  activeSessionId?: string | null;
  tabsEnabled: boolean;
  sessionTitles?: Record<string, string>;
}
export const isOpenCodeHost = (name: string) =>
  /^(?:opencode(?:-desktop|-cli|-pty)?|conhost|OpenConsole)(?:\.exe)?$/i.test(name);

export function isCoreProtected(name: string) {
  return isOpenCodeHost(name) ||
    /^(?:system|registry|csrss|wininit|services|lsass|systemd|launchd|nvidia-smi)(?:\.exe)?$/i.test(name);
}
export function isSharedService(name: string, command?: string | null) {
  return (
    /(?:^|[\\/\s"._-])(?:mcp(?:server)?|language[-_]?server|lsp|tsserver|rust-analyzer|pyright|gopls|clangd)(?:[\\/\s"._-]|$)/i.test(
      `${name} ${command ?? ""}`,
    )
  );
}
export function sharedInfrastructure(name: string, command?: string | null) {
  return isCoreProtected(name) || isSharedService(name, command);
}
export interface SyncTabsResponse {
  closedSessionCount: number;
  confirmedOrphanCount: number;
}
export interface SnapshotFilter {
  harness?: HarnessId;
  sessionId?: string;
  orphan?: OrphanStatus;
  closedSessionsOnly?: boolean;
}
