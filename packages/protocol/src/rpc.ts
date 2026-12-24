import { GUARDRAILS } from "./control.js";
import type { ChartQuery, ChartResponse } from "./metrics.js";
import type { SyncTabsRequest, SyncTabsResponse } from "./control.js";
import type { KillTreeRequest, KillTreeResult, LogQuery, LogResponse, SnapshotFilter } from "./control.js";
import { HARNESS_IDS, LOG_STREAMS } from "./harness.js";
import { ATTRIBUTION_METHODS, ORPHAN_STATES } from "./tree.js";
import type { AttributedProcessNode, OrphanAlert, ProcScopeSnapshot } from "./tree.js";

export const RPC_ID = "procscope";
export const RPC_METHODS = ["snapshot", "syncTabs", "logs", "killTree", "history"] as const;
export type RpcMethod = (typeof RPC_METHODS)[number];
export interface RpcContract {
  history: [ChartQuery, ChartResponse];
  syncTabs: [SyncTabsRequest, SyncTabsResponse];
  snapshot: [SnapshotFilter, ProcScopeSnapshot];
  logs: [LogQuery, LogResponse];
  killTree: [KillTreeRequest, KillTreeResult];
}
export type RpcRequest<M extends RpcMethod> = RpcContract[M][0];
export type RpcResponse<M extends RpcMethod> = RpcContract[M][1];

// Standard Schema v1, with identical wire and decoded types. The SDK can infer
// handler arguments without a runtime dependency on OpenCode or Effect.
type Check = (x: unknown) => boolean;
interface PortableSchema<T> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: "procscope";
    readonly types?: { input: T; output: T };
    readonly validate: (x: unknown) => { value: T } | { issues: [{ message: string }] };
  };
}
function schema<T>(check: Check): PortableSchema<T> {
  return {
    "~standard": {
      version: 1,
      vendor: "procscope",
      validate: (x) =>
        check(x) ? { value: x as T } : { issues: [{ message: "Invalid Still Running? payload" }] },
    },
  };
}
type Fields = Record<string, Check>;
function object(required: Fields, optional: Fields = {}): Check {
  return (x) => {
    if (!x || typeof x !== "object" || Array.isArray(x)) return false;
    if (Object.getPrototypeOf(x) !== Object.prototype && Object.getPrototypeOf(x) !== null) return false;
    const data = x as Record<string, unknown>;
    return (
      Object.keys(required).every((k) => Object.hasOwn(data, k)) &&
      Object.keys(data).every((k) => {
        if (Object.hasOwn(required, k)) return required[k]!(data[k]);
        return Object.hasOwn(optional, k) && optional[k]!(data[k]);
      })
    );
  };
}
const array =
  (check: Check): Check =>
  (x) => {
    if (!Array.isArray(x)) return false;
    for (const item of x) if (!check(item)) return false;
    return true;
  };
const nullable =
  (check: Check): Check =>
  (x) =>
    x === null || check(x);
const oneOf =
  (items: readonly string[]): Check =>
  (x) =>
    typeof x === "string" && items.includes(x);
const string: Check = (x) => typeof x === "string";
const id: Check = (x) => typeof x === "string" && !!x.trim();
const bool: Check = (x) => typeof x === "boolean";
const amount: Check = (x) => typeof x === "number" && Number.isFinite(x) && x >= 0;
const count: Check = (x) => amount(x) && Number.isSafeInteger(x);
const pid: Check = (x) => count(x) && x !== 0;
const port: Check = (x) => typeof x === "number" && pid(x) && x <= 65535;
const harness = oneOf(HARNESS_IDS);
const orphan = oneOf(ORPHAN_STATES);
const io = nullable(object({ readBytesPerSec: amount, writeBytesPerSec: amount }));
const sample = object(
  {
    pid,
    parentPid: nullable(count),
    startedAt: count,
    timestamp: count,
    name: id,
    cpuPercent: amount,
    rssBytes: count,
    io,
    gpu: nullable(
      array(
        object({
          deviceId: id,
          utilizationPercent: nullable(amount),
          memoryBytes: nullable(count),
        }),
      ),
    ),
    ports: nullable(array(object({ protocol: oneOf(["tcp", "udp"]), address: id, port }))),
  },
  { commandLine: nullable(string), cwd: nullable(string), cpuAvailable: bool, rssAvailable: bool },
);
const attribution = object({
  agentId: nullable(id),
  toolId: nullable(id),
  toolName: nullable(id),
  command: nullable(string),
  runId: nullable(id),
  sessionTitle: nullable(string),
  sessionClosedAt: nullable(count),
  sessionClosedReason: nullable(id),
  method: oneOf(ATTRIBUTION_METHODS),
  sessionId: nullable(id),
  harness: nullable(harness),
  confidence: (x) => typeof x === "number" && amount(x) && x <= 1,
});
// Iterate the forest to avoid recursion on long process chains.
const forest: Check = (roots) => {
  if (!Array.isArray(roots)) return false;
  const pending: unknown[] = [...roots];
  const seen = new Set<unknown>();
  const node = object({ sample, attribution, orphan, children: Array.isArray });
  while (pending.length) {
    const next = pending.pop();
    if (seen.has(next) || !node(next)) return false;
    seen.add(next);
    for (const child of (next as AttributedProcessNode).children) pending.push(child);
  }
  return true;
};
const alert = object({
  pid,
  startedAt: count,
  sessionId: id,
  detectedAt: count,
  processName: id,
  sessionTitle: nullable(string),
  closedReason: nullable(id),
  reason: id,
});
const target = { pid, startedAt: count, sessionId: nullable(id) };
const processIdentity = object({ pid, startedAt: count, parentPid: nullable(count) });
const permissions = { force: bool, allowUnlinked: bool, allowShared: bool };
const preview = object({ ...target, dryRun: (x) => x === true }, permissions);
const execute = object({ ...target, dryRun: (x) => x === false, confirmationToken: id }, permissions);
const totals = {
  processCount: count,
  cpuPercent: amount,
  rssBytes: count,
  io,
  gpuMemoryBytes: nullable(count),
  listenerCount: nullable(count),
};

