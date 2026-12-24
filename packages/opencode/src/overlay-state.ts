import type {
  AttributedProcessNode as Node,
  KillTreeRequest,
  KillTreeResult,
  ProcScopeSnapshot,
} from "@procscope/protocol";
import { aggregateMetrics, matchesPlan, isCoreProtected, isSharedService, type ProcessIdentity } from "@procscope/protocol";
import { reasons } from "./presentation.js";
import type { SortMode } from "./gui-state.js";
export const clean = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
export const truncate = (s: string, n = 24) =>
  clean(s).length > n ? clean(s).slice(0, n - 1) + "…" : clean(s);
export const identity = (n: Node) =>
  JSON.stringify([n.attribution.sessionId, n.sample.pid, n.sample.startedAt]);
export function trees(snapshot: ProcScopeSnapshot) {
  const roots: Node[] = [];
  const seen = new Set<string>();
  const stack = snapshot.roots.map(n => ({ n, dest: roots })).reverse();
  while (stack.length) {
    const { n, dest } = stack.pop()!;
    const key = `${n.sample.pid}:${n.sample.startedAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const children: Node[] = [];
    dest.push({ ...n, children });
    for (let i = n.children.length - 1; i >= 0; i--) stack.push({ n: n.children[i]!, dest: children });
  }
  return roots;
}
export const closed = (n: Node) => !!n.attribution.sessionId && n.attribution.sessionClosedAt != null &&
  ["tab-closed", "session.archived", "session.deleted"].includes(n.attribution.sessionClosedReason ?? "");
export const leftover = (n: Node) => closed(n) || (!!n.attribution.sessionId && n.orphan === "confirmed");
export function category(n: Node) {
  if (n.sample.pid <= 4 || isCoreProtected(n.sample.name)) return "protected";
  if (isSharedService(n.sample.name, n.sample.commandLine)) return "shared";
  return leftover(n) ? "leftover" : n.attribution.sessionId ? "running" : "unlinked";
}
export function risk(n: Node) {
  if (n.attribution.sessionId) return "none";
  const queue = [n];
  for (const item of queue) {
    if (category(item) === "shared") return "shared";
    queue.push(...item.children);
  }
  return "unlinked";
}
export function status(n: Node, en = false) {
  switch (category(n)) {
    case "protected": return en ? "Protected" : "受保护";
    case "shared": return en ? "Shared" : "共享服务";
    case "unlinked": return en ? "Unlinked" : "未关联";
    case "running": return en ? "Running" : "运行中";
    case "leftover": return closed(n) ? (en ? "Closed session" : "已关闭残留") : (en ? "Orphaned job" : "任务残留");
  }
}
export function caution(n: Node, en = false) {
  switch (risk(n)) {
    case "shared": return en ? "⚠ Shared MCP or language service. Stopping it can disrupt other tools or sessions." :
      "⚠ 此进程属于MCP或语言服务等共享基础设施，关闭可能影响正在使用的工具或其他对话。";
    case "unlinked": return en ? "⚠ Unlinked process. Check the PID and name before manually stopping it." :
      "⚠ 此进程未关联具体对话，请核对PID和进程名确认不再需要后再手动终止。";
    case "none": return closed(n) ? reason(n.attribution.sessionClosedReason, en) : leftover(n) ?
      (en ? "Still running after tool or shell ended" : "工具或Shell结束后仍在运行") :
      (en ? "The session may still be active." : "对话可能仍在进行中。");
  }
}
export function reason(value: string | null, en = false) {
  if (en) return value === "tab-closed" ? "Tab closed" : value === "session.archived" ? "Archived" :
    value === "session.deleted" ? "Deleted" : clean(value ?? "");
  if (value?.startsWith("interrupted:")) return "已中断·" + clean(value.slice(12));
  switch (value) {
    case "tab-closed":
      return "Tab已关闭";
    case "session.archived":
      return "已归档";
    case "session.deleted":
      return "已删除";
    default:
      return clean(value ?? "");
  }
}
export function elapsed(ms: number) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return sec < 60
    ? sec + "s"
    : sec < 3600
      ? Math.floor(sec / 60) + "m" + (sec % 60) + "s"
      : Math.floor(sec / 3600) + "h" + Math.floor((sec % 3600) / 60) + "m";
}
const mb = (n: number | null) => (n === null ? "—" : Math.round(n / 1048576) + "MiB");
export function resources(root: Node, en = false, subtree = true) {
  const nodes = [root];
  if (subtree) for (const n of nodes) nodes.push(...n.children);
  const samples = nodes.map((n) => n.sample),
    m = aggregateMetrics(samples);
  const ports = samples.flatMap((p) => p.ports?.map((x) => x.port) ?? []);
  const cpu = samples.every(p => p.cpuAvailable === false) ? "—" : m.cpuPercent.toFixed(1) + "%";
  const rss = samples.every(p => p.rssAvailable === false) ? "—" : mb(m.rssBytes);
  return `PID ${root.sample.pid}${nodes.length > 1 ? " +" + (nodes.length - 1) : ""} ${truncate(root.sample.name)} · CPU ${cpu} · RAM ${rss} · VRAM ${mb(m.gpuMemoryBytes)} · ${en ? "Ports " : "端口"}${ports.join(",") || "—"}`;
}
export const title = (n: Node) => clean(n.attribution.sessionTitle ?? "").trim() || clean(n.attribution.sessionId || "未命名");
export function row(n: Node, now: number, en = false, sort: SortMode = "tree") {
  const a = n.attribution;
  // status() distinguishes shared services from unlinked processes even without a session.
  const owner = a.sessionId ? truncate(title(n), 30) : clean(n.sample.name);
  return `${leftover(n) ? "⚠" : "●"} ${status(n, en)} · ${owner} ${reason(a.sessionClosedReason, en)} ${a.sessionClosedAt === null ? "" : elapsed(now - a.sessionClosedAt)}\n${resources(n, en, sort === "tree")}`;
}
export function detail(root: Node, en = false) {
  const lines: string[] = [];
  const stack = [{ node: root, depth: 0 }];
  while (stack.length) {
    const { node, depth } = stack.pop()!;
    const indent = "  ".repeat(Math.min(6, depth));
    const p = node.sample;
    lines.push(
      `${indent}${p.pid} ${clean(p.name)} · PPID ${p.parentPid ?? "—"} · I/O ↓${mb(p.io?.readBytesPerSec ?? null)}/s ↑${mb(p.io?.writeBytesPerSec ?? null)}/s · VRAM ${mb(aggregateMetrics([p]).gpuMemoryBytes)} · ${en ? "Ports " : "端口"}${p.ports?.map((x) => x.protocol + ":" + x.port).join(",") || "—"}`,
    );
    for (let i = node.children.length - 1; i >= 0; i--) stack.push({ node: node.children[i]!, depth: depth + 1 });
  }
  return lines.join("\n");
}
export function compareUsage(a: Node, b: Node, sort: Exclude<SortMode, "tree">) {
  const cpu = (n: Node) => n.sample.cpuAvailable === false ? -1 : n.sample.cpuPercent;
  const rss = (n: Node) => n.sample.rssAvailable === false ? -1 : n.sample.rssBytes;
  const c = cpu(b) - cpu(a), r = rss(b) - rss(a);
  return (sort === "cpu" ? c || r : r || c) || a.sample.pid - b.sample.pid;
}
export function ordered(view: View, roots: Node[]) {
  const list = view.all ? roots : roots.filter(leftover);
  const { sort } = view;
  return sort === "tree" ? list : [...list].sort((a, b) => compareUsage(a, b, sort));
}
export type View = {
  sort: SortMode;
  all: boolean;
  index: number;
  selected?: string;
  message: string;
  pending?: { request: Extract<KillTreeRequest, { dryRun: false }>; pids: number[]; identities: ProcessIdentity[]; session: string };
};
export const initial = (): View => ({ all: false, sort: "tree", index: 0, message: "" });
export function select(view: View, list: Node[], index?: number): View {
  const previous = list.findIndex((n) => identity(n) === view.selected);
  const i = Math.max(0, Math.min(list.length - 1, index ?? (previous < 0 ? view.index : previous)));
  const next = { ...view, index: i, selected: list[i] ? identity(list[i]!) : "" };
  if (next.pending && (next.selected !== view.selected || !list[i] ||
      !matchesPlan(list[i]!, { candidates: next.pending.pids, identities: next.pending.identities }))) {
    delete next.pending;
    next.message = "目标已变化，已取消";
  }
  return next;
}
export function key(
  view: View,
  roots: Node[],
  input: string,
): { view: View; request?: KillTreeRequest; action?: "close" | "refresh" } {
  const list = ordered(view, roots);
  const v = select(view, list);
  if (view.pending && !v.pending) return { view: v };
  if (v.pending) {
    const request = v.pending.request;
    if (["n", "escape", "q", "y", "enter"].includes(input)) {
      delete v.pending;
      v.message = "";
      if (input === "y" || input === "enter") return { view: v, request };
    }
    return { view: v };
  }
  if (input === "escape" || input === "q") return { view: v, action: "close" };
  if (input === "r") return { view: v, action: "refresh" };
  if (input === "s") {
    const next: View = { ...initial(), all: v.all, sort: v.sort === "tree" ? "cpu" : v.sort === "cpu" ? "rss" : "tree" };
    return { view: select(next, ordered(next, roots), 0) };
  }
  if (["1", "2", "tab"].includes(input)) {
    const all = input === "tab" ? !v.all : input === "2";
    const next = { ...initial(), all, sort: v.sort };
    return { view: select(next, ordered(next, roots), 0) };
  }
  const n = list[v.index];
  if (n && category(n) !== "protected" && ["x", "enter", "f"].includes(input))
    return {
      view: { ...v, message: "" },
      request: {
        pid: n.sample.pid,
        startedAt: n.sample.startedAt,
        sessionId: n.attribution.sessionId,
        ...(!n.attribution.sessionId && { allowUnlinked: true, allowShared: risk(n) === "shared" }),
        dryRun: true,
        force: input === "f",
      },
    };
  const delta = ["up", "k"].includes(input) ? -1 : ["down", "j"].includes(input) ? 1 : 0;
  return { view: select(v, list, v.index + delta) };
}
export function result(view: View, request: KillTreeRequest, r: KillTreeResult, session: string, en = false, displayed?: Node): View {
  const v = { ...view };
  delete v.pending;
  const blocked = r.blocked.map((x) => `PID ${x.pid}: ${reasons[x.code][en ? 1 : 0]}`).join(", ");
  if (request.dryRun !== r.dryRun) return { ...v, message: en ? "Unexpected response" : "操作响应不匹配" };
  if (!request.dryRun)
    v.message =
      [r.killed.length ? (en ? "Stopped PID " : "已终止PID ") + r.killed.join(", ") : "", blocked].filter(Boolean).join(" · ") ||
      (en ? "No processes stopped" : "未终止任何进程");
  else if (blocked || !r.confirmationToken || !r.candidates.length) v.message = blocked || (en ? "No eligible targets" : "无可终止目标");
  else if (!displayed || r.killed.length || !r.identities || !matchesPlan(displayed, r) ||
           displayed.sample.pid !== request.pid || displayed.sample.startedAt !== request.startedAt ||
           displayed.attribution.sessionId !== request.sessionId || identity(displayed) !== view.selected)
    v.message = en ? "Tree changed; preview again" : "进程树已变化，请重新预览";
  else
    v.pending = {
      request: { ...request, dryRun: false, confirmationToken: r.confirmationToken },
      session: request.sessionId ? session : request.allowShared ?
        (en ? "Shared service (high-risk manual stop)" : "共享服务（高风险手动终止）") :
        (en ? "Unlinked (high-risk manual stop)" : "未关联对话（高风险手动终止）"),
      pids: [...r.candidates],
      identities: r.identities.map(p => ({ ...p })),
    };
  return v;
}
