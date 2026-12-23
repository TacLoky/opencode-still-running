import { expect, test } from "bun:test";
import type { RawProcessRecord } from "@procscope/collector";
import { RPC_DEFINITION } from "@procscope/protocol";
import { ProcScopeEngine, RingTimeSeriesStore, flatten } from "../src/index.js";

function row(pid: number, parentPid: number, name = "worker"): RawProcessRecord {
  return {
    pid,
    parentPid,
    startedAt: pid,
    timestamp: 10000,
    name,
    cpuPercent: 2,
    rssBytes: 1024,
    io: null,
    gpu: null,
    ports: null,
  };
}

test("only the last corroborating observer closes a tab; archive and delete override stale tabs", async () => {
  const engine = new ProcScopeEngine({
    gpu: null, localOpenCode: true, hostRootPids: [100],
    collector: { sample: async () => [row(100, 1), row(101, 100)], dispose: async () => {} },
  });
  let sequence = 0;
  const sync = (observer: string, openSessionIds: string[], closedSessionIds: string[] = [], draftVisible = false) =>
    engine.syncOpenTabs({ observer, sequence: ++sequence, openSessionIds, closedSessionIds, tabsEnabled: true, draftVisible }).closedSessionCount;
  const base = { version: 1, harness: "opencode", sessionId: "a", timestamp: Date.now() } as const;
  try {
    engine.ingest({ ...base, type: "shell.spawn", pid: 101, startedAt: 101, toolId: "t" });
    expect(sync("one", ["a", "b"])).toBe(0);
    expect(sync("two", ["a"])).toBe(0);
    expect(sync("one", ["b"], ["a"])).toBe(0);
    expect(sync("two", [], ["a"])).toBe(0);
    expect(sync("unknown", ["b"], ["a"])).toBe(0);
    expect(sync("two", [], ["a"], true)).toBe(1);
    const read = async () => (await engine.getLatestSnapshot()).roots[0]!.attribution.sessionClosedReason;
    expect(await read()).toBe("tab-closed");
    expect(sync("one", ["a"])).toBe(0);
    expect(await read()).toBeNull();
    engine.syncOpenTabs({ observer: "terminal", sequence: 1, tabsEnabled: false, openSessionIds: [], activeSessionId: "a" });
    expect(sync("one", ["b"], ["a"])).toBe(0);
    engine.ingest({ ...base, type: "session.end", reason: "session.archived" });
    expect(sync("two", ["a"])).toBe(1);
    expect(await read()).toBe("session.archived");
    engine.ingest({ ...base, type: "session.reopened", reason: "session.unarchived" });
    expect(await read()).toBeNull();
    engine.ingest({ ...base, type: "session.end", reason: "session.deleted" });
    expect(sync("two", ["a"])).toBe(1);
    expect(await read()).toBe("session.deleted");
  } finally { await engine.dispose(); }
});

test("per-observer watermarks reject stale close, stale open, duplicate, invalid and legacy mutations", async () => {
  const engine = new ProcScopeEngine({
    gpu: null, localOpenCode: true, hostRootPids: [100],
    collector: { sample: async () => [row(100, 1), row(101, 100)], dispose: async () => {} },
  });
  const report = (observer: string, sequence: number, open: boolean, title = "fresh") =>
    engine.syncOpenTabs({ observer, sequence, tabsEnabled: true, openSessionIds: open ? ["a", "b"] : ["b"],
      closedSessionIds: open ? [] : ["a"], sessionTitles: { a: title } }).closedSessionCount;
  const read = async () => (await engine.getLatestSnapshot()).roots[0]!.attribution;
  try {
    engine.ingest({ version: 1, harness: "opencode", sessionId: "a", timestamp: 100, type: "shell.spawn", pid: 101, startedAt: 101, toolId: "t" });
    expect(report("x", 1, true)).toBe(0);
    expect(report("x", 3, true)).toBe(0);
    expect(report("x", 2, false)).toBe(0);
    expect(report("x", 3, false)).toBe(0);
    expect(report("x", 5, false)).toBe(1);
    expect(report("x", 4, true, "late")).toBe(1);
    expect(report("x", 5, true, "duplicate")).toBe(1);
    for (const sequence of [0, -1, NaN, Infinity, 2.5, Number.MAX_SAFE_INTEGER + 1])
      expect(report("x", sequence, true, "invalid")).toBe(1);
    expect(report(" ", 12, true, "blank")).toBe(1);
    expect(engine.syncOpenTabs({ tabsEnabled: true, openSessionIds: ["a"], sessionTitles: { a: "legacy" } }).closedSessionCount).toBe(1);
    expect(await read()).toMatchObject({ sessionTitle: "fresh", sessionClosedReason: "tab-closed" });
    expect(report("y", 1, true, "window two")).toBe(0);
    expect(report("x", 6, true)).toBe(0);
    expect(report("x", 7, false)).toBe(0);
    expect(report("x", 6, true, "late")).toBe(0);
    expect(report("y", 2, false)).toBe(1);
    expect(report("y", 3, true)).toBe(0);
    engine.syncOpenTabs({ observer: "y", sequence: 5, tabsEnabled: true, openSessionIds: [], closedSessionIds: ["a"] });
    expect(report("y", 4, false)).toBe(0);
    expect(report("y", 6, false)).toBe(1);
  } finally { await engine.dispose(); }
});

