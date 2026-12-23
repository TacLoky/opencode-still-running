import { describe, expect, test } from "bun:test";
import {
  aggregateMetrics,
  HARNESS_IDS,
  isHarnessEvent,
  parseHarnessEvent,
  parseHarnessEventLine,
  RPC_DEFINITION,
  RPC_METHODS,
  summarizeMetrics,
} from "../src/index.js";
import type { HarnessEvent, ProcessSample, RpcRequest } from "../src/index.js";

const base = { version: 1, harness: "opencode", timestamp: 0, sessionId: "s" } as const;
const cases = [
  { ...base, type: "shell.prepare", command: "ls", cwd: ".", startedAt: 0, runId: "r" },
  { ...base, type: "session.reopened" },
  { ...base, type: "session.start", cwd: "." },
  { ...base, type: "session.update", title: "Build" },
  { ...base, type: "session.end", reason: "done" },
  { ...base, type: "tool.start", toolId: "t", name: "shell" },
  { ...base, type: "tool.end", toolId: "t", success: false },
  { ...base, type: "shell.spawn", toolId: "t", pid: 7, startedAt: 0 },
  { ...base, type: "agent.spawn", agentId: "a", parentSessionId: "parent" },
  { ...base, type: "agent.end", agentId: "a", success: true },
  { ...base, type: "log.chunk", pid: 7, stream: "stderr", text: "a\nβ" },
] satisfies HarnessEvent[];

describe("harness v1", () => {
  for (const event of cases) {
    test(event.type, () => {
      expect(isHarnessEvent(event)).toBe(true);
      expect(parseHarnessEventLine(JSON.stringify(event) + "\r\n")).toEqual(event);
      for (const key of Object.keys(event)) {
        const copy: Record<string, unknown> = { ...event };
        delete copy[key];
        expect(parseHarnessEvent(copy)).toBeNull();
        copy[key] = null;
        expect(parseHarnessEvent(copy)).toBeNull();
      }
    });
  }
  test("all harnesses use the same framing", () => {
    for (const harness of HARNESS_IDS) {
      const records = cases.map((item) => ({ ...item, harness }));
      const lines = records.map((item) => JSON.stringify(item)).join("\n");
      expect(lines.split("\n").map(parseHarnessEventLine)).toEqual(records);
    }
  });
  test("rejects malformed and multi-record input without throwing", () => {
    const line = JSON.stringify(cases[0]);
    for (const raw of [
      "",
      " ",
      "null",
      "1",
      "[]",
      "{",
      "{}",
      "undefined",
      line + "\n\n",
      line + "\n" + line,
      "\n" + line,
      line.replace(",", ",\n"),
    ]) {
      expect(parseHarnessEventLine(raw)).toBeNull();
    }
    expect(parseHarnessEventLine(line + "\n")).toEqual(cases[0]!);
  });
  test("rejects unknown, inherited and unsafe fields", () => {
    const event = { ...base, type: "shell.spawn", toolId: "t", pid: 1, startedAt: 0 };
    for (const patch of [
      { version: 2 },
      { sessionId: "  " },
      { harness: "other" },
      { type: "__proto__" },
      { type: "constructor" },
      { timestamp: Infinity },
      { startedAt: -1 },
      { pid: 0 },
      { pid: 1.2 },
      { pid: 2 ** 53 },
      { pid: "1" },
      { secret: true },
    ])
      expect(parseHarnessEvent({ ...event, ...patch })).toBeNull();
    expect(isHarnessEvent(Object.create(event))).toBe(false);
    expect(isHarnessEvent({ ...base, type: "log.chunk", pid: 1, stream: "stdin", text: "" })).toBe(false);
    expect(isHarnessEvent({ ...base, type: "tool.end", toolId: "t", success: 1 })).toBe(false);
  });
});

