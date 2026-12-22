import type { HarnessId } from "./harness.js";
import type { LogLine } from "./metrics.js";
import type { OrphanStatus } from "./tree.js";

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
  sessionId: string;
} & ({ dryRun: true } | { dryRun: false; confirmationToken: string });
export interface KillTreeResult {
  confirmationToken?: string | null;
  dryRun: boolean;
  candidates: number[];
  killed: number[];
  blocked: { pid: number; code: KillGuardrailCode }[];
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
  /** Explicit removals only. An inventory is not evidence of closure. */
  closedSessionIds?: string[];
  openSessionIds: string[];
  activeSessionId?: string | null;
  tabsEnabled: boolean;
  sessionTitles?: Record<string, string>;
}
export const isOpenCodeHost = (name: string) =>
  /^(?:opencode(?:-desktop|-cli|-pty)?|conhost|OpenConsole)(?:\.exe)?$/i.test(name);

export function sharedInfrastructure(name: string, command?: string | null) {
  return (
    isOpenCodeHost(name) ||
    /^(?:system|registry|csrss|wininit|services|lsass|systemd|launchd|nvidia-smi)(?:\.exe)?$/i.test(name) ||
    /(?:^|[\\/\s"._-])(?:mcp(?:server)?|language[-_]?server|lsp|tsserver|rust-analyzer|pyright|gopls|clangd)(?:[\\/\s"._-]|$)/i.test(
      `${name} ${command ?? ""}`,
    )
  );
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