test("observer overflow retracts tab-only claims and cannot hide a 129th open window or undo archive/delete", async () => {
  const engine = new ProcScopeEngine({
    gpu: null, localOpenCode: true, hostRootPids: [100],
    collector: { sample: async () => [row(100, 1), row(101, 100)], dispose: async () => {} },
  });
  const base = { version: 1, harness: "opencode", timestamp: 100, sessionId: "a" } as const;
  const report = (i: number, sequence: number, openSessionIds: string[], closedSessionIds: string[] = []) =>
    engine.syncOpenTabs({ observer: `w${i}`, sequence, tabsEnabled: true, openSessionIds, closedSessionIds,
      sessionTitles: { a: `title${i}-${sequence}` } }).closedSessionCount;
  try {
    engine.ingest({ ...base, type: "shell.spawn", pid: 101, startedAt: 101, toolId: "t" });
    report(1, 1, ["a", "old", "archived", "deleted"]);
    expect(report(1, 2, ["a"], ["old", "archived", "deleted"])).toBe(3);
    engine.ingest({ ...base, sessionId: "archived", type: "session.end", reason: "session.archived" });
    engine.ingest({ ...base, sessionId: "deleted", type: "session.end", reason: "session.deleted" });
    for (let i = 2; i <= 128; i++) report(i, 1, ["other"]);
    expect(report(129, 1, ["a", "archived", "deleted"])).toBe(2);
    expect(report(1, 3, ["other"], ["a"])).toBe(2);
    expect(report(1, 1, ["a"])).toBe(2);
    expect(report(130, 5, ["a"])).toBe(2);
    expect((await engine.getLatestSnapshot()).roots[0]!.attribution).toMatchObject({
      sessionTitle: "title1-2", sessionClosedAt: null,
    });
    expect(report(1, 4, ["a", "archived", "deleted"])).toBe(2);
    expect((await engine.getLatestSnapshot()).roots[0]!.attribution.sessionTitle).toBe("title1-4");
    expect(Reflect.get(engine, "observers").size).toBe(128);
  } finally { await engine.dispose(); }
});

test("chart windows use actual time, tree identity and unique observed samples", async () => {
  const engine = new ProcScopeEngine({
    gpu: null, localOpenCode: true, hostRootPids: [100],
    collector: { sample: async () => [row(100, 1), row(101, 100), row(102, 101), row(103, 100)], dispose: async () => {} },
  });
  try {
    const snapshot = await engine.snapshot();
    const tree = { pid: 101, startedAt: 101 };
    const store = new RingTimeSeriesStore();
    for (const minutes of [1, 5, 15] as const) {
      expect(store.charts.query({ minutes }, 0).points).toEqual([]);
      expect(store.charts.query({ minutes, tree }, 0).points).toEqual([]);
    }
    const root = snapshot.roots[0]!;
    snapshot.roots.push(root);
    root.sample.gpu = [{ deviceId: "gpu", utilizationPercent: 14, memoryBytes: 256 }];
    root.sample.io = { readBytesPerSec: 0, writeBytesPerSec: 1024 };
    for (const timestamp of [1000, 101000, 701000, 981000, 981001]) store.append({ ...snapshot, timestamp });
    root.sample.startedAt++;
    store.append({ ...snapshot, timestamp: 999000 });
    const query = (minutes: 1 | 5 | 15) => store.charts.query({ minutes, tree }, 1000000).points;
    expect(query(1)).toEqual([{ timestamp: 981000, cpu: 4, rss: 2048, gpu: 14, vram: 256, read: 0, write: 1024 }]);
    expect(query(5)).toHaveLength(2);
    expect(query(15)).toHaveLength(3);
    expect(store.charts.query({ minutes: 1 }, 1000000).points[0]?.cpu).toBe(6);
    expect(store.charts.query({ minutes: 1, tree: { pid: 102, startedAt: 102 } }, 1000000).points[0])
      .toMatchObject({ gpu: null, vram: null, read: null, write: null });
    const { input, output } = RPC_DEFINITION.methods.history;
    for (const invalid of [{ minutes: 2 }, { minutes: 1, tree: { pid: 101 } }, { minutes: 15, sessionId: "a" }])
      expect(input["~standard"].validate(invalid)).toHaveProperty("issues");
    expect(output["~standard"].validate(engine.chart({ minutes: 1, tree }))).toHaveProperty("value");
    const rolling = new RingTimeSeriesStore();
    const replacement = { ...tree, startedAt: root.sample.startedAt };
    for (let i = 0; i <= 902; i++)
      rolling.append({ ...snapshot, timestamp: i * 1000, roots: i === 901 ? [] : [root] });
    for (const minutes of [1, 5, 15] as const) {
      const points = rolling.charts.query({ minutes, tree: replacement }, 902000).points;
      expect(points).toHaveLength(minutes * 60);
      expect(points[0]?.timestamp).toBe(902000 - minutes * 60000);
      expect(points.slice(-2).map(p => p.timestamp)).toEqual([900000, 902000]);
      expect(rolling.charts.query({ minutes, tree }, 902000).points).toEqual([]);
    }
    expect(rolling.charts.query({ minutes: 15 }, 900000).points[0]?.timestamp).toBe(2000);
  } finally { await engine.dispose(); }
});