const sample: ProcessSample = {
  pid: 1,
  parentPid: null,
  timestamp: 10,
  startedAt: 1,
  name: "worker",
  cpuPercent: 75.5,
  rssBytes: 12,
  io: { readBytesPerSec: 2, writeBytesPerSec: 1 },
  gpu: [{ deviceId: "0", utilizationPercent: null, memoryBytes: 8 }],
  ports: [{ protocol: "tcp", address: "::1", port: 1234 }],
};
const totals = aggregateMetrics([sample]);
describe("metrics", () => {
  test("sums cores, memory, listeners and rates without mutating inputs", () => {
    expect(aggregateMetrics([sample, { ...sample, pid: 2 }])).toEqual({
      processCount: 2,
      cpuPercent: 151,
      rssBytes: 24,
      gpuMemoryBytes: 16,
      listenerCount: 2,
      io: { readBytesPerSec: 4, writeBytesPerSec: 2 },
    });
    expect(sample.io?.readBytesPerSec).toBe(2);
  });
  test("partial totals sum known observations; all unknown stays null", () => {
    const missing = { ...sample, pid: 2, gpu: null, ports: null, io: null };
    expect(aggregateMetrics([missing])).toMatchObject({
      io: null,
      listenerCount: null,
      gpuMemoryBytes: null,
    });
    expect(aggregateMetrics([missing, sample])).toMatchObject({
      gpuMemoryBytes: 8,
      listenerCount: 1,
      io: sample.io,
      rssBytes: 24,
    });
    expect(
      aggregateMetrics([{ ...sample, gpu: [{ deviceId: "1", memoryBytes: null, utilizationPercent: 0 }] }])
        .gpuMemoryBytes,
    ).toBeNull();
  });
  test("empty and populated time series", () => {
    expect(summarizeMetrics([])).toBeNull();
    expect(
      summarizeMetrics([
        { timestamp: 10, ...totals },
        { timestamp: 20, ...aggregateMetrics([]) },
      ]),
    ).toEqual({ sampleCount: 2, meanCpuPercent: 37.75, peakRssBytes: 12 });
  });
});

