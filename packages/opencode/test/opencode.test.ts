import { expect, test } from "bun:test";
import { ProcScopeEngine } from "@procscope/core";
import { type HarnessEvent, type RpcMethod, type RpcRequest, type RpcResponse } from "@procscope/protocol";
import plugin, { externalOwners, setup, snippet } from "../src/server.js";

const sample = {
  pid: 81001,
  startedAt: 42,
  timestamp: 43,
  parentPid: null,
  name: "demo",
  cpuPercent: 2,
  rssBytes: 1048576,
  io: null,
  ports: [],
  gpu: null,
};
type Handlers = { [M in RpcMethod]: (q: RpcRequest<M>) => Promise<RpcResponse<M>> };

function hookFixture() {
  const hooks = new Map<string, (e: unknown) => unknown>();
  const registration = { dispose: async () => {} };
  const hook = async (name: string, fn: (e: unknown) => unknown) => {
    hooks.set(name, fn);
    return registration;
  };
  const counts = { lists: 0, subscriptions: 0, cpu: 0, gpu: 0 };
  let create!: () => void;
  const child = new Promise<void>(resolve => { create = resolve; });
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const engine = new ProcScopeEngine({
    collector: {
      async sample() { if (++counts.cpu > 1) await blocked; return [sample]; },
      dispose: async () => {},
    },
    gpu: { async sample() { counts.gpu++; return new Map(); }, dispose: async () => {} },
  });
  engine.start = () => {}; // Drive background ticks explicitly.
  const ctx = {
    tool: { hook }, shell: { hook },
    rpc: { register: async () => ({ ...registration, events: { emit: async () => {} } }) },
    session: { async list() { counts.lists++; return { data: [] }; } },
    event: { async *subscribe({ signal }: { signal: AbortSignal }) {
      counts.subscriptions++;
      await Promise.race([child, new Promise<void>(r => signal.addEventListener("abort", () => r()))]);
      if (!signal.aborted) yield { type: "session.created", data: { sessionID: "child" } };
    } },
  };
  const tool = { sessionID: "parent", id: "call", tool: "subagent", agent: "general", input: {} };
  return {
    engine, counts, create, release,
    start: () => setup(ctx as unknown as Parameters<typeof setup>[0], engine),
    before: () => hooks.get("execute.before")!(tool),
    after: () => hooks.get("execute.after")!({ ...tool, status: "completed", result: { output: "child" } }),
  };
}

test("tool return is synchronous on absent, fresh and stale caches without CPU or GPU reads", async () => {
  const f = hookFixture();
  const cleanup = await f.start();
  try {
    expect(f.engine.getCachedSnapshot()).toBeNull();
    expect(f.after()).toBeUndefined();
    expect([f.counts.cpu, f.counts.gpu]).toEqual([0, 0]);
    const snapshot = await f.engine.snapshot();
    const base = { version: 1, harness: "opencode", sessionId: "child", timestamp: Date.now() } as const;
    f.engine.ingest({ ...base, type: "session.start", cwd: "" });
    f.engine.ingest({ ...base, type: "session.update", title: "renamed" });
    expect(await f.engine.getLatestSnapshot()).toBe(snapshot);
    expect(f.after()).toBeUndefined();
    f.engine.ingest({ ...base, type: "session.end", reason: "session.deleted" });
    expect(f.engine.getCachedSnapshot()).toBe(snapshot);
    expect(f.after()).toBeUndefined();
    expect([f.counts.cpu, f.counts.gpu]).toEqual([1, 1]);
  } finally { f.release(); await cleanup(); }
});

test("subagent child creation and return stay below 20ms while a sample is stuck", async () => {
  const f = hookFixture();
  const cleanup = await f.start();
  const events: string[] = [];
  const ingest = f.engine.ingest.bind(f.engine);
  f.engine.ingest = e => { events.push(e.type); ingest(e); };
  try {
    await f.engine.snapshot();
    const pending = f.engine.snapshot();
    await new Promise<void>(r => setImmediate(r));
    expect(f.counts.cpu).toBe(2);
    const started = performance.now();
    const before = f.before();
    f.create();
    for (let i = 0; i < 10 && !events.includes("session.start"); i++) await Promise.resolve();
    const after = f.after();
    expect(performance.now() - started).toBeLessThan(20);
    expect(before).toBeUndefined();
    expect(after).toBeUndefined();
    expect(events).toEqual(["tool.start", "session.start", "tool.end", "log.chunk"]);
    expect([f.counts.cpu, f.counts.gpu]).toEqual([2, 2]);
    f.release();
    await pending;
  } finally { f.release(); await cleanup(); }
});