test("local background snapshot preserves anonymous, cross-session and detached jobs without counting hosts", async () => {
  const service = row(100, 1, "opencode-cli.exe");
  const pty = { ...row(200, 100, "opencode-pty.exe"), ptyHost: true };
  const a = row(101, 100),
    b = row(102, 101),
    c = row(103, 102);
  const mcp = row(104, 101, "mcp-server");
  let rows = [
    row(1, 0),
    service,
    a,
    b,
    c,
    mcp,
    row(105, 104),
    row(106, 100, "conhost.exe"),
    pty,
    row(201, 200),
    row(202, 201),
    row(300, 1, "opencode-pty.exe"),
    row(301, 300),
    row(302, 1),
  ];
  const engine = new ProcScopeEngine({
    localOpenCode: true,
    hostRoots: [{ pid: 100, harness: "opencode" }],
    gpu: null,
    collector: { sample: async () => rows, dispose: async () => {} },
  });
  const base = { version: 1, harness: "opencode", timestamp: 100, sessionId: "open" } as const;
  try {
    engine.ingest({ ...base, type: "tool.start", toolId: "t", name: "shell", agentId: "a" });
    engine.ingest({ ...base, type: "shell.spawn", toolId: "t", pid: b.pid, startedAt: b.startedAt });
    engine.ingest({
      ...base,
      type: "shell.spawn",
      sessionId: "closed",
      toolId: "c",
      pid: c.pid,
      startedAt: c.startedAt,
    });
    engine.ingest({ ...base, type: "session.end", sessionId: "closed", reason: "session.archived" });
    engine.ingest({ ...base, type: "shell.spawn", toolId: "external", pid: 302, startedAt: 302 });
    const snapshot = await engine.getLatestSnapshot({ harness: "opencode" });
    expect(RPC_DEFINITION.methods.snapshot.output["~standard"].validate(snapshot)).toHaveProperty("value");
    const nodes = flatten(snapshot.roots);
    expect(nodes.map((n) => n.sample.pid).sort((x, y) => x - y)).toEqual([101, 102, 103, 104, 105, 201, 202]);
    expect(snapshot.totals).toMatchObject({ processCount: 7, cpuPercent: 14, rssBytes: 7168 });
    expect(snapshot.roots[0]!.attribution.sessionId).toBeNull();
    expect(snapshot.roots[0]!.children[0]!.children[0]!.attribution.sessionClosedReason).toBe(
      "session.archived",
    );
    expect((await engine.getLatestSnapshot({ closedSessionsOnly: true })).totals.processCount).toBe(1);
    for (const [pid, code] of [
      [100, "protected"],
      [200, "protected"],
      [101, "weak-attribution"],
      [102, "wrong-session"],
      [104, "protected"],
    ] as const) {
      const res = await engine.killTree({ sessionId: "open", pid, startedAt: pid, dryRun: true });
      expect(res.blocked[0]?.code).toBe(code);
      expect(res.confirmationToken).toBeUndefined();
    }
    rows = [
      service,
      { ...mcp, parentPid: 1 },
      row(105, 104),
      row(202, 1),
      { ...c, parentPid: 1 },
      row(301, 1),
    ];
    expect(
      flatten((await engine.snapshot()).roots)
        .map((n) => n.sample.pid)
        .sort(),
    ).toEqual([103, 104, 105, 202]);
    rows = [service, { ...row(202, 1), startedAt: 8888 }];
    expect((await engine.snapshot()).roots).toEqual([]);
  } finally {
    await engine.dispose();
  }
});

