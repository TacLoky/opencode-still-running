import type { HarnessId } from "./harness.js";
import type { AggregatedMetrics, ProcessSample } from "./metrics.js";

export const ATTRIBUTION_METHODS = [
  "env-token", "pid-lineage", "window-heuristic", "inherited-detached", "unattributed"
] as const;
export type AttributionMethod = (typeof ATTRIBUTION_METHODS)[number];
export interface AttributionInfo {
  method: AttributionMethod;
  sessionTitle: string | null;
  sessionClosedAt: number | null;
  sessionClosedReason: string | null;
  sessionId: string | null;
  harness: HarnessId | null;
  confidence: number;
  agentId: string | null;
  toolId: string | null;
  toolName: string | null;
  command: string | null;
  runId: string | null;
}
export const ORPHAN_STATES = ["active", "suspected", "confirmed"] as const;
export type OrphanStatus = (typeof ORPHAN_STATES)[number];
export interface AttributedProcessNode {
  sample: ProcessSample;
  attribution: AttributionInfo;
  orphan: OrphanStatus;
  children: AttributedProcessNode[];
}
export interface OrphanAlert {
  pid: number;
  startedAt: number;
  sessionId: string;
  detectedAt: number;
  sessionTitle: string | null;
  closedReason: string | null;
  processName: string;
  reason: string;
}
export interface ProcScopeSnapshot {
  timestamp: number;
  roots: AttributedProcessNode[];
  totals: AggregatedMetrics;
  alerts: OrphanAlert[];
}
