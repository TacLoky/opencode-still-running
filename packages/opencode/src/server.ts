import { randomUUID } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import { ProcScopeEngine, flatten, type ExternalProcessOwner, type ExternalProcessOwnerProvider } from "@procscope/core";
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
type Tool = { sessionId: string; toolId: string };
type Job = {
  tool?: Tool;
  shell?: { pid?: number | undefined; time: { started: number }; command: string; cwd: string };
  observed?: boolean;
  ended?: boolean;
};
function share(engine: ProcScopeEngine) {
  return {
    engine, references: 0, hydrated: false, hydrating: false,
    changed: new Set<string>(),
    active: new Map<string, Tool & { command?: string; cwd?: string; owner: AbortSignal }>(),
    jobs: new Map<string, Job>(),
    nativeTools: new Map<string, Tool>(),
    listeners: new Set<() => void>(),
  };
}
const ownerKey = Symbol.for("opencode.processOwners.v1");
export function* externalOwners(): Iterable<ExternalProcessOwner> {
  try {
    const registry = (globalThis as { [ownerKey]?: Set<ExternalProcessOwnerProvider> | Map<string, ExternalProcessOwnerProvider> })[ownerKey];
    if (!(registry instanceof Map || registry instanceof Set)) return;
    let providers = 0, remaining = 512;
    for (const provider of registry.values()) {
      if (++providers > 512) break;
      try {
        for (const entry of provider()) {
          yield entry;
          if (--remaining === 0) return;
        }
      } catch { /* One provider cannot suppress the others. */ }
    }
  } catch { /* A registry may be unavailable in isolated runtimes. */ }
}
const engineKey = Symbol.for("procscope.local.background.v7");
const runtime = globalThis as typeof globalThis & {
  [engineKey]?: ReturnType<typeof share>;
};
const injected = new WeakMap<ProcScopeEngine, ReturnType<typeof share>>();
function acquireEngine(supplied?: ProcScopeEngine) {
  const shared = supplied ? injected.get(supplied) ?? share(supplied) :
    (runtime[engineKey] ??= share(new ProcScopeEngine({
      localOpenCode: true,
      externalOwners,
      hostRoots: [{ pid: process.pid, harness: "opencode" }],
    })));
  if (supplied) injected.set(supplied, shared);
  shared.references++;
  return shared;
}
export async function setup(ctx: Plugin.Context, supplied?: ProcScopeEngine) {
  const shared = acquireEngine(supplied);
  const { engine, active, jobs, nativeTools, changed, listeners } = shared;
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
  function remember<T>(map: Map<string, T>, id: string, value: T) {
    map.delete(id);
    if (map.size >= 1024) map.delete(map.keys().next().value!);
    map.set(id, value);
  }
  function end(tool: Tool, success = false) {
    engine.ingest({ ...base(tool.sessionId), type: "tool.end", toolId: tool.toolId, success });
  }
  function join(id: string, update: Job) {
    const job = jobs.get(id) ?? {};
    if (job.tool && update.tool) {
      if (job.tool.sessionId !== update.tool.sessionId) return;
      // Job and native metadata can refer to the same shell with different IDs.
      if (job.observed || !update.shell) update.tool = job.tool;
    }
    Object.assign(job, update);
    remember(jobs, id, job);
    const { tool, shell } = job;
    if (!tool) return;
    if (shell?.pid && !job.observed) {
      engine.observeShell({ ...base(tool.sessionId), type: "shell.spawn", toolId: tool.toolId,
        pid: shell.pid, startedAt: shell.time.started, command: shell.command, cwd: shell.cwd });
      job.observed = true;
    }
    if (job.ended) {
      end(tool);
      if (shell) jobs.delete(id);
    }
  }
  async function hydrate() {
    const deadline = Date.now() + 10000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 10000); });
    try {
      // Omitting archived includes both live and archived sessions in 2.6.6.
      let cursor: string | undefined;
      for (let i = 0; i < 40 && Date.now() < deadline && !abort.signal.aborted; i++) {
        const page = await Promise.race([ctx.session.list({ limit: 100, cursor }), timeout]);
        if (!page || abort.signal.aborted || changed.size >= 4096) return;
        for (const s of page.data.slice(0, 100)) {
          if (changed.has(s.id)) continue;
          if (s.title) engine.ingest({ ...base(s.id), type: "session.update", title: s.title });
          if (s.time.archived != null) engine.ingest({ ...base(s.id), type: "session.end",
            timestamp: s.time.archived, reason: "session.archived" });
        }
        if (!page.cursor?.next || page.cursor.next === cursor) break;
        cursor = page.cursor.next;
      }
    } catch {
      // An unavailable inventory must not prevent live subscriptions.
    } finally {
      clearTimeout(timer);
      shared.hydrating = false;
      changed.clear();
    }
  }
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
        "persistent-pty.updated",
        "persistent-pty.removed",
        "pty.exited",
        "pty.deleted",
        "shell.created",
        "shell.exited",
        "shell.deleted",
        "experimental.job.updated",
      ],
    })) {
      if (abort.signal.aborted) break;
      if (e.type === "experimental.job.updated") {
        const info = e.data.info;
        if (info.kind === "subagent" && info.childSessionID?.trim() && info.description?.trim()) {
          const child = base(info.childSessionID);
          if (!engine.hasSessionTitle(child.sessionId, child.harness)) {
            const agent = info.agent?.trim();
            const title = (agent ? `${agent}: ` : "") + info.description.trim();
            engine.ingest({ ...child, type: "session.update", title: title.slice(0, 160) });
          }
        }
        if (info.kind === "shell") join(info.shellID, {
          tool: { sessionId: info.sessionID, toolId: "job:" + info.id },
          ...(["completed", "error", "cancelled"].includes(info.status) && { ended: true }),
        });
        continue;
      }
      if (e.type === "shell.created") {
        const shell = e.data.info;
        const metadata = "metadata" in shell ? shell.metadata : undefined;
        const sessionId = field(metadata, "sessionID");
        const callID = field(metadata, "callID");
        join(shell.id, { shell, ...(sessionId && { tool: { sessionId, toolId: callID || "shell:" + shell.id } }) });
        continue;
      }
      if (e.type === "shell.exited" || e.type === "shell.deleted") {
        join(e.data.id, { ended: true });
        continue;
      }
      if (e.type === "pty.exited" || e.type === "pty.deleted") {
        const tool = nativeTools.get(e.data.id);
        if (tool) end(tool);
        nativeTools.delete(e.data.id);
        continue;
      }
      const sessionId = e.data.sessionID;
      const envelope = base(sessionId);
      if (shared.hydrating && changed.size < 4096 && ["session.created", "session.renamed", "session.archived", "session.deleted",
        "session.unarchived"].includes(e.type)) changed.add(sessionId);
      if (e.type === "session.execution.interrupted" && ["shutdown", "user"].includes(e.data.reason)) {
        for (const [key, tool] of active) if (tool.sessionId === sessionId) {
          end(tool);
          active.delete(key);
        }
      } else if (e.type === "session.shell.started" || e.type === "persistent-pty.added" || e.type === "persistent-pty.updated") {
        const shell = e.type === "session.shell.started" ? e.data.shell : e.data.terminal;
        const key = shell.id;
        // A second lifecycle notification must not replace the native call identity.
        if (e.type === "session.shell.started" && jobs.get(key)?.observed) continue;
        if (e.type !== "session.shell.started" && e.data.terminal.status === "exited") {
          const prior = nativeTools.get(key);
          if (prior) end(prior);
          nativeTools.delete(key);
          continue;
        }
        if (nativeTools.has(key)) continue;
        const matches = [...active.values()].filter(
          (t) =>
            t.sessionId === sessionId &&
            t.command &&
            normalize(t.command) === normalize(shell.command) &&
            (!t.cwd || normalize(t.cwd) === normalize(shell.cwd)),
        );
        // A native shell identity is safer than guessing which overlapping tool owns it.
        const toolId = matches.length === 1 ? matches[0]!.toolId : "native:" + shell.id;
        remember(nativeTools, key, { sessionId, toolId });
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
        const tool = nativeTools.get(id);
        nativeTools.delete(id);
        if (tool) end(tool, e.type === "persistent-pty.removed" || e.data.shell.exit === 0);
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
          cwd: e.data.location?.directory ?? "",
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
  function startListening() {
    events = listen().catch(() => {
      if (!abort.signal.aborted) console.warn("Still Running?: session subscription interrupted");
    });
  }
  async function cleanup() {
    if (abort.signal.aborted) return;
    abort.abort();
    unsubscribe?.();
    const owner = listeners.values().next().value === startListening;
    listeners.delete(startListening);
    if (owner) listeners.values().next().value?.();
    for (const [key, tool] of active) if (tool.owner === abort.signal) active.delete(key);
    await Promise.allSettled([...registrations.splice(0).map((r) => r.dispose()), events]);
    if (--shared.references) return;
    if (supplied) injected.delete(engine);
    else if (runtime[engineKey] === shared) delete runtime[engineKey];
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
        remember(active, JSON.stringify([e.sessionID, e.id]), { ...tool, owner: abort.signal });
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
      await ctx.tool.hook("execute.after", (e) => {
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
        const snapshot = engine.getCachedSnapshot({ sessionId: e.sessionID, harness: "opencode" });
        const owners = flatten(snapshot?.roots ?? []).filter((n) => n.attribution.toolId === e.id);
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
    // Verified with two locations on 2.6.6: both receive the same shell.created.
    listeners.add(startListening);
    if (listeners.size === 1) startListening();
    if (!shared.hydrated && ctx.session) {
      shared.hydrated = shared.hydrating = true;
      queueMicrotask(() => void hydrate());
    }
    engine.start();
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export default { id: "procscope", setup: (ctx) => setup(ctx) } satisfies Plugin.Plugin;