test("preview requires the planning sample to match the attributed tree, not merely a PID list", async () => {
  const original = [row(100, 1), row(101, 100), row(102, 101), row(103, 102)];
  let rows = original, signals = 0, transient = false;
  const engine = new ProcScopeEngine({
    localOpenCode: true, hostRootPids: [100], gpu: null,
    collector: {
      async sample() {
        if (transient) {
          transient = false;
          return [...original.slice(0, 3), { ...original[3]!, parentPid: 101 }];
        }
        return rows;
      },
      dispose: async () => {},
    },
  });
  try {
    Object.assign(Reflect.get(engine, "terminator"), { signal: async () => { signals++; } });
    const target = { sessionId: "s", pid: 101, startedAt: 101 };
    engine.ingest({ ...target, version: 1, harness: "opencode", timestamp: 100, type: "shell.spawn", toolId: "t" });
    await engine.snapshot();
    const last = original[3]!;
    for (const changed of [
      original.slice(0, 3), [...original, last], [...original, row(104, 101)],
      [...original.slice(0, 3), { ...last, parentPid: 101 }],
      [...original.slice(0, 3), { ...last, startedAt: 105 }],
    ]) {
      rows = changed;
      const r = await engine.killTree({ ...target, dryRun: true });
      expect(r.confirmationToken).toBeUndefined();
      expect(r.blocked.length).toBeGreaterThan(0);
    }
    rows = original;
    for (const force of [true, false]) {
      const preview = await engine.killTree({ ...target, dryRun: true, force });
      expect(preview.confirmationToken).toBeTruthy();
      const request = { ...target, dryRun: false, confirmationToken: preview.confirmationToken! } as const;
      for (const mode of [!force, force])
        expect((await engine.killTree({ ...request, force: mode })).blocked[0]?.code).toBe("confirmation-required");
    }
    const r = await engine.killTree({ ...target, dryRun: true });
    expect(r.identities).toEqual(original.slice(1).reverse().map(({pid, startedAt, parentPid}) => ({pid, startedAt, parentPid})));
    expect(r.confirmationToken).toBeTruthy();
    rows = [...original.slice(0, 3), { ...last, parentPid: 101 }];
    r.identities![0]!.parentPid = 101; // reply objects are not the server's token binding
    const execute = { ...target, dryRun: false, confirmationToken: r.confirmationToken! } as const;
    expect((await engine.killTree(execute)).blocked.length).toBeGreaterThan(0);
    rows = original;
    expect((await engine.killTree(execute)).blocked.length).toBeGreaterThan(0);
    await engine.snapshot();
    const second = await engine.killTree({ ...target, dryRun: true });
    expect(second.confirmationToken).toBeTruthy();
    transient = true;
    expect((await engine.killTree({ ...execute, confirmationToken: second.confirmationToken! })).blocked.length)
      .toBeGreaterThan(0);
    expect(signals).toBe(0);
  } finally { await engine.dispose(); }
});

test("losing a descendant invalidates the preview before any signal", async () => {
  let rows = [row(100, 1), row(101, 100), row(102, 101)];
  const engine = new ProcScopeEngine({
    localOpenCode: true,
    hostRootPids: [100],
    gpu: null,
    collector: { sample: async () => rows, dispose: async () => {} },
  });
  try {
    const terminator = Reflect.get(engine, "terminator");
    Reflect.set(terminator, "signal", () => {
      throw new Error("unexpected signal");
    });
    const target = { sessionId: "s", pid: 101, startedAt: 101 };
    engine.ingest({
      ...target,
      type: "shell.spawn",
      harness: "opencode",
      version: 1,
      timestamp: 102,
      toolId: "s",
    });
    await engine.snapshot();
    const plan = await engine.killTree({ ...target, dryRun: true });
    expect(plan.candidates).toEqual([102, 101]);
    rows = rows.slice(0, 2);
    const result = await engine.killTree({
      ...target,
      dryRun: false,
      confirmationToken: plan.confirmationToken!,
    });
    expect(result.killed).toEqual([]);
    expect(result.blocked[0]?.code).toBe("confirmation-required");
  } finally {
    await engine.dispose();
  }
});
