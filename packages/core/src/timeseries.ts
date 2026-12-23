import {
  aggregateMetrics,
  summarizeMetrics,
  type HarnessId,
  type MetricsSummary,
  type TimeSeriesPoint,
  type ProcScopeSnapshot,
  type ProcessSample,
  type ChartPoint,
  type ChartQuery,
  type ChartResponse,
  type AttributedProcessNode,
} from "@procscope/protocol";
import { flatten } from "./attribution.js";
export interface HistoryQuery {
  sessionId?: string;
  harness?: HarnessId;
  limit?: number;
}
export interface HistoryResponse {
  points: TimeSeriesPoint[];
  summary: MetricsSummary | null;
}
export class Ring<T> {
  private items: T[] = [];
  private index = 0;
  constructor(private capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError("invalid capacity");
  }
  push(item: T) {
    const old = this.items[this.index];
    this.items[this.index] = item;
    this.index = (this.index + 1) % this.capacity;
    return old;
  }
  values() {
    return [...this.items.slice(this.index), ...this.items.slice(0, this.index)];
  }
}
const key = (session?: string | null, harness?: string | null) => JSON.stringify([session, harness]);
export class RingTimeSeriesStore {
  readonly charts = new TreeCharts();
  private frames: Ring<Map<string, TimeSeriesPoint>>;
  constructor(capacity = 600) {
    this.frames = new Ring(capacity);
  }
  append(snapshot: ProcScopeSnapshot) {
    this.charts.append(snapshot);
    const groups = new Map<string, ProcessSample[]>();
    const frame = new Map<string, TimeSeriesPoint>();
    for (const {
      sample,
      attribution: { sessionId, harness },
    } of flatten(snapshot.roots)) {
      if (!harness) continue;
      const ids = [key(null, harness)];
      if (sessionId) ids.push(key(sessionId), key(sessionId, harness));
      for (const id of ids) {
        const list = groups.get(id) ?? [];
        list.push(sample);
        groups.set(id, list);
      }
    }
    for (const [id, list] of groups)
      frame.set(id, { ...aggregateMetrics(list), timestamp: snapshot.timestamp });
    frame.set(key(), { ...snapshot.totals, timestamp: snapshot.timestamp });
    this.frames.push(frame);
  }
  query(q: HistoryQuery = {}): HistoryResponse {
    const id = key(q.sessionId, q.harness);
    const points = this.frames
      .values()
      .flatMap((frame) => frame.get(id) ?? [])
      .slice(-(q.limit ?? Infinity));
    return { points, summary: summarizeMetrics(points) };
  }
}

const processKey = (p: Pick<ProcessSample, "pid" | "startedAt">) => `${p.pid}:${p.startedAt}`;
function point(p: ProcessSample, timestamp: number): ChartPoint {
  let gpu: number | null = null, vram: number | null = null;
  for (const d of p.gpu ?? []) {
    if (d.utilizationPercent !== null) gpu = (gpu ?? 0) + d.utilizationPercent;
    if (d.memoryBytes !== null) vram = (vram ?? 0) + d.memoryBytes;
  }
  return {
    timestamp, cpu: p.cpuAvailable === false ? null : p.cpuPercent, rss: p.rssAvailable === false ? null : p.rssBytes,
    gpu, vram, read: p.io?.readBytesPerSec ?? null, write: p.io?.writeBytesPerSec ?? null,
  };
}
function merge(a: ChartPoint, b: ChartPoint) {
  for (const k of ["cpu", "rss", "gpu", "vram", "read", "write"] as const)
    if (b[k] !== null) a[k] = (a[k] ?? 0) + b[k];
}
// One frame per wall-clock second, capped separately by number of tree points.
// Only numeric observations survive; no commands, titles or process objects.
class TreeCharts {
  private frames: Map<string, ChartPoint>[] = [];
  private size = 0;
  private last = -1;
  append({ roots, timestamp }: ProcScopeSnapshot) {
    const second = Math.floor(timestamp / 1000);
    if (second === this.last) {
      // A hook can trigger another collection immediately after an idle
      // tick. Do not lose the first live frame behind an empty sample.
      if (this.frames.at(-1)?.size || !roots.length) return;
      this.frames.pop();
    }
    if (second < this.last) {
      this.frames = [];
      this.size = 0;
    }
    this.last = second;
    const frame = new Map<string, ChartPoint>();
    const queue: [AttributedProcessNode, ChartPoint | undefined][] = roots.map(n => [n, undefined]);
    const order: [ChartPoint, ChartPoint | undefined][] = [];
    for (const [n, parent] of queue) {
      const id = processKey(n.sample);
      if (frame.has(id)) continue;
      const value = point(n.sample, timestamp);
      frame.set(id, value);
      order.push([value, parent]);
      for (const child of n.children) queue.push([child, value]);
    }
    for (const [value, parent] of order.reverse()) {
      const dest = parent ?? frame.get("*");
      if (dest) merge(dest, value);
      else frame.set("*", { ...value });
    }
    this.frames.push(frame);
    this.size += frame.size;
    while (this.frames.length > 901 || this.size > 180000)
      this.size -= this.frames.shift()!.size;
  }
  query(q: ChartQuery, until = Date.now()): ChartResponse {
    const id = q.tree ? processKey(q.tree) : "*";
    const points: ChartPoint[] = [];
    for (const frame of this.frames) {
      const p = frame.get(id);
      if (p && p.timestamp >= until - q.minutes * 60000 && p.timestamp <= until) points.push({ ...p });
    }
    return { until, points };
  }
}
