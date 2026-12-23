import { test, expect } from "bun:test";
import type { RawProcessRecord } from "@procscope/collector";
import { RPC_DEFINITION } from "@procscope/protocol";
import {
  AttributionEngine,
  OrphanDetector,
  RingTimeSeriesStore,
  LogTailBuffer,
  ProcScopeEngine,
  filterSnapshot,
  flatten,
} from "../src/index.js";
const base = { harness: "opencode", sessionId: "s", timestamp: 1000, version: 1 } as const;
const tool = {
  ...base,
  type: "tool.start",
  toolId: "t",
  name: "bash",
  agentId: "a",
  command: "echo ok",
  cwd: "/tmp",
} as const;
const prepare = {
  ...base,
  type: "shell.prepare",
  toolId: "t",
  command: "echo ok",
  cwd: "/tmp",
  startedAt: 1000,
  runId: "r",
} as const;
const row = (pid: number, parentPid: number, startedAt = 1010): RawProcessRecord => ({
  pid,
  parentPid,
  startedAt,
  timestamp: 1020,
  commandLine: "sh -c echo ok",
  name: "sh",
  rssBytes: 100,
  cpuPercent: 2,
  io: null,
  gpu: null,
  ports: [],
});
const host = row(900010, 1, 10),
  child = row(900011, host.pid),
  leaf = row(900012, child.pid);
