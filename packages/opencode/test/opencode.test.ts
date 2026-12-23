import { expect, test } from "bun:test";
import { ProcScopeEngine } from "@procscope/core";
import { type HarnessEvent, type RpcMethod, type RpcRequest, type RpcResponse } from "@procscope/protocol";
import plugin, { setup, snippet } from "../src/server.js";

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
