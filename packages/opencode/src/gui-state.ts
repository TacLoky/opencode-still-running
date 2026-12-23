import type { AttributedProcessNode as Node, KillTreeResult, SyncTabsRequest } from "@procscope/protocol";
import {
  isOpenCodeHost,
  sharedInfrastructure,
  RPC_DEFINITION,
  type RpcMethod,
  type RpcResponse,
} from "@procscope/protocol";
import {
  closed,
  elapsed,
  identity,
  initial,
  key,
  result,
  select,
  title,
  type View,
} from "./overlay-state.js";

export type Filter = "all" | "closed" | "unknown";
export type Entry = { node: Node; depth: number };
export function entries(roots: Node[], filter: Filter = "all", folded = new Set<string>()) {
  const rows: Entry[] = [];
  const stack = roots.map(n => ({ n, depth: 0 })).reverse();
  while (stack.length) {
    const { n, depth } = stack.pop()!;
    const visible =
      !isOpenCodeHost(n.sample.name) &&
      (filter === "all" || (filter === "closed" ? closed(n) : !n.attribution.sessionId));
    if (visible) rows.push({ node: n, depth });
    if (!visible || !folded.has(identity(n)))
      for (let i = n.children.length - 1; i >= 0; i--)
        stack.push({ n: n.children[i]!, depth: visible ? depth + 1 : depth });
  }
  return rows;
}
export function memory(bytes: number) {
  return bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(2)}GiB` : `${(bytes / 1048576).toFixed(1)}MiB`;
}
export function summary(roots: Node[], en = false) {
  const nodes = entries(roots);
  let cpu = 0,
    rss = 0,
    count = 0,
    unknown = 0,
    trees = 0;
  for (const { node: n, depth } of nodes) {
    cpu += n.sample.cpuPercent;
    rss += n.sample.rssBytes;
    if (closed(n)) count++;
    if (!n.attribution.sessionId) unknown++;
    if (!depth) trees++;
  }
  return {
    total: nodes.length,
    trees,
    count,
    unknown,
    cpu: nodes.length && nodes.every(r => r.node.sample.cpuAvailable === false) ? "—" : `${cpu.toFixed(1)}%`,
    rss: nodes.length && nodes.every(r => r.node.sample.rssAvailable === false) ? "—" : memory(rss),
    warning: count ? en ? `⚠ ${count} processes from closed sessions` : `⚠ 已关闭对话残留${count}个进程` : "",
  };
}

export function safe(value: string) {
  return value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 96);
}
export function describe(n: Node, en = false) {
  const p = n.sample;
  const ports = p.ports?.map((x) => `${x.protocol}:${x.port}`) ?? [];
  // Argument values, scripts, URLs, working directories and even flag names
  // can contain credentials. Never send raw command text to a UI component.
  const command = p.commandLine || n.attribution.command;
  return {
    name: p.name.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " "),
    status: closed(n) ? (en ? "Closed session" : "已关闭残留") : (en ? "Running · closure unknown" : "运行中 · 关闭状态未知"),
    age: elapsed(Date.now() - p.startedAt),
    ports: (p.ports ? ports.slice(0, 8).join(en ? ", " : "、") || (en ? "None" : "无") : en ? "Unknown" : "未知") + (ports.length > 8 ? "…" : ""),
    owner: n.attribution.sessionId ? safe(title(n)) : en ? "Unlinked" : "未关联",
    command: command ? safe(p.name) + (en ? " (path and arguments hidden)" : "（路径与参数已隐藏）") : en ? "Unavailable" : "不可用",
  };
}
export function restriction(node: Node, en = false): string {
  const owner = node.attribution.sessionId;
  const queue = [node];
  for (const n of queue) {
    const { sample: p, attribution: a } = n;
    if (p.pid <= 4 || sharedInfrastructure(p.name, p.commandLine)) return en ? "Protected service" : "系统或共享服务受保护";
    if (!a.sessionId) return en ? "Unlinked; owner unknown" : "未关联对话，无法验证归属";
    if (a.sessionId !== owner) return en ? "Child belongs to a different session" : "子进程属于其他对话";
    if (
      a.harness !== "opencode" ||
      !(a.confidence >= 0.95) ||
      !["pid-lineage", "inherited-detached", "env-token"].includes(a.method)
    )
      return en ? "Insufficient ownership evidence" : "归属证据不足";
    for (const child of n.children) queue.push(child);
  }
  return "";
}
export function shape(n: Node): string {
  return JSON.stringify(entries([n]).map(({ node }) => [identity(node), node.sample.parentPid]));
}

type Tab = { id: string; server: string; sessionId?: string; kind?: string; title: string };
export function tabState(tabs: Tab[], server: string, active?: string): SyncTabsRequest {
  const titles = Object.fromEntries(
    tabs.flatMap((t) => (t.server === server && t.sessionId ? [[t.sessionId, t.title]] : [])),
  );
  return {
    tabsEnabled: true,
    openSessionIds: Object.keys(titles),
    sessionTitles: titles,
    activeSessionId: active ?? null,
  };
}

// A draft is positive evidence of a live window, unlike an empty inventory.
export function removed(before: Tab[], after: Tab[], open: string[]) {
  if (!after.length || !before.length || after.some(t => !t.sessionId && t.kind !== "draft")) return;
  if (after.some(t => t.sessionId && (!open.includes(t.sessionId) ||
    !before.some(b => b.id === t.id && b.sessionId === t.sessionId)))) return;
  if (open.some(id => !after.some(t => t.sessionId === id))) return;
  const lost = new Set(before.flatMap(t => t.sessionId && !open.includes(t.sessionId) &&
    !after.some(a => a.id === t.id && a.kind !== "draft") ? [t.sessionId] : []));
  if (lost.size) return [...lost].sort();
}

export async function response<M extends RpcMethod>(
  method: M,
  call: Promise<{ ok: boolean; status: number; json?: unknown }>,
  en = false,
): Promise<RpcResponse<M>> {
  const res = await call.catch(() => {
    throw new Error(en ? "Cannot connect to Still Running?" : "无法连接Still Running?后台服务");
  });
  if (!res.ok) throw new Error(en ? `Request failed (${res.status})` : `Still Running?请求失败（${res.status}）`);
  // Desktop 2.6.6 passes the full HTTP body through ServerResponse.json,
  // unlike the terminal's already decoded RPC client.
  const body = res.json;
  if (!body || typeof body !== "object" || !("output" in body) || "error" in body)
    throw new Error(en ? "Invalid response; retry" : "服务返回异常，请重试");
  const checked = RPC_DEFINITION.methods[method].output["~standard"].validate(body.output);
  if (!("value" in checked)) throw new Error(en ? "Invalid data; retry" : "服务数据格式错误，请重试");
  if (method === "snapshot") {
    const snapshot = checked.value as RpcResponse<"snapshot">;
    if ((snapshot.roots.length === 0) !== (snapshot.totals.processCount === 0))
      throw new Error(en ? "Inconsistent process counts; retry" : "进程统计不一致，请重试");
  }
  return checked.value as RpcResponse<M>;
}

// Use the terminal's token and PID/start-time checks, but bind button callbacks
// to the exact row and preview that were displayed, never to a list index.
export function preview(node: Node, force: boolean) {
  const view = select({ ...initial(), all: true }, [node]);
  return key(view, [node], force ? "f" : "x").request!;
}
export function reviewed(node: Node, force: boolean, reply: KillTreeResult, en = false) {
  const view = select({ ...initial(), all: true }, [node]);
  if (!reply.dryRun) return { ...view, message: en ? "Invalid preview" : "预览无效" };
  if (restriction(node, en)) return { ...view, message: restriction(node, en) };
  return result(view, preview(node, force), reply, title(node), en, node);
}
export function confirm(view: View, current: Node | undefined) {
  if (!view.pending || !current || identity(current) !== view.selected || restriction(current)) return;
  return key(view, [current], "y").request;
}