test("seven locations share one inventory and global listener with owner handoff", async () => {
  const f = hookFixture();
  const cleanups = await Promise.all(Array.from({ length: 7 }, f.start));
  try {
    expect(f.counts.lists).toBe(1);
    expect(f.counts.subscriptions).toBe(1);
    await cleanups[0]!();
    expect(f.counts.subscriptions).toBe(2);
    expect(f.counts.lists).toBe(1);
  } finally { await Promise.all(cleanups.map(fn => fn())); }
});

test("external owner registry isolates broken iterators, supports maps and sets and bounds reads", () => {
  const key = Symbol.for("opencode.processOwners.v1");
  const old = Reflect.get(globalThis, key);
  const record = { pid: 900, sessionId: "child" };
  const providers = [() => { throw Error("provider"); }, function* () { yield record; throw Error("iterator"); },
    function* () { while (true) yield { ...record, pid: 901 }; }];
  try {
    for (const registry of [new Set(providers), new Map(providers.map((fn, i) => [String(i), fn]))]) {
      Reflect.set(globalThis, key, registry);
      const rows = [...externalOwners()];
      expect(rows).toHaveLength(512);
      expect(rows[0]).toEqual(record);
      expect(rows[511]?.pid).toBe(901);
    }
  } finally {
    if (old === undefined) Reflect.deleteProperty(globalThis, key);
    else Reflect.set(globalThis, key, old);
  }
});

for (const callID of ["native-call", undefined]) test(`native shell metadata without a job: ${callID}`, async () => {
  const rows = [sample, { ...sample, pid: 81002, parentPid: sample.pid },
    { ...sample, pid: 81003, parentPid: 81002 }];
  const engine = new ProcScopeEngine({
    localOpenCode: true, hostRootPids: [sample.pid], gpu: null,
    collector: { sample: async () => rows, dispose: async () => {} },
    orphan: { softDelayMs: 0, graceMs: 0 },
  });
  engine.start = () => {};
  let observed = 0;
  const observe = engine.observeShell.bind(engine);
  engine.observeShell = event => { observed++; observe(event); };
  const hook = async () => ({ dispose: async () => {} });
  let exit!: () => void;
  const done = new Promise<void>(resolve => { exit = resolve; });
  const context = () => ({
    tool: { hook }, shell: { hook },
    rpc: { register: async () => ({ ...await hook(), events: { emit: async () => {} } }) },
    event: { async *subscribe() {
      yield { id: "event1", type: "shell.created", data: { info: {
        id: "native", time: { started: 5042 }, pid: 81002, command: "demo", cwd: "/work",
        metadata: { sessionID: "other-location", callID },
      } } };
      yield { id: "event1b", type: "session.shell.started", data: { sessionID: "other-location",
        shell: { id: "native", time: { started: 5042 }, pid: 81002, command: "demo", cwd: "/work" } } };
      await done;
      yield { id: "event2", type: callID ? "shell.exited" : "shell.deleted", data: { id: "native" } };
    } },
  }) as unknown as Parameters<typeof setup>[0];
  const cleanups = await Promise.all([setup(context(), engine), setup(context(), engine)]);
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    const root = (await engine.snapshot()).roots[0]!;
    expect(observed).toBe(1);
    for (const node of [root, root.children[0]!]) expect(node.attribution).toMatchObject({
      sessionId: "other-location", toolId: callID ?? "shell:native", method: "pid-lineage",
    });
    exit();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect((await engine.snapshot()).roots[0]?.children[0]?.orphan).toBe("confirmed");
  } finally { exit(); await Promise.all(cleanups.map(cleanup => cleanup())); }
});

