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
  const visit = (n: Node, depth: number) => {
    const visible =
      !isOpenCodeHost(n.sample.name) &&
      (filter === "all" || (filter === "closed" ? closed(n) : !n.attribution.sessionId));
    if (visible) rows.push({ node: n, depth });
    if (!visible || !folded.has(identity(n)))
      for (const child of n.children) visit(child, visible ? depth + 1 : depth);
  };
  for (const root of roots) visit(root, 0);
  return rows;
}
export function memory(bytes: number) {
  return bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(2)}GiB` : `${(bytes / 1048576).toFixed(1)}MiB`;
}
export function summary(roots: Node[]) {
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
    cpu: `${cpu.toFixed(1)}%`,
    rss: memory(rss),
    warning: count ? `⚠ 已关闭对话残留${count}个进程` : "",
  };
}

export function safe(value: string) {
  return value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 96);
}
export function describe(n: Node) {
  const p = n.sample;
  const ports = p.ports?.map((x) => `${x.protocol}:${x.port}`) ?? [];
  // Argument values, scripts, URLs, working directories and even flag names
  // can contain credentials. Never send raw command text to a UI component.
  const command = p.commandLine || n.attribution.command;
  return {
    name: p.name.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " "),
    status: closed(n) ? "已关闭残留" : "运行中",
    age: elapsed(Date.now() - p.startedAt),
    ports: (p.ports ? ports.slice(0, 8).join("、") || "无" : "未知") + (ports.length > 8 ? "…" : ""),
    owner: n.attribution.sessionId ? safe(title(n)) : "未关联",
    command: command ? safe(p.name) + "（路径与参数已隐藏）" : "不可用",
  };
}
export function restriction(node: Node): string {
  const owner = node.attribution.sessionId;
  const check = (n: Node): string => {
    const { sample: p, attribution: a } = n;
    if (p.pid <= 4 || sharedInfrastructure(p.name, p.commandLine)) return "系统或共享服务受保护";
    if (!a.sessionId) return "未关联对话，无法验证归属";
    if (a.sessionId !== owner) return "子进程属于其他对话";
    if (
      a.harness !== "opencode" ||
      !(a.confidence >= 0.95) ||
      !["pid-lineage", "inherited-detached", "env-token"].includes(a.method)
    )
      return "归属证据不足";
    for (const child of n.children) {
      const reason = check(child);
      if (reason) return reason;
    }
    return "";
  };
  return check(node);
}
export function shape(n: Node): string {
  return JSON.stringify(entries([n]).map(({ node }) => [identity(node), node.sample.parentPid]));
}

type Tab = { id: string; server: string; sessionId?: string; title: string };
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

// Tabs.Changed also fires on focus and retitles. Only a stable, single removal
// with intact surviving tabs AND a matching Sessions.Open inventory qualifies.
export function removed(before: Tab[], after: Tab[], open: string[]) {
  if (!after.length || before.length !== after.length + 1 || after.some((t) => !t.sessionId)) return;
  const matches = (a: Tab, b: Tab) => a.id === b.id && a.sessionId === b.sessionId;
  if (!after.every((t) => before.some((b) => matches(t, b)) && open.includes(t.sessionId!))) return;
  const id = before.find((b) => !after.some((t) => matches(t, b)))?.sessionId;
  if (id && !open.includes(id) && open.every((s) => after.some((t) => t.sessionId === s))) return id;
}

export async function response<M extends RpcMethod>(
  method: M,
  call: Promise<{ ok: boolean; status: number; json?: unknown }>,
): Promise<RpcResponse<M>> {
  const res = await call.catch(() => {
    throw new Error("无法连接Still Running?后台服务");
  });
  if (!res.ok) throw new Error(`Still Running?请求失败（${res.status}）`);
  // Desktop 2.6.6 passes the full HTTP body through ServerResponse.json,
  // unlike the terminal's already decoded RPC client.
  const body = res.json;
  if (!body || typeof body !== "object" || !("output" in body) || "error" in body)
    throw new Error("服务返回异常，请重试");
  const checked = RPC_DEFINITION.methods[method].output["~standard"].validate(body.output);
  if (!("value" in checked)) throw new Error("服务数据格式错误，请重试");
  if (method === "snapshot") {
    const snapshot = checked.value as RpcResponse<"snapshot">;
    if ((snapshot.roots.length === 0) !== (snapshot.totals.processCount === 0))
      throw new Error("进程统计不一致，请重试");
  }
  return checked.value as RpcResponse<M>;
}

// Use the terminal's token and PID/start-time checks, but bind button callbacks
// to the exact row and preview that were displayed, never to a list index.
export function preview(node: Node, force: boolean) {
  const view = select({ ...initial(), all: true }, [node]);
  return key(view, [node], force ? "f" : "x").request!;
}
export function reviewed(node: Node, force: boolean, reply: KillTreeResult) {
  const view = select({ ...initial(), all: true }, [node]);
  if (!reply.dryRun) return { ...view, message: "预览无效" };
  return result(view, preview(node, force), reply, title(node));
}
export function confirm(view: View, current: Node | undefined) {
  if (!view.pending || !current || identity(current) !== view.selected || restriction(current)) return;
  return key(view, [current], "y").request;
}
