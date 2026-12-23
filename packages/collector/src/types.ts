import type { GpuProcessMetric, ProcessSample } from "@procscope/protocol";
export interface RawProcessRecord extends ProcessSample {
  /** Verified on the same OS handle used to read creation time. Never sent over RPC. */
  ptyHost?: boolean;
  envTokens?: { runId?: string; harness?: string };
}
export interface CollectorOptions {
  localOpenCode?: boolean;
  hostRootPids?: readonly number[];
}
export interface OsCollector {
  discoverAgentRoots?(): Promise<import("./discovery.js").HostRoot[]>;
  sample(): Promise<RawProcessRecord[]>;
  dispose(): Promise<void>;
}
export interface GpuProvider {
  sample(): Promise<Map<number, GpuProcessMetric[]>>;
  dispose(): Promise<void>;
}
export interface TerminateOptions {
  hostPid?: number;
  hostRootPids?: readonly number[];
  graceMs?: number;
  toleranceMs?: number;
}
export const identity = (p: Pick<ProcessSample, "pid" | "startedAt">) => `${p.pid}:${p.startedAt}`;

export interface Counters {
  pid: number;
  startedAt: number;
  timestamp: number;
  cpuMs: number;
  read: number | null;
  write: number | null;
}
export function delta(current: Counters, previous?: Counters, cores = 1) {
  const last = previous && identity(current) === identity(previous) ? previous : undefined;
  const elapsed = current.timestamp - (last?.timestamp ?? current.timestamp);
  const rate = (a: number, b: number) => (elapsed > 0 ? Math.max(0, a - b) / elapsed : 0);
  return {
    ...(elapsed > 0 ? {} : { cpuAvailable: false }),
    cpuPercent: Math.min(100, (100 * rate(current.cpuMs, last?.cpuMs ?? 0)) / cores),
    io:
      elapsed <= 0 || current.read === null || current.write === null || last?.read == null || last.write === null
        ? null
        : {
            readBytesPerSec: 1000 * rate(current.read, last?.read ?? current.read),
            writeBytesPerSec: 1000 * rate(current.write, last?.write ?? current.write),
          },
  };
}