type Methods = {
  [M in RpcMethod]: { input: PortableSchema<RpcRequest<M>>; output: PortableSchema<RpcResponse<M>> };
};
export const RPC_DEFINITION = {
  id: RPC_ID,
  methods: {
    snapshot: {
      input: schema<SnapshotFilter>(object({}, { sessionId: id, harness, orphan, closedSessionsOnly: bool })),
      output: schema<ProcScopeSnapshot>(
        object({
          timestamp: count,
          roots: forest,
          alerts: array(alert),
          totals: object(totals),
        }),
      ),
    },
    syncTabs: {
      input: schema<SyncTabsRequest>((x) => {
        if (!object(
          { openSessionIds: array(id), tabsEnabled: bool },
          {
            activeSessionId: nullable(id),
            closedSessionIds: array(id),
            observer: (v) => typeof v === "string" && id(v) && v.length <= 128,
            sequence: pid,
            draftVisible: bool,
            sessionTitles: (x) =>
              !!x &&
              typeof x === "object" &&
              !Array.isArray(x) &&
              (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null) &&
              Object.entries(x).every(([key, v]) => id(key) && string(v)),
          },
        )(x)) return false;
        const q = x as SyncTabsRequest;
        return (q.observer === undefined) === (q.sequence === undefined);
      }),
      output: schema<SyncTabsResponse>(object({ closedSessionCount: count, confirmedOrphanCount: count })),
    },
    logs: {
      input: schema<LogQuery>(
        object(
          {
            sessionId: id,
            limit: (x) => typeof x === "number" && pid(x) && x <= 1000,
          },
          { pid, after: id },
        ),
      ),
      output: schema<LogResponse>(
        object({
          lines: array(
            object({ cursor: id, timestamp: count, pid, stream: oneOf(LOG_STREAMS), text: string }),
          ),
          nextCursor: nullable(id),
        }),
      ),
    },
    killTree: {
      input: schema<KillTreeRequest>((x) => preview(x) || execute(x)),
      output: schema<KillTreeResult>((x) => {
        if (!object(
          {
            dryRun: bool,
            candidates: array(pid),
            killed: array(pid),
            blocked: array(object({ pid, code: oneOf(GUARDRAILS) })),
          },
          { confirmationToken: nullable(id), identities: array(processIdentity) },
        )(x)) return false;
        const r = x as KillTreeResult;
        return !r.confirmationToken || (r.dryRun && !r.blocked.length && !r.killed.length &&
          !!r.identities?.length && r.identities.length === r.candidates.length &&
          new Set(r.candidates).size === r.candidates.length &&
          r.identities.every((p, i) => p.pid === r.candidates[i]));
      }),
    },
    history: {
      input: schema<ChartQuery>(object(
        { minutes: (x) => x === 1 || x === 5 || x === 15 },
        { tree: object({ pid, startedAt: count }) },
      )),
      output: schema<ChartResponse>(object({
        until: count,
        points: array(object({
          timestamp: count, cpu: nullable(amount), rss: nullable(count), gpu: nullable(amount),
          vram: nullable(count), read: nullable(amount), write: nullable(amount),
        })),
      })),
    },
  } satisfies Methods,
  events: { orphan: { schema: schema<{ [K in keyof OrphanAlert]: OrphanAlert[K] }>(alert) } },
} as const;