for (const shellFirst of [true, false]) test(`shell/job join shellFirst=${shellFirst}, detached orphan, PTY and archive hydration`, async () => {
  let rows = [sample, ...[81002,81003,81004,81005].map(pid => ({ ...sample, pid,
    parentPid: pid === 81003 ? 81002 : sample.pid }))];
  rows[3]!.startedAt = Date.now();
  rows[4]!.startedAt = Date.now();
  const engine = new ProcScopeEngine({
    localOpenCode: true, hostRootPids: [sample.pid], gpu: null,
    collector: { sample: async () => rows, dispose: async () => {} },
    orphan: { softDelayMs: 0, graceMs: 0 },
  });
  const registration = { dispose: async () => {} };
  const hook = async () => registration;
  let exit!: () => void;
  const wait = new Promise<void>(r => { exit = r; });
  const ctx = {
    tool: { hook }, shell: { hook },
    rpc: { register: async () => ({ ...registration, events: { emit: async () => {} } }) },
    session: { list: async () => ({ data: [{ id: "old", title: "Archived", time: { archived: 12 } },
      { id: "s", title: "Shell", time: {} }] }) },
    event: { async *subscribe() {
      const task = (childSessionID: string) => ({ type: "experimental.job.updated", data: {
        info: { kind: "subagent", childSessionID, agent: "executor", description: "Review changes" },
      } });
      yield task("child");
      yield { type: "session.renamed", data: { sessionID: "s", title: "Renamed shell" } };
      yield task("s");
      const shell = { type: "shell.created", data: { info: { id: "sh", time: { started: 42 },
        pid: 81002, command: "demo", cwd: "/work" } } };
      const job = { type: "experimental.job.updated", data: { info: {
        id: "j", kind: "shell", sessionID: "s", shellID: "sh", status: "running" } } };
      yield* shellFirst ? [shell, job] : [job, shell];
      yield { type: "persistent-pty.updated", data: { sessionID: "old", terminal: {
        id: "pty", pid: 81004, command: "demo", cwd: "/work" } } };
      yield { type: "persistent-pty.updated", data: { sessionID: "child", terminal: {
        id: "child-pty", pid: 81005, command: "demo", cwd: "/work" } } };
      await wait;
      yield { type: "shell.exited", data: { id: "sh" } };
      yield { type: "pty.deleted", data: { id: "pty" } };
    } },
  };
  const cleanup = await setup(ctx as unknown as Parameters<typeof setup>[0], engine);
  try {
    await new Promise<void>(r => setImmediate(r));
    const before = await engine.snapshot();
    expect(before.roots[0]?.children[0]?.attribution).toMatchObject({ toolId: "job:j", sessionTitle: "Renamed shell" });
    expect(before.roots.find(n => n.sample.pid === 81005)?.attribution.sessionTitle).toBe("executor: Review changes");
    expect(before.roots[1]?.attribution).toMatchObject({ sessionTitle: "Archived", sessionClosedAt: 12 });
    rows = rows.filter(r => r.pid !== 81002);
    exit();
    await new Promise<void>(r => setImmediate(r));
    expect((await engine.snapshot()).roots.find(n => n.sample.pid === 81003)).toMatchObject({
      orphan: "confirmed", attribution: { sessionId: "s", sessionClosedAt: null },
    });
  } finally { exit(); await cleanup(); }
});