const { methods, events } = RPC_DEFINITION;
function accepts(schema: { "~standard": { validate(x: unknown): object } }, x: unknown) {
  return "value" in schema["~standard"].validate(x);
}
describe("portable RPC", () => {
  test("strict prepare, enriched spawn and tool envelopes", () => {
    const extras = { command: "bun test", cwd: "." };
    const prepare = {
      ...base,
      ...extras,
      type: "shell.prepare",
      startedAt: 1,
      runId: "run",
      shell: "sh",
      toolId: "tool",
      agentId: "a",
    };
    for (const event of [
      prepare,
      { ...base, ...extras, type: "tool.start", name: "bash", toolId: "tool", agentId: "a" },
      { ...base, ...extras, type: "shell.spawn", pid: 1, startedAt: 1, toolId: "tool", runId: "run" },
    ]) {
      expect(isHarnessEvent(event)).toBe(true);
      expect(isHarnessEvent({ ...event, cwd: undefined })).toBe(false);
      expect(isHarnessEvent({ ...event, command: 1 })).toBe(false);
      expect(isHarnessEvent({ ...event, other: null })).toBe(false);
    }
    expect(isHarnessEvent({ ...prepare, pid: 123 })).toBe(false);
    expect(isHarnessEvent({ ...prepare, runId: "" })).toBe(false);
  });
  test("tab synchronization and force", () => {
    expect(
      accepts(methods.syncTabs.input, {
        openSessionIds: ["s"],
        tabsEnabled: true,
        sessionTitles: { s: "Build" },
      }),
    ).toBe(true);
    expect(accepts(methods.syncTabs.input, { openSessionIds: [""], tabsEnabled: true })).toBe(false);
    const preview = { sessionId: "s", pid: 10, startedAt: 10, dryRun: true };
    expect(accepts(methods.killTree.input, { ...preview, force: true })).toBe(true);
    expect(accepts(methods.killTree.input, { ...preview, force: 1 })).toBe(false);
  });
  test("stable namespace and Standard Schema method pairs", () => {
    expect(RPC_DEFINITION.id).toBe("procscope");
    expect(Object.keys(methods)).toEqual([...RPC_METHODS]);
    for (const method of Object.values(methods)) {
      for (const schema of [method.input, method.output]) {
        expect(schema["~standard"].version).toBe(1);
        expect(accepts(schema, null)).toBe(false);
        expect(accepts(schema, [])).toBe(false);
      }
    }
  });
  test("destructive requests require identity and explicit confirmation", () => {
    const target = { pid: 42, startedAt: 1, sessionId: "s" };
    const request: RpcRequest<"killTree"> = { ...target, dryRun: true };
    expect(accepts(methods.killTree.input, request)).toBe(true);
    const action = { ...target, dryRun: false };
    expect(accepts(methods.killTree.input, action)).toBe(false);
    expect(accepts(methods.killTree.input, { ...action, confirmationToken: " " })).toBe(false);
    expect(accepts(methods.killTree.input, { ...action, confirmationToken: "example" })).toBe(true);
    expect(accepts(methods.killTree.input, { ...request, startedAt: undefined })).toBe(false);
    const result = { dryRun: true, candidates: [], killed: [], blocked: [{ pid: 42, code: "protected" }] };
    expect(accepts(methods.killTree.output, result)).toBe(true);
    for (const confirmationToken of [null, "one-use", "", 42])
      expect(accepts(methods.killTree.output, { ...result, confirmationToken })).toBe(
        confirmationToken === null,
      );
    const ok = { ...result, blocked: [], candidates: [42], confirmationToken: "one-use" };
    const p = { pid: 42, startedAt: 1, parentPid: null };
    expect(accepts(methods.killTree.output, { ...ok, identities: [p] })).toBe(true);
    for (const identities of [undefined, [], [p, p], [{ ...p, pid: 43 }], [{ pid: 42, startedAt: 1 }]])
      expect(accepts(methods.killTree.output, { ...ok, identities })).toBe(false);
    expect(accepts(methods.killTree.output, { ...ok, candidates: [42, 42], identities: [p, p] })).toBe(false);
    result.blocked[0]!.code = "unknown";
    expect(accepts(methods.killTree.output, result)).toBe(false);
  });
  test("reports have paired observer and positive monotonic sequence fields or are legacy read-only", () => {
    const schema = methods.syncTabs.input;
    const base = { tabsEnabled: true, openSessionIds: ["a"] };
    expect(accepts(schema, base)).toBe(true);
    expect(accepts(schema, { ...base, observer: "w", sequence: 1 })).toBe(true);
    expect(accepts(schema, { ...base, observer: "w" })).toBe(false);
    expect(accepts(schema, { ...base, sequence: 1 })).toBe(false);
    for (const sequence of [0, -1, 0.1, Infinity, Number.MAX_SAFE_INTEGER + 1, "1"])
      expect(accepts(schema, { ...base, observer: "w", sequence })).toBe(false);
  });
  test("bounded logs", () => {
    expect(accepts(methods.logs.input, { sessionId: "s", limit: 1000 })).toBe(true);
    expect(accepts(methods.logs.input, { sessionId: "s", limit: 1001 })).toBe(false);
    expect(accepts(methods.logs.output, { lines: [], nextCursor: null })).toBe(true);
  });
  test("nested process validation rejects cycles and malformed children", () => {
    const node = {
      sample,
      orphan: "active",
      children: [] as unknown[],
      attribution: {
        sessionTitle: null,
        sessionClosedAt: null,
        sessionClosedReason: null,
        method: "env-token",
        sessionId: "s",
        harness: "generic",
        confidence: 1,
        agentId: null,
        toolId: null,
        toolName: null,
        command: null,
        runId: null,
      },
    };
    const snapshot = { timestamp: 10, roots: [node], totals, alerts: [] };
    expect(accepts(methods.snapshot.input, { harness: "codex" })).toBe(true);
    expect(accepts(methods.snapshot.output, snapshot)).toBe(true);
    node.children.push(node);
    expect(accepts(methods.snapshot.output, snapshot)).toBe(false);
    node.children[0] = {};
    expect(accepts(methods.snapshot.output, snapshot)).toBe(false);
    const alert = {
      pid: 1,
      startedAt: 1,
      detectedAt: 2,
      sessionTitle: null,
      closedReason: null,
      processName: "test",
      sessionId: "s",
      reason: "session ended",
    };
    expect(accepts(events.orphan.schema, alert)).toBe(true);
    expect(accepts(events.orphan.schema, { ...alert, pid: 0 })).toBe(false);
  });
});
