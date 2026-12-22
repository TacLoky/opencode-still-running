import type {
  AttributedProcessNode as Node,
  KillTreeRequest,
  KillTreeResult,
  ProcScopeSnapshot,
} from "@procscope/protocol";
import { aggregateMetrics } from "@procscope/protocol";
export const clean = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
export const truncate = (s: string, n = 24) =>
  clean(s).length > n ? clean(s).slice(0, n - 1) + "…" : clean(s);
export const identity = (n: Node) =>
  JSON.stringify([n.attribution.sessionId, n.sample.pid, n.sample.startedAt]);
// The terminal groups *attributed* trees for its session-specific controls.
// Desktop uses the intact OS forest, including anonymous branches.
export function sessionTrees(snapshot?: ProcScopeSnapshot) {
  const roots: Node[] = [];
  const visit = (n: Node, parent?: Node) => {
    const id = n.attribution.sessionId;
    const copy: Node = { ...n, children: [] };
    if (id) (parent?.attribution.sessionId === id ? parent.children : roots).push(copy);
    for (const child of n.children) visit(child, id ? copy : undefined);
  };
  for (const root of snapshot?.roots ?? []) visit(root);
  return roots;
}
export function trees(snapshot: ProcScopeSnapshot) {
  const roots: Node[] = [];
  const seen = new Set<string>();
  const add = (n: Node, dest: Node[]) => {
    const key = `${n.sample.pid}:${n.sample.startedAt}`;
    if (seen.has(key)) return;
    seen.add(key);
    const children: Node[] = [];
    dest.push({ ...n, children });
    for (const child of n.children) add(child, children);
  };
  for (const n of snapshot.roots) add(n, roots);
  return roots;
}
export const closed = (n: Node) => n.attribution.sessionClosedAt !== null;
export function reason(value: string | null) {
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
const mb = (n: number | null) => (n === null ? "—" : Math.round(n / 1048576) + "MB");
export function resources(root: Node) {
  const nodes = [root];
  for (const n of nodes) nodes.push(...n.children);
  const samples = nodes.map((n) => n.sample),
    m = aggregateMetrics(samples);
  const ports = samples.flatMap((p) => p.ports?.map((x) => x.port) ?? []);
  return `PID ${root.sample.pid}${nodes.length > 1 ? " +" + (nodes.length - 1) : ""} ${clean(root.sample.name)} · CPU ${m.cpuPercent.toFixed(1)}% · RAM ${mb(m.rssBytes)} · VRAM ${mb(m.gpuMemoryBytes)} · 端口${ports.join(",") || "—"}`;
}
export const title = (n: Node) => clean(n.attribution.sessionTitle || n.attribution.sessionId || "未命名");
export function row(n: Node, now: number) {
  const a = n.attribution;
  const status =
    n.orphan === "confirmed" ? "⚠ 确认孤儿" : n.orphan === "suspected" ? "◐ 疑似残存" : "● 运行中";
  return `${status} · ${truncate(title(n), 30)} ${reason(a.sessionClosedReason)} ${a.sessionClosedAt === null ? "" : elapsed(now - a.sessionClosedAt)}\n${resources(n)}`;
}
export function detail(root: Node) {
  const lines: string[] = [];
  function visit(node: Node, indent: string) {
    const p = node.sample;
    lines.push(
      `${indent}${p.pid} ${clean(p.name)} · I/O ↓${mb(p.io?.readBytesPerSec ?? null)}/s ↑${mb(p.io?.writeBytesPerSec ?? null)}/s · VRAM ${mb(aggregateMetrics([p]).gpuMemoryBytes)} · 端口${p.ports?.map((x) => x.protocol + ":" + x.port).join(",") || "—"}`,
      indent + "  " + clean(p.commandLine || node.attribution.command || "—"),
      indent + "  CWD " + clean(p.cwd || "—"),
    );
    for (const child of node.children) visit(child, indent + "  ");
  }
  visit(root, "");
  return lines.join("\n");
}
export type View = {
  all: boolean;
  index: number;
  selected?: string;
  message: string;
  pending?: { request: Extract<KillTreeRequest, { dryRun: false }>; pids: number[]; session: string };
};
export const initial = (): View => ({ all: false, index: 0, message: "" });
export function select(view: View, list: Node[], index?: number): View {
  const previous = list.findIndex((n) => identity(n) === view.selected);
  const i = Math.max(0, Math.min(list.length - 1, index ?? (previous < 0 ? view.index : previous)));
  const next = { ...view, index: i, selected: list[i] ? identity(list[i]!) : "" };
  if (next.selected !== view.selected && next.pending) {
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
  if (n && ["x", "enter", "f"].includes(input))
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
export function result(view: View, request: KillTreeRequest, r: KillTreeResult, session: string): View {
  const v = { ...view };
  delete v.pending;
  const blocked = r.blocked.map((x) => `PID ${x.pid}: ${x.code}`).join(", ");
  if (!request.dryRun)
    v.message =
      [r.killed.length ? "已终止PID " + r.killed.join(", ") : "", blocked].filter(Boolean).join(" · ") ||
      "未终止任何进程";
  else if (blocked || !r.confirmationToken || !r.candidates.length) v.message = blocked || "无可终止目标";
  else
    v.pending = {
      request: { ...request, dryRun: false, confirmationToken: r.confirmationToken },
      session,
      pids: r.candidates,
    };
  return v;
}
