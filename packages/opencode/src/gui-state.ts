import type { AttributedProcessNode as Node, KillTreeResult, SyncTabsRequest } from "@procscope/protocol";
import {
  isOpenCodeHost,
  isCoreProtected,
  isSharedService,
  RPC_DEFINITION,
  type RpcMethod,
  type RpcResponse,
} from "@procscope/protocol";
import {
  category,
  status,
  elapsed,
  identity,
  initial,
  key,
  result,
  select,
  title,
  compareUsage,
  type View,
} from "./overlay-state.js";

export type Filter = "all" | "closed" | "unknown" | "shared";
export type SortMode = "tree" | "cpu" | "rss";
export type Entry = { node: Node; depth: number };
export function entries(roots: Node[], filter: Filter = "all", folded = new Set<string>(), sort: SortMode = "tree") {
  const rows: Entry[] = [];
  const stack = roots.map(n => ({ n, depth: 0 })).reverse();
  while (stack.length) {
    const { n, depth } = stack.pop()!;
    const visible =
      !isOpenCodeHost(n.sample.name) &&
      (filter === "all" || category(n) === (filter === "closed" ? "leftover" : filter === "unknown" ? "unlinked" : "shared"));
    if (visible) rows.push({ node: n, depth: sort === "tree" ? depth : 0 });
    if (sort !== "tree" || !visible || !folded.has(identity(n)))
      for (let i = n.children.length - 1; i >= 0; i--)
        stack.push({ n: n.children[i]!, depth: visible ? depth + 1 : depth });
  }
  return sort === "tree" ? rows : rows.sort((a, b) => compareUsage(a.node, b.node, sort));
}
export function memory(bytes: number) {
  return bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(2)}GiB` : `${(bytes / 1048576).toFixed(1)}MiB`;
}
export function summary(roots: Node[], en = false) {
  const nodes = entries(roots);
  let cpu = 0,
    rss = 0,
    count = 0,
    unlinked = 0,
    shared = 0,
    trees = 0;
  for (const { node: n, depth } of nodes) {
    cpu += n.sample.cpuPercent;
    rss += n.sample.rssBytes;
    const kind = category(n);
    if (kind === "leftover") count++;
    if (kind === "unlinked") unlinked++;
    if (kind === "shared") shared++;
    if (!depth) trees++;
  }
  return {
    total: nodes.length,
    trees,
    count,
    unlinked,
    shared,
    cpu: nodes.length && nodes.every(r => r.node.sample.cpuAvailable === false) ? "—" : `${cpu.toFixed(1)}%`,
    rss: nodes.length && nodes.every(r => r.node.sample.rssAvailable === false) ? "—" : memory(rss),
    warning: count ? en ? `⚠ ${count} leftover processes` : `⚠ 残留${count}个进程` : "",
  };
}

export function safe(value: string) {
  return value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 96);
}
// Only emit known public product names, never an arbitrary substring from argv.
const services = ["context-mode", "premiere-pro-mcp", "rea-agents", "rea", "tsserver",
  "pyright", "rust-analyzer", "gopls", "clangd"] as const;
function identifyService(value: string) {
  for (const arg of value.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? []) {
    const path = arg.replace(/^["']|["']$/g, "").replaceAll("\\", "/").toLowerCase();
    if (/^-|[=?#&]|:\/\/|(?:^|\/)(?:users|home)\/[^/]+$/i.test(path)) continue;
    const parts = path.replace(/^(?:[a-z]:)?\/(?:users|home)\/[^/]+\//i, "").split("/");
    const leaf = parts.pop()?.replace(/\.(?:exe|[cm]?js|pyw?|cmd)$/, "");
    for (const name of services) {
      if (leaf === name || (name === "pyright" && leaf === "pyright-langserver")) return name;
      if (parts.includes(name) && /^(?:index|main|server|cli|mcp|mcp-server|__main__|start)$/.test(leaf ?? "")) return name;
    }
  }
}
export function serviceName(n: Node): string | undefined {
  const command = n.sample.commandLine ?? "";
  const name = identifyService(n.sample.name) ?? identifyService(command);
  if (name) return name;
  if (/launch-silent\.pyw\b/i.test(command) || /^(?:pythonw?|node)(?:\.exe)?$/i.test(n.sample.name)) {
    for (const child of n.children) {
      const childName = identifyService(child.sample.commandLine ?? "");
      if (childName) return childName;
    }
  }
}
export function origin(n: Node, en = false) {
  if (n.attribution.sessionId) return safe(title(n)).trim() || safe(n.attribution.sessionId);
  if (category(n) === "shared") {
    const name = serviceName(n);
    return name ? (en ? "Shared · " : "共享服务 · ") + name : en ? "Shared (global)" : "共享服务（跨对话）";
  }
  if (/^agy(?:\.exe)?$/i.test(n.sample.name)) return en ? "Unlinked (ACP)" : "未关联（ACP会话进程）";
  return en ? "Unlinked" : "未关联";
}
const methods = {
  "pid-lineage": ["原生进程链路", "Native PID lineage"],
  "env-token": ["环境变量令牌", "Env token"],
  "inherited-detached": ["脱离后继承", "Detached lineage"],
  "window-heuristic": ["时间窗口匹配", "Window match"],
  unattributed: ["无归属信号", "None"],
} as const;
export function describe(n: Node, en = false) {
  const p = n.sample;
  const ports = p.ports?.map((x) => `${x.protocol}:${x.port}`) ?? [];
  // Argument values, scripts, URLs, working directories and even flag names
  // can contain credentials. Never send raw command text to a UI component.
  const command = p.commandLine || n.attribution.command;
  return {
    name: p.name.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " "),
    status: status(n, en),
    age: elapsed(Date.now() - p.startedAt),
    ports: (p.ports ? ports.slice(0, 8).join(en ? ", " : "、") || (en ? "None" : "无") : en ? "Unknown" : "未知") + (ports.length > 8 ? "…" : ""),
    owner: origin(n, en),
    tool: safe(n.attribution.toolName ?? "").trim(),
    method: methods[n.attribution.method][en ? 1 : 0],
    command: command ? safe(p.name) + (en ? " (path and arguments hidden)" : "（路径与参数已隐藏）") : en ? "Unavailable" : "不可用",
  };
}
export function restriction(node: Node, en = false): string {
  const owner = node.attribution.sessionId;
  const queue = [node];
  for (const n of queue) {
    const p = n.sample;
    if (p.pid <= 4 || isCoreProtected(p.name)) return en ? "Core host or OS process protected" : "系统或OpenCode宿主受保护";
    queue.push(...n.children);
  }
  for (const { attribution: a, sample: p } of queue) {
    if (!owner) {
      if (a.sessionId) return en ? "Child belongs to an attributed session; target the child instead" : "子进程属于已知对话，请改选该子进程操作";
      continue;
    }
    if (isSharedService(p.name, p.commandLine)) return en ? "Shared service in session tree" : "对话进程树包含共享服务";
    if (a.sessionId !== owner) return en ? "Child belongs to a different session" : "子进程属于其他对话";
    if (
      a.harness !== "opencode" ||
      !(a.confidence >= 0.95) ||
      !["pid-lineage", "inherited-detached", "env-token"].includes(a.method)
    )
      return en ? "Insufficient ownership evidence" : "归属证据不足";
  }
  return "";
}
export function shape(n: Node): string {
  return JSON.stringify(entries([n]).map(({ node }) => [identity(node), node.sample.parentPid, category(node)]));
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