test("server hooks, cancellable sessions, RPC forwarding and complete disposal", async () => {
  expect(plugin.id).toBe("procscope");
  const hooks = new Map<string, (e: unknown) => void>();
  let disposed = 0,
    cancelled = false,
    closed = false;
  const registration = {
    async dispose() {
      disposed++;
    },
  };
  const hook = async (name: string, handler: (e: unknown) => void) => {
    hooks.set(name, handler);
    return registration;
  };
  const events: HarnessEvent[] = [],
    emitted: string[] = [];
  const engine = new ProcScopeEngine({
    collector: {
      async sample() {
        return [sample];
      },
      async dispose() {
        closed = true;
      },
    },
    gpu: null,
    orphan: { closedSuspectedMs: 0, closedGraceMs: 0, softDelayMs: 0, graceMs: 0 },
  });
  const ingest = engine.ingest.bind(engine);
  engine.ingest = (e) => {
    events.push(e);
    ingest(e);
  };
  let rpc!: Handlers;
  const context = {
    options: {},
    tool: { hook },
    shell: { hook },
    event: {
      async *subscribe({ signal }: { signal: AbortSignal }) {
        const data = { sessionID: "s", location: { directory: "/work" }, title: "test" };
        for (const type of ["session.created", "session.renamed", "session.archived", "session.unarchived"])
          yield { type, data };
        const shell = { id: "sh", command: "tool", cwd: "/work", time: { started: 42 }, pid: 81002, exit: 0 };
        yield { type: "session.shell.started", data: { ...data, shell } };
        yield {
          type: "session.shell.ended",
          data: { ...data, shell, output: { output: "password=private" } },
        };
        yield {
          type: "persistent-pty.added",
          data: { ...data, terminal: { id: "term", command: "bash", pid: 81003, cwd: "/work" } },
        };
        yield { type: "persistent-pty.removed", data: { ...data, ptyID: "term" } };
        yield { type: "session.execution.interrupted", data: { ...data, reason: "user" } };
        yield { type: "session.deleted", data };
        if (!signal.aborted)
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
        cancelled = true;
      },
    },
    rpc: {
      async register(_: unknown, handlers: Handlers) {
        rpc = handlers;
        return {
          ...registration,
          events: {
            async emit(name: string) {
              emitted.push(name);
            },
          },
        };
      },
    },
  };
  const cleanup = await setup(context as unknown as Parameters<typeof setup>[0], engine);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(events.slice(0, 4).map((e) => e.type)).toEqual([
      "session.start",
      "session.update",
      "session.end",
      "session.reopened",
    ]);
    expect(events[0]).toMatchObject({ title: "test", cwd: "/work" });
    expect(events.filter((e) => e.type === "tool.end").map((e) => e.toolId)).toEqual([
      "native:sh",
      "native:term",
    ]);
    expect(events.filter(e => e.type === "session.end").map(e => e.reason)).toEqual(["session.archived", "session.deleted"]);
    const tool = {
      sessionID: "s",
      id: "t",
      agent: "a",
      tool: "shell",
      input: { command: "test", workdir: "/work" },
    };
    hooks.get("execute.before")!(tool);
    const env: Record<string, string> = {};
    hooks.get("create.before")!({ command: "test", cwd: "/work", env, shell: "sh" });
    expect(env.PROCSCOPE_HARNESS).toBe("opencode");
    expect(env.PROCSCOPE_RUN_ID).toBeTruthy();
    expect(events.at(-1)).toMatchObject({
      type: "shell.prepare",
      sessionId: "s",
      toolId: "t",
      runId: env.PROCSCOPE_RUN_ID,
    });
    hooks.get("execute.after")!({ ...tool, status: "completed" });
    expect(events.at(-1)).toMatchObject({ type: "tool.end", success: true });
    engine.ingest({
      version: 1,
      harness: "opencode",
      type: "shell.spawn",
      pid: sample.pid,
      startedAt: sample.startedAt,
      toolId: "t",
      sessionId: "s",
      timestamp: Date.now(),
    });
    await engine.snapshot();
    expect(emitted).toEqual(["orphan"]);
    expect((await rpc.snapshot({ sessionId: "s" })).totals.processCount).toBe(1);
    expect((await rpc.history({ minutes: 5 })).points.length).toBeGreaterThan(0);
    expect((await rpc.syncTabs({ openSessionIds: [], tabsEnabled: true })).closedSessionCount).toBe(1);
    expect((await rpc.logs({ sessionId: "s", limit: 10 })).lines).toMatchObject([
      { pid: 81002, text: "[redacted]" },
    ]);
    const win = { ...tool, input: { command: "  test  ", cwd: "D:\\Work\\" } };
    hooks.get("execute.before")!(win);
    hooks.get("create.before")!({ command: "test", cwd: "d:/work", env, shell: "pwsh" });
    expect(events.at(-1)).toMatchObject({ type: "shell.prepare", toolId: "t" });
    hooks.get("execute.before")!({ ...win, id: "other" });
    hooks.get("create.before")!({ command: "test", cwd: "d:/work", env, shell: "pwsh" });
    expect(events.at(-1)?.type).toBe("tool.start");
    await hooks.get("execute.after")!({
      ...tool,
      status: "completed",
      result: { content: "ok password=private" },
    });
    await hooks.get("execute.after")!({
      ...tool,
      status: "error",
      error: { message: "failed Bearer secret" },
    });
    expect((await rpc.logs({ sessionId: "s", pid: sample.pid, limit: 10 })).lines).toMatchObject([
      { stream: "stdout", text: "ok [redacted]" },
      { stream: "stderr", text: "failed [redacted]" },
    ]);
    expect(
      (await rpc.killTree({ sessionId: "s", dryRun: true, pid: sample.pid, startedAt: 42 }))
        .confirmationToken,
    ).toBeTruthy();
  } finally {
    await cleanup();
  }
  expect(disposed).toBe(4);
  expect(cancelled && closed).toBe(true);
});

test("bounded log output removes known secret formats", () => {
  expect(
    snippet(
      'Bearer secret sk-secret ghp_secret AIzasecret token=secret "password":"secret value" password=secret api_key=secret',
    ),
  ).not.toContain("secret");
  expect(snippet("x".repeat(10000))).toHaveLength(2048);
});
