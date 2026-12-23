import { randomUUID } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import { ProcScopeEngine, flatten } from "@procscope/core";
import { RPC_DEFINITION } from "./rpc.js";

function field(input: unknown, key: string) {
  if (!input || typeof input !== "object" || !Object.hasOwn(input, key)) return;
  const value = (input as Record<string, unknown>)[key];
  if (typeof value === "string" && value.trim()) return value.slice(0, 4096);
}

export function snippet(value: unknown) {
  if (typeof value !== "string") return "";
  return value
    .slice(0, 8192)
    .replace(/\bBearer\s+[^\s"',;]+|\b(?:sk-|ghp_|AIza)[\w.-]+/gi, "[redacted]")
    .replace(
      /\b(?:[\w-]*token|password|api[_-]?key)["']?\s*[:=]\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s&,;]+)/gi,
      "[redacted]",
    )
    .slice(0, 2048);
}
const normalize = (value: string) => {
  const s = value.trim();
  return /^(?:[a-z]:[\\/]|\\\\)/i.test(s) ? s.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase() : s;
};
// OpenCode registers hooks/RPC per location. Share collection and ownership
// across those registrations, but never across processes or network servers.
const engineKey = Symbol.for("procscope.local.background.v4");
const runtime = globalThis as typeof globalThis & {
  [engineKey]?: { engine: ProcScopeEngine; references: number };
};
function acquireEngine() {
  const shared = (runtime[engineKey] ??= {
    engine: new ProcScopeEngine({
      localOpenCode: true,
      hostRoots: [{ pid: process.pid, harness: "opencode" }],
    }),
    references: 0,
  });
  shared.references++;
  return shared.engine;
}
export async function setup(ctx: Plugin.Context, supplied?: ProcScopeEngine) {
  const engine = supplied ?? acquireEngine();
  const active = new Map<string, { sessionId: string; toolId: string; command?: string; cwd?: string }>();
  const abort = new AbortController();
  const registrations: { dispose(): Promise<void> }[] = [];
  let unsubscribe: (() => void) | undefined;
  let events: Promise<void> | undefined;
  const base = (sessionId: string) =>
    ({
      version: 1,
      harness: "opencode",
      timestamp: Date.now(),
      sessionId,
    }) as const;
  const nativeTools = new Map<string, string>();
  async function listen() {
    for await (const e of ctx.event.subscribe({
      signal: abort.signal,
      types: [
        "session.created",
        "session.renamed",
        "session.archived",
        "session.deleted",
        "session.unarchived",
        "session.execution.interrupted",
        "session.shell.started",
        "session.shell.ended",
        "persistent-pty.added",
        "persistent-pty.removed",
      ],
    })) {
      if (abort.signal.aborted) break;
      const sessionId = e.data.sessionID;
      const envelope = base(sessionId);
      if (e.type === "session.shell.started" || e.type === "persistent-pty.added") {
        const shell = e.type === "session.shell.started" ? e.data.shell : e.data.terminal;
        const key = JSON.stringify([sessionId, shell.id]);
        const matches = [...active.values()].filter(
          (t) =>
            t.sessionId === sessionId &&
            t.command &&
            normalize(t.command) === normalize(shell.command) &&
            (!t.cwd || normalize(t.cwd) === normalize(shell.cwd)),
        );
        // A native shell identity is safer than guessing which overlapping tool owns it.
        const toolId = matches.length === 1 ? matches[0]!.toolId : "native:" + shell.id;
        nativeTools.set(key, toolId);
        const startedAt = e.type === "session.shell.started" ? e.data.shell.time.started : envelope.timestamp;
        if (shell.pid)
          engine.observeShell({
            ...envelope,
            type: "shell.spawn",
            pid: shell.pid,
            toolId,
            startedAt,
            command: shell.command,
            cwd: shell.cwd,
          });
        else
          engine.ingest({
            ...envelope,
            type: "shell.prepare",
            runId: randomUUID(),
            toolId,
            startedAt,
            command: shell.command,
            cwd: shell.cwd,
          });
      } else if (e.type === "session.shell.ended" || e.type === "persistent-pty.removed") {
        const id = e.type === "session.shell.ended" ? e.data.shell.id : e.data.ptyID;
        const key = JSON.stringify([sessionId, id]);
        const toolId = nativeTools.get(key);
        nativeTools.delete(key);
        if (toolId)
          engine.ingest({
            ...envelope,
            type: "tool.end",
            toolId,
            success: e.type === "persistent-pty.removed" || e.data.shell.exit === 0,
          });
        if (e.type === "session.shell.ended" && e.data.shell.pid)
          engine.ingest({
            ...envelope,
            type: "log.chunk",
            stream: "stdout",
            pid: e.data.shell.pid,
            text: snippet(e.data.output.output),
          });
      } else if (e.type === "session.unarchived")
        engine.ingest({ ...envelope, type: "session.reopened", reason: e.type });
      else if (e.type === "session.created")
        engine.ingest({
          ...base(sessionId),
          type: "session.start",
          ...(e.data.title && { title: e.data.title }),
          cwd: e.data.location.directory,
        });
      else if (e.type === "session.renamed")
        engine.ingest({ ...base(sessionId), type: "session.update", title: e.data.title });
      else if (e.type === "session.archived" || e.type === "session.deleted") {
        for (const [key, tool] of active) if (tool.sessionId === sessionId) active.delete(key);
        engine.ingest({
          ...base(sessionId),
          type: "session.end",
          reason: e.type,
        });
      }
    }
  }
  async function cleanup() {
    if (abort.signal.aborted) return;
    abort.abort();
    unsubscribe?.();
    active.clear();
    nativeTools.clear();
    await Promise.allSettled([...registrations.splice(0).map((r) => r.dispose()), events]);
    if (!supplied && runtime[engineKey]?.engine === engine) {
      if (--runtime[engineKey].references) return;
      delete runtime[engineKey];
    }
    await engine.dispose();
  }
  try {
    registrations.push(
      await ctx.tool.hook("execute.before", (e) => {
        const command = field(e.input, "command");
        const cwd = field(e.input, "cwd") ?? field(e.input, "workdir");
        const tool = {
          sessionId: e.sessionID,
          toolId: e.id,
          ...(command && { command }),
          ...(cwd && { cwd }),
        };
        active.set(JSON.stringify([e.sessionID, e.id]), tool);
        engine.ingest({
          ...base(e.sessionID),
          ...tool,
          type: "tool.start",
          name: e.tool,
          agentId: e.agent,
        });
      }),
    );
    registrations.push(
      await ctx.tool.hook("execute.after", async (e) => {
        active.delete(JSON.stringify([e.sessionID, e.id]));
        engine.ingest({
          ...base(e.sessionID),
          type: "tool.end",
          toolId: e.id,
          success: e.status === "completed",
        });
        const text =
          e.status === "completed"
            ? snippet(e.result?.output) || snippet(e.result?.content) || snippet(e.result)
            : snippet(e.error?.message) || snippet(e.error);
        if (!text) return;
        const snapshot = await engine
          .getLatestSnapshot({ sessionId: e.sessionID, harness: "opencode" })
          .catch(() => null);
        if (!snapshot || abort.signal.aborted) return;
        const owners = flatten(snapshot.roots).filter((n) => n.attribution.toolId === e.id);
        // Short-lived tools can finish between samples. Attribute those lines to the
        // plugin host within this session, never to another tool's process.
        engine.ingest({
          ...base(e.sessionID),
          type: "log.chunk",
          pid: owners[0]?.sample.pid ?? process.pid,
          stream: e.status === "completed" ? "stdout" : "stderr",
          text,
        });
      }),
    );
    registrations.push(
      await ctx.shell.hook("create.before", (e) => {
        const runId = randomUUID();
        e.env.PROCSCOPE_RUN_ID = runId;
        e.env.PROCSCOPE_HARNESS = "opencode";
        // Shell hooks carry no session ID. Never guess between concurrent tools.
        const matches = [...active.values()].filter(
          (t) =>
            (!t.command || normalize(t.command) === normalize(e.command)) &&
            (!t.cwd || normalize(t.cwd) === normalize(e.cwd)),
        );
        const exact = matches.filter((t) => t.command);
        if (exact.length !== 1) return;
        const tool = exact[0]!;
        const envelope = base(tool.sessionId);
        engine.ingest({
          ...envelope,
          type: "shell.prepare",
          runId,
          toolId: tool.toolId,
          command: e.command,
          cwd: e.cwd,
          shell: e.shell,
          startedAt: envelope.timestamp,
        });
      }),
    );
    const rpc = await ctx.rpc.register(RPC_DEFINITION, {
      snapshot: (q) => engine.getLatestSnapshot(q),
      history: async (q) => engine.chart(q),
      syncTabs: async (q) => engine.syncOpenTabs(q),
      logs: async (q) => engine.logs(q),
      killTree: (q) => engine.killTree(q),
    });
    registrations.push(rpc);
    unsubscribe = engine.onOrphan((a) => {
      void rpc.events.emit("orphan", a).catch(() => {});
    });
    events = listen().catch(() => {
      if (!abort.signal.aborted) console.warn("Still Running?: session subscription interrupted");
    });
    engine.start();
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export default { id: "procscope", setup: (ctx) => setup(ctx) } satisfies Plugin.Plugin;
