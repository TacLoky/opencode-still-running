import { expect, test } from "bun:test";
import type { RawProcessRecord } from "@procscope/collector";
import { RPC_DEFINITION } from "@procscope/protocol";
import { ProcScopeEngine, flatten } from "../src/index.js";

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