test("filtered cache promotes matching descendants, recomputes totals and scopes preview tokens", async () => {
  let samples = 0;
  const engine = new ProcScopeEngine({
    hostRootPids: [host.pid],
    gpu: null,
    collector: {
      async dispose() {},
      async sample() {
        samples++;
        return [host, child, leaf];
      },
    },
  });
  try {
    engine.ingest(tool);
    engine.ingest({ ...base, type: "shell.spawn", toolId: "t", pid: child.pid, startedAt: child.startedAt });
    const s = await engine.getLatestSnapshot();
    const filtered = await engine.getLatestSnapshot({ harness: "opencode", sessionId: "s" });
    expect(samples).toBe(1);
    expect(filtered.totals.processCount).toBe(2);
    expect(s.totals.processCount).toBe(3);
    const node = filtered.roots[0]!.children[0]!;
    node.orphan = "confirmed";
    filtered.alerts = [child, leaf].map((p) => ({
      pid: p.pid,
      startedAt: p.startedAt,
      reason: "done",
      sessionTitle: null,
      closedReason: null,
      processName: p.name,
      detectedAt: 1234,
      sessionId: "s",
    }));
    const only = filterSnapshot(filtered, { orphan: "confirmed" });
    expect(only.roots[0]?.sample.pid).toBe(leaf.pid);
    expect(only.totals.rssBytes).toBe(100);
    expect(only.alerts.map((a) => a.pid)).toEqual([leaf.pid]);
    const target = { sessionId: "s", pid: child.pid, startedAt: child.startedAt };
    const preview = await engine.killTree({ ...target, dryRun: true });
    expect(preview.confirmationToken).toBeTruthy();
    const execute = { ...target, dryRun: false, confirmationToken: preview.confirmationToken! } as const;
    expect((await engine.killTree({ ...execute, force: true })).blocked[0]?.code).toBe(
      "confirmation-required",
    );
    expect((await engine.killTree(execute)).blocked[0]?.code).toBe("confirmation-required");
    expect(
      (await engine.killTree({ ...target, pid: host.pid, dryRun: true })).confirmationToken,
    ).toBeUndefined();
  } finally {
    await engine.dispose();
  }
});
test("confirmation cannot authorize a new descendant added after preview", async () => {
  const rows = [host, child];
  const engine = new ProcScopeEngine({
    hostRootPids: [host.pid],
    gpu: null,
    collector: {
      async dispose() {},
      async sample() {
        return rows;
      },
    },
  });
  try {
    const target = { sessionId: "s", pid: child.pid, startedAt: child.startedAt };
    engine.ingest({ ...base, ...target, type: "shell.spawn", toolId: "t" });
    await engine.snapshot();
    const preview = await engine.killTree({ ...target, dryRun: true });
    expect(preview.candidates).toEqual([child.pid]);
    rows.push(leaf);
    await engine.snapshot();
    const result = await engine.killTree({
      ...target,
      dryRun: false,
      confirmationToken: preview.confirmationToken!,
    });
    expect(result.killed).toEqual([]);
    expect(result.blocked).toEqual([{ pid: child.pid, code: "confirmation-required" }]);
  } finally {
    await engine.dispose();
  }
});
function setup() {
  const a = new AttributionEngine([host.pid]);
  a.ingest(tool);
  a.ingest(prepare);
  return a;
}
test("prepare before PID without toolId links only to one matching tool", () => {
  const a = new AttributionEngine([host.pid]);
  a.ingest(tool);
  const { toolId: _, ...launch } = prepare;
  a.ingest(launch);
  expect(a.attribute([host, child]).roots[0]?.children[0]?.attribution).toMatchObject({
    toolId: "t",
    agentId: "a",
    runId: "r",
    toolName: "bash",
  });
  const b = new AttributionEngine([host.pid]);
  b.ingest(tool);
  b.ingest({ ...tool, toolId: "second" });
  b.ingest(launch);
  expect(b.attribute([host, child]).roots[0]?.children[0]?.attribution.method).toBe("unattributed");
});
test("expired confirmation is rejected; failing GPU instrumentation does not lose OS samples", async () => {
  let errors = 0,
    stopped = false;
  const engine = new ProcScopeEngine({
    hostRootPids: [host.pid],
    tokenTtlMs: 0,
    collector: { sample: async () => [host, child], dispose: async () => {} },
    gpu: {
      sample: async () => {
        throw new Error("offline");
      },
      dispose: async () => {
        stopped = true;
      },
    },
    onError: () => errors++,
  });
  try {
    engine.ingest(tool);
    engine.ingest({ ...base, type: "shell.spawn", toolId: "t", pid: child.pid, startedAt: child.startedAt });
    expect((await engine.snapshot()).totals.processCount).toBe(2);
    expect(errors).toBe(1);
    const target = { pid: child.pid, startedAt: child.startedAt, sessionId: "s" };
    expect(
      (
        await engine.killTree({
          ...target,
          dryRun: false,
          confirmationToken: engine.issueKillToken(target),
        })
      ).blocked[0]?.code,
    ).toBe("confirmation-required");
  } finally {
    await engine.dispose();
  }
  expect(stopped).toBe(true);
});
test("all attribution paths, scope, sanitized protocol snapshot and detached continuity", () => {
  const a = setup();
  const env = { ...child, envTokens: { runId: "r", harness: "opencode" } };
  const s = a.attribute([leaf, host, env, row(900013, 1)], 1100);
  const nodes = flatten(s.roots);
  expect(nodes.map((n) => n.attribution.method)).toEqual(["unattributed", "env-token", "pid-lineage"]);
  expect(nodes[2]?.attribution).toMatchObject({
    toolName: "bash",
    agentId: "a",
    sessionId: "s",
    toolId: "t",
    command: "echo ok",
    runId: "r",
    confidence: 0.95,
  });
  expect(nodes[1]?.sample).not.toHaveProperty("envTokens");
  expect(s.totals).toMatchObject({ processCount: 3, cpuPercent: 6, rssBytes: 300 });
  expect(RPC_DEFINITION.methods.snapshot.output["~standard"].validate(s)).toHaveProperty("value");
  const detached = a.attribute([host, { ...leaf, parentPid: 1 }], 1200);
  expect(detached.roots[1]?.attribution.method).toBe("inherited-detached");
  expect(a.attribute([host, row(leaf.pid, 1, 2000)]).roots).toHaveLength(1);
  expect(setup().attribute([host, child]).roots[0]?.children[0]?.attribution.method).toBe("window-heuristic");
});
test("spawn identity outranks window; reject stale, mismatched and ambiguous windows", () => {
  const a = setup();
  a.ingest({ ...prepare, sessionId: "other", runId: "other" });
  expect(a.attribute([host, child], 1020).roots[0]?.children[0]?.attribution.method).toBe("unattributed");
  a.ingest({
    ...base,
    type: "shell.spawn",
    pid: child.pid,
    startedAt: child.startedAt,
    toolId: "t",
    runId: "r",
  });
  expect(a.attribute([host, child], 1050).roots[0]?.children[0]?.attribution).toMatchObject({
    method: "pid-lineage",
    runId: "r",
    agentId: "a",
  });
  for (const p of [
    { ...child, cwd: "/else" },
    { ...child, commandLine: "ls" },
    { ...child, startedAt: 4100 },
    { ...child, startedAt: 900 },
  ]) {
    expect(setup().attribute([host, p]).roots[0]?.children[0]?.attribution.method).toBe("unattributed");
  }
});
test("tool/session orphan deadlines, allowlist, exactly once per identity", () => {
  for (const event of [
    { ...base, type: "session.end", reason: "done" },
    { ...base, type: "tool.end", toolId: "t", success: true },
  ] as const) {
    const a = setup();
    const detector = new OrphanDetector({ allowlist: [/^daemon$/] });
    detector.ingest({ ...event, timestamp: 1100 });
    const read = (now: number) =>
      detector.update(a.attribute([host, child, { ...leaf, name: "daemon" }], now));
    const [suspect, confirmed] =
      event.type === "session.end" ? ([2100, 4100] as const) : ([3100, 8100] as const);
    expect(flatten(read(suspect - 1).roots)[1]?.orphan).toBe("active");
    expect(flatten(read(suspect).roots)[1]?.orphan).toBe("suspected");
    expect(read(confirmed - 1).alerts).toHaveLength(0);
    expect(read(confirmed).alerts.map((a) => a.pid)).toEqual([child.pid]);
    expect(read(9000).alerts).toHaveLength(0);
  }
});
test("bounded global/session/harness history and summaries", () => {
  const store = new RingTimeSeriesStore(2),
    a = setup();
  for (const t of [1100, 1200, 1300]) store.append(a.attribute([host, { ...child, rssBytes: t }], t));
  expect(store.query().points.map((p) => p.timestamp)).toEqual([1200, 1300]);
  expect(store.query().summary).toEqual({ sampleCount: 2, meanCpuPercent: 4, peakRssBytes: 1400 });
  expect(store.query({ sessionId: "s", harness: "opencode", limit: 1 }).summary).toEqual({
    sampleCount: 1,
    meanCpuPercent: 2,
    peakRssBytes: 1300,
  });
  expect(store.query({ harness: "opencode" }).points).toHaveLength(2);
  expect(store.query({ harness: "codex" }).summary).toBeNull();
});
test("log caps and cursors across eviction and independent sessions", () => {
  const logs = new LogTailBuffer(2, 4);
  for (const pid of [1, 2, 1, 1, 1]) logs.append("s", { pid, timestamp: 1, stream: "stdout", text: "x" });
  const q = { sessionId: "s", limit: 2 };
  const first = logs.query(q);
  expect(first.lines.map((l) => l.cursor)).toEqual(["2", "4"]);
  expect(first.nextCursor).toBe("4");
  expect(logs.query({ ...q, after: first.nextCursor! }).lines.map((l) => l.cursor)).toEqual(["5"]);
  expect(logs.query({ ...q, pid: 1 }).lines).toHaveLength(2);
  expect(logs.query({ ...q, sessionId: "other" }).lines).toEqual([]);
});
test("engine coalesces ticks, scopes and consumes tokens, tails logs and cleans up", async () => {
  let samples = 0,
    disposed = 0,
    events = 0;
  const engine = new ProcScopeEngine({
    hostRootPids: [host.pid],
    gpu: null,
    collector: {
      sample: async () => {
        samples++;
        return [host, child];
      },
      dispose: async () => {
        disposed++;
      },
    },
  });
  try {
    engine.ingest(tool);
    engine.ingest(prepare);
    engine.ingest({ ...base, type: "shell.spawn", toolId: "t", pid: child.pid, startedAt: child.startedAt });
    engine.ingest({ ...base, type: "log.chunk", pid: child.pid, stream: "stderr", text: "one\ntwo" });
    expect(engine.logs({ sessionId: "s", limit: 10 }).lines.map((l) => l.text)).toEqual(["one", "two"]);
    const off = engine.onSnapshot(() => events++);
    await Promise.all([engine.snapshot(), engine.snapshot()]);
    expect(samples).toBe(1);
    expect(events).toBe(1);
    off();
    const target = { pid: child.pid, startedAt: child.startedAt, sessionId: "s" };
    const confirmationToken = engine.issueKillToken(target);
    for (const force of [true, false]) {
      const result = await engine.killTree({ ...target, dryRun: false, force, confirmationToken });
      expect(result.blocked[0]?.code).toBe("confirmation-required");
    }
    engine.start();
    engine.start();
    await Bun.sleep(20);
    expect(events).toBe(1);
    expect(engine.history().points).toHaveLength(2);
  } finally {
    await engine.dispose();
  }
  expect(disposed).toBe(1);
  await expect(engine.snapshot()).rejects.toThrow("disposed");
});
test("tab disappearance, disabled tabs, live ownership, rename and reopen", async () => {
  const engine = new ProcScopeEngine({
    hostRootPids: [host.pid],
    gpu: null,
    collector: {
      async sample() {
        return [host, child, leaf];
      },
      async dispose() {},
    },
    orphan: { closedSuspectedMs: 0, closedGraceMs: 0 },
  });
  let sequence = 0;
  const sync = (ids: string[], enabled = true, closedSessionIds: string[] = []) =>
    engine.syncOpenTabs({ observer: "desktop", sequence: ++sequence, openSessionIds: ids, tabsEnabled: enabled, closedSessionIds, sessionTitles: { s: "Build" } });
  const only = () => engine.getLatestSnapshot({ closedSessionsOnly: true });
  try {
    engine.ingest({ ...base, type: "session.start", title: "old", cwd: "work" });
    engine.ingest(tool);
    await engine.snapshot();
    expect(sync([], false).closedSessionCount).toBe(0);
    expect(sync([]).closedSessionCount).toBe(0);
    expect(sync(["other"]).closedSessionCount).toBe(0);
    expect(sync(["s", "other"]).closedSessionCount).toBe(0);
    expect(sync(["other"], true, ["s"]).closedSessionCount).toBe(1);
    const snapshot = await only();
    expect(snapshot.totals.processCount).toBe(2);
    expect(snapshot.roots[0]!.attribution).toMatchObject({
      sessionTitle: "Build",
      sessionClosedReason: "tab-closed",
    });
    expect(snapshot.alerts[0]).toMatchObject({
      processName: "sh",
      sessionTitle: "Build",
      closedReason: "tab-closed",
    });
    expect(sync([]).confirmedOrphanCount).toBe(2);
    expect(sync(["s"]).closedSessionCount).toBe(0);
    expect((await only()).roots).toHaveLength(0);
    expect(sync(["other"], true, ["s"]).closedSessionCount).toBe(1);
    engine.ingest({ ...base, type: "session.end", reason: "session.archived" });
    expect(sync(["s"]).closedSessionCount).toBe(1);
    engine.ingest({ ...base, type: "session.reopened" });
    expect((await only()).roots).toHaveLength(0);
  } finally {
    await engine.dispose();
  }
});
