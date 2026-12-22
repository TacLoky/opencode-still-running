import {
  aggregateMetrics,
  summarizeMetrics,
  type HarnessId,
  type MetricsSummary,
  type TimeSeriesPoint,
  type ProcScopeSnapshot,
  type ProcessSample,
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
  private frames: Ring<Map<string, TimeSeriesPoint>>;
  constructor(capacity = 600) {
    this.frames = new Ring(capacity);
  }
  append(snapshot: ProcScopeSnapshot) {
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
