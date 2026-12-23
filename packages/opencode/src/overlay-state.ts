import type {
  AttributedProcessNode as Node,
  KillTreeRequest,
  KillTreeResult,
  ProcScopeSnapshot,
} from "@procscope/protocol";
import { aggregateMetrics, matchesPlan, type ProcessIdentity } from "@procscope/protocol";
import { reasons } from "./presentation.js";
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
export function resources(root: Node, en = false) {
  const nodes = [root];
  for (const n of nodes) nodes.push(...n.children);
  const samples = nodes.map((n) => n.sample),
    m = aggregateMetrics(samples);
  const ports = samples.flatMap((p) => p.ports?.map((x) => x.port) ?? []);
  const cpu = samples.every(p => p.cpuAvailable === false) ? "—" : m.cpuPercent.toFixed(1) + "%";
  const rss = samples.every(p => p.rssAvailable === false) ? "—" : mb(m.rssBytes);
  return `PID ${root.sample.pid}${nodes.length > 1 ? " +" + (nodes.length - 1) : ""} ${truncate(root.sample.name)} · CPU ${cpu} · RAM ${rss} · VRAM ${mb(m.gpuMemoryBytes)} · ${en ? "Ports " : "端口"}${ports.join(",") || "—"}`;
}
export const title = (n: Node) => clean(n.attribution.sessionTitle || n.attribution.sessionId || "未命名");
export function row(n: Node, now: number, en = false) {
  const a = n.attribution;
  const status = closed(n) ? (en ? "⚠ Leftover" : "⚠ 已关闭残留") : en ? "● Running" : "● 运行中";
  return `${status} · ${a.sessionId ? truncate(title(n), 30) : en ? "Unlinked" : "未关联"} ${reason(a.sessionClosedReason, en)} ${a.sessionClosedAt === null ? "" : elapsed(now - a.sessionClosedAt)}\n${resources(n, en)}`;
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
export type View = {
  all: boolean;
  index: number;
  selected?: string;
  message: string;
  pending?: { request: Extract<KillTreeRequest, { dryRun: false }>; pids: number[]; identities: ProcessIdentity[]; session: string };
};
export const initial = (): View => ({ all: false, index: 0, message: "" });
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
  const list = view.all ? roots : roots.filter(closed);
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
  if (["1", "2", "tab"].includes(input)) {
    const all = input === "tab" ? !v.all : input === "2";
    return { view: select({ ...initial(), all }, all ? roots : roots.filter(closed), 0) };
  }
  const n = list[v.index];
  if (n?.attribution.sessionId && ["x", "enter", "f"].includes(input))
    return {
      view: { ...v, message: "" },
      request: {
        pid: n.sample.pid,
        startedAt: n.sample.startedAt,
        sessionId: n.attribution.sessionId!,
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
      session,
      pids: [...r.candidates],
      identities: r.identities.map(p => ({ ...p })),
    };
  return v;
}
