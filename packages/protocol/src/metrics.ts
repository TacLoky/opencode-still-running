import type { LogStream } from "./harness.js";

export interface ListeningPort {
  protocol: "tcp" | "udp";
  address: string;
  port: number;
}
export interface GpuProcessMetric {
  deviceId: string;
  utilizationPercent: number | null;
  memoryBytes: number | null;
}
export interface IoMetrics {
  readBytesPerSec: number;
  writeBytesPerSec: number;
}
export interface ProcessSample {
  cpuAvailable?: boolean;
  rssAvailable?: boolean;
  pid: number;
  parentPid: number | null;
  startedAt: number;
  timestamp: number;
  name: string;
  commandLine?: string | null;
  cwd?: string | null;
  cpuPercent: number;
  rssBytes: number;
  io: IoMetrics | null;
  gpu: GpuProcessMetric[] | null;
  ports: ListeningPort[] | null;
}
export type ChartQuery = { minutes: 1 | 5 | 15; tree?: { pid: number; startedAt: number } };
export interface ChartPoint {
  timestamp: number;
  cpu: number | null;
  rss: number | null;
  gpu: number | null;
  vram: number | null;
  read: number | null;
  write: number | null;
}
export type ChartResponse = { until: number; points: ChartPoint[] };
export interface AggregatedMetrics {
  processCount: number;
  cpuPercent: number;
  rssBytes: number;
  io: IoMetrics | null;
  gpuMemoryBytes: number | null;
  listenerCount: number | null;
}
export interface TimeSeriesPoint extends AggregatedMetrics {
  timestamp: number;
}
export interface MetricsSummary {
  sampleCount: number;
  meanCpuPercent: number;
  peakRssBytes: number;
}
export interface LogLine {
  cursor: string;
  timestamp: number;
  pid: number;
  stream: LogStream;
  text: string;
}

/** Input is one sample per process in a single tick. Partial totals are lower bounds; null means no observations. */
export function aggregateMetrics(samples: readonly ProcessSample[]): AggregatedMetrics {
  const total: AggregatedMetrics = {
    processCount: samples.length,
    cpuPercent: 0,
    rssBytes: 0,
    io: null,
    gpuMemoryBytes: null,
    listenerCount: null,
  };
  for (const sample of samples) {
    total.cpuPercent += sample.cpuPercent;
    total.rssBytes += sample.rssBytes;
    if (sample.io) {
      total.io ??= { readBytesPerSec: 0, writeBytesPerSec: 0 };
      total.io.readBytesPerSec += sample.io.readBytesPerSec;
      total.io.writeBytesPerSec += sample.io.writeBytesPerSec;
    }
    if (sample.ports) total.listenerCount = (total.listenerCount ?? 0) + sample.ports.length;
    if (sample.gpu?.length === 0) total.gpuMemoryBytes ??= 0;
    for (const device of sample.gpu ?? [])
      if (device.memoryBytes !== null)
        total.gpuMemoryBytes = (total.gpuMemoryBytes ?? 0) + device.memoryBytes;
  }
  return total;
}

export function summarizeMetrics(points: readonly TimeSeriesPoint[]): MetricsSummary | null {
  if (!points.length) return null;
  let cpu = 0;
  let peakRssBytes = 0;
  for (const point of points) {
    cpu += point.cpuPercent;
    peakRssBytes = Math.max(peakRssBytes, point.rssBytes);
  }
  return { sampleCount: points.length, meanCpuPercent: cpu / points.length, peakRssBytes };
}
