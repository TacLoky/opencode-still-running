import {
  RPC_ID,
  type AttributedProcessNode as Node,
  type RpcMethod,
  type RpcRequest,
} from "@procscope/protocol";
import { identity, initial, result, title, trees, type View as Review } from "../src/overlay-state.js";
import {
  confirm,
  entries,
  preview,
  removed,
  response,
  restriction,
  reviewed,
  safe,
  shape,
  summary,
  tabState,
  type Filter,
} from "../src/gui-state.js";
import { button, details, field, header, processRow, warning } from "./layout.js";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
// Bound the native node count, not the number of rows visible in the viewport.
const pageSize = 32;

module.exports = plugin.defineWindow((ctx) => {
  const server = ctx.GetService("Server");
  const servers = ctx.GetService("Servers");
  const sessions = ctx.GetService("Sessions");
  const tabs = ctx.GetService("Tabs");
  const dialogs = ctx.GetService("Dialog");
  const layout = ctx.GetService("Layout");
  const app = ctx.GetService("App");
  const id = "processes";
  let visible = true,
    polling = false,
    again = false,
    opened = false;
  let error = "",
    message = "",
    busy = false,
    generation = 0,
    network = 0;
  let roots: Node[] | undefined;
  let selected = "",
    inspecting = false,
    filter: Filter = "all",
    page = 0;
  let review: Review | undefined,
    reviewedShape = "";
  const folded = new Set<string>();
  let previous: TabInfo[] = [],
    candidate = "",
    synced = "",
    tabChanged = false;
  function local() {
    const host = servers.Current();
    return host === "local" || (!host && servers.List().some((s) => s.key === "local"));
  }
  function rpc<M extends RpcMethod>(method: M, input: RpcRequest<M>) {
    return response(
      method,
      server.RpcAsync<unknown>(RPC_ID, method, input, { server: "local", timeout: 10 }),
    );
  }
  // This is optional metadata, independent from the sampling path. Never infer
  // a close from a window's initial state, a focus switch or a transient gap.
  let syncing = false;
  async function sync(epoch: number) {
    if (syncing) return;
    syncing = true;
    try {
      const live = tabs.List().filter((t) => t.server === "local");
      const open = sessions
        .Open()
        .filter((s) => s.serverId === "local")
        .map((s) => s.id);
      const next = tabState(live, "local");
      // Old servers reject this field instead of treating a partial inventory
      // from a newly opened window as proof that other sessions have closed.
      next.closedSessionIds = [];
      const lost = removed(previous, live, open);
      if (candidate && candidate === lost && !tabChanged) {
        next.closedSessionIds = [candidate];
      } else if (lost && tabChanged) {
        candidate = lost;
        tabChanged = false;
        return;
      }
      candidate = "";
      tabChanged = false;
      const stamp = JSON.stringify(next);
      if (stamp !== synced) await rpc("syncTabs", next);
      if (epoch === network) {
        synced = stamp;
        previous = live;
      }
    } catch {
      previous = [];
      candidate = "";
      synced = "";
    } finally {
      syncing = false;
    }
  }
  function reset() {
    generation++;
    busy = false;
    review = undefined;
    inspecting = false;
    selected = message = "";
  }
  function refresh() {
    footer.Refresh();
    if (opened) dialog.Refresh();
  }
  async function poll() {
    if (!visible) return;
    if (polling) {
      again = true;
      return;
    }
    polling = true;
    const epoch = network;
    try {
      if (!local()) throw new Error("未连接本机OpenCode服务");
      void sync(epoch);
      const snapshot = await rpc("snapshot", { harness: "opencode" });
      if (epoch !== network || !local()) return;
      roots = trees(snapshot);
      error = "";
      const target = current();
      if (selected && (!target || (review && (restriction(target) || shape(target) !== reviewedShape)))) {
        reset();
        message = "目标已变化，已取消";
      }
    } catch (e) {
      if (epoch !== network) return;
      roots = undefined;
      reset();
      error = e instanceof Error ? e.message : "读取失败";
    } finally {
      polling = false;
      refresh();
      if (again) {
        again = false;
        void poll();
      }
    }
  }
  function list() {
    return entries(roots ?? [], filter, folded);
  }
  function current() {
    return list().find((r) => identity(r.node) === selected)?.node;
  }
  async function terminate(target: string, force: boolean, pending?: Review) {
    const node = current();
    if (
      !opened ||
      !inspecting ||
      busy ||
      !local() ||
      !node ||
      target !== identity(node) ||
      pending !== review ||
      restriction(node)
    )
      return;
    const before = shape(node);
    if (pending && before !== reviewedShape) return;
    const req = pending ? confirm(pending, node) : preview(node, force);
    if (!req) return;
    const epoch = ++generation;
    busy = true;
    review = undefined;
    message = "";
    dialog.Refresh();
    try {
      const reply = await rpc("killTree", req);
      if (generation !== epoch || !local()) return;
      if (reply.dryRun !== req.dryRun) throw new Error("操作响应不匹配，请刷新核对");
      const next = req.dryRun ? reviewed(node, force, reply) : result(initial(), req, reply, title(node));
      if (next.pending) {
        const now = current();
        const affected = entries([node]);
        if (
          !now ||
          shape(now) !== before ||
          restriction(now) ||
          reply.candidates.length !== affected.length ||
          !affected.every((r) => reply.candidates.includes(r.node.sample.pid))
        ) {
          message = "进程树已变化，请重新预览";
          return;
        }
        review = next;
        reviewedShape = before;
      }
      message = next.message;
      if (reply.blocked.length) {
        const reasons = {
          "not-found": "目标已退出",
          "pid-reused": "PID已复用",
          protected: "受保护的进程",
          "wrong-session": "属于其他对话",
          "weak-attribution": "无法可靠验证归属",
          "confirmation-required": "预览已失效，请重新确认",
          "permission-denied": "权限不足或进程未退出",
        };
        message = reply.blocked.map((b) => `PID${b.pid}：${reasons[b.code]}`).join("；");
        if (reply.killed.length) message += `；已终止PID${reply.killed.join("、")}`;
      }
    } catch (e) {
      if (epoch === generation) message = e instanceof Error ? e.message : "操作失败，请刷新";
    } finally {
      if (epoch === generation) {
        busy = false;
        dialog.Refresh();
      }
      void poll();
    }
  }
  function change(next: Filter) {
    reset();
    page = 0;
    filter = next;
    folded.clear();
    if (opened) dialog.Refresh();
  }
  function open(next: Filter) {
    if (busy) return;
    change(next);
    opened = true;
    dialogs.Open(id);
    void poll();
  }
  const footer = ctx.AddSlot({
    id: "monitor",
    at: "sidebar.footer",
    render(view) {
      const stats = roots && summary(roots);
      const manage = () => open("all");
      return ui.col(
        { w: "full", gap: 6, pad: 7, radius: 7, fill: "surface-1", border: "border-weak", borderWidth: 1 },
        [
          ui.row({ w: "full", align: "center", gap: 5 }, [
            ui.frame({ grow: 1, shrink: true, minW: 0, cursor: "pointer", onPress: view.Handler(manage) }, [
              ui.text("OpenCode后台", {
                key: "procscope-footer-title",
                color: "text-strong",
                size: 14,
                weight: "semibold",
                truncate: true,
              }),
            ]),
            stats &&
              ui.frame(
                {
                  key: "procscope-job-count",
                  role: "status",
                  label: `${stats.total}个后台进程`,
                  fill: "surface-2",
                  px: 6,
                  py: 2,
                  radius: 5,
                  shrink: false,
                },
                [
                  ui.text(String(stats.total), {
                    key: "procscope-count",
                    color: "text-strong",
                    weight: "semibold",
                    tabular: true,
                    size: 14,
                  }),
                ],
              ),
            button(view, "管理", manage, "outline", "procscope-manage"),
          ]),
          stats
            ? ui.row({ w: "full", gap: 8, cursor: "pointer", onPress: view.Handler(manage) }, [
                field("CPU", stats.cpu, "procscope-cpu", true),
                field("内存", stats.rss, "procscope-memory", true),
              ])
            : ui.text(error || "正在读取…", {
                size: 12,
                color: error ? "status-warning" : "text-weak",
                wrap: true,
              }),
          !!stats?.warning && warning(stats.warning),
        ],
      );
    },
  });
  const dialog = ctx.AddDialog({
    id,
    title: "Still Running? · 后台进程管理",
    // v2.6.6 dialog.rs: min(880, windowW-32) × min(680, windowH-96).
    // overlays.rs gives fixed sizes no outer scroller. Own the overflow here.
    size: "x-large",
    onDismiss() {
      opened = false;
      reset();
    },
    render(view) {
      const items = list();
      const node = current();
      const target = selected;
      const pending = review;
      // At the host's 768pt breakpoint an x-large card is at least 736pt
      // wide. Below that, stack metrics instead of squeezing the process name.
      const narrow = layout.Narrow();
      const mode = pending?.pending ? "preview" : inspecting ? "details" : `list-${filter}-${page}`;
      const frame = (children: (UiNode | false | undefined)[]) =>
        ui.frame(
          {
            key: `procscope-${mode}`,
            focusReturn: "procscope-manage",
            w: "full",
            h: "full",
            minH: 0,
            scrollY: true,
            clip: true,
          },
          [
            ui.col({ gap: 8, w: "full", shrink: false, pad: narrow ? 12 : 16 }, [
              ui.text("Still Running? · 后台进程管理", {
                key: "procscope-manager-title",
                role: "heading",
                size: 20,
                weight: "semibold",
                color: "text-strong",
              }),
              ...children,
            ]),
          ],
        );
      if (!roots)
        return frame([
          ui.text(error || "正在读取本机后台进程…", {
            color: error ? "status-warning" : "text-weak",
            wrap: true,
          }),
          !!error && button(view, "重试", poll),
        ]);
      const stats = summary(roots);
      if (pending?.pending && node) {
        const { request, session, pids } = pending.pending;
        return frame([
          ui.text(`确认${request.force ? "强制结束" : "正常终止"}${safe(node.sample.name)}及子进程？`, {
            weight: "semibold",
            size: 18,
            wrap: true,
          }),
          ui.row({ gap: 12, wrap: true }, [
            field("目标PID", String(request.pid), "target"),
            field("涉及进程", String(pids.length), "affected"),
          ]),
          ui.text(`对话：${safe(session)}`, { wrap: true, size: 15, color: "text-base" }),
          ui.text(
            request.force ? "立即强制结束，未保存的数据可能丢失。" : "宽限期后仍未退出的进程会被强制结束。",
            { color: "status-warning", size: 15, wrap: true },
          ),
          ui.row({ gap: 8, wrap: true }, [
            button(view, "取消", () => {
              review = undefined;
              dialog.Refresh();
            }),
            button(view, "确认执行", () => terminate(target, !!request.force, pending), "danger"),
          ]),
          ui.text("执行顺序（PID）", { size: 15, weight: "semibold", color: "text-base" }),
          ui.text(pids.join(" → "), { w: "full", size: 16, tabular: true, wrap: true, selectable: true }),
        ]);
      }
      if (busy) return frame([ui.text("正在处理，请稍候…")]);
      const limit = narrow ? 16 : pageSize;
      const pages = Math.max(1, Math.ceil(items.length / limit));
      page = Math.min(page, pages - 1);
      if (inspecting && node) {
        const block = restriction(node);
        return frame([
          ui.row({ gap: 8, wrap: true }, [
            button(view, "返回列表", () => {
              inspecting = false;
              const index = items.findIndex((r) => identity(r.node) === selected);
              if (index >= 0) page = Math.floor(index / limit);
              dialog.Refresh();
            }),
            button(view, "刷新", poll),
          ]),
          !!message && ui.text(message, { wrap: true, size: 15 }),
          details(
            node,
            narrow,
            block
              ? warning(`仅查看：${block}`)
              : ui.row({ gap: 8, wrap: true }, [
                  button(view, "正常终止…", () => terminate(target, false)),
                  button(view, "强制结束…", () => terminate(target, true), "danger"),
                ]),
          ),
        ]);
      }
      function go(next: number) {
        reset();
        page = next;
        dialog.Refresh();
      }
      const tab = (label: string, value: Filter) =>
        button(view, label, () => change(value), filter === value ? "primary" : "outline");
      return frame([
        ui.row({ w: "full", fill: "surface-1", radius: 7, px: 12, py: 7, gap: 10, wrap: narrow }, [
          field("进程", String(stats.total), "summary-total"),
          !narrow && field("进程树", String(stats.trees), "summary-trees"),
          field("CPU", stats.cpu, "summary-cpu"),
          field("内存", stats.rss, "summary-memory"),
        ]),
        !!stats.warning && warning(stats.warning),
        ui.row({ gap: 8, wrap: true, align: "center" }, [
          tab(`全部后台(${stats.total})`, "all"),
          tab(`已关闭残留(${stats.count})`, "closed"),
          tab(`未关联(${stats.unknown})`, "unknown"),
          button(view, "刷新", poll),
          !!items.length && ui.text("点击进程查看详情", { size: 14, color: "text-base" }),
        ]),
        !!message && ui.text(message, { wrap: true }),
        !items.length &&
          ui.text(filter === "all" ? "未发现后台进程" : "此分类暂无进程", { color: "text-weak", py: 8 }),
        !!items.length &&
          ui.col({ w: "full", gap: 2, shrink: false }, [
            header(narrow),
            ...items.slice(page * limit, (page + 1) * limit).map((entry) => {
              const n = entry.node,
                key = identity(n);
              const choose = () => {
                if (busy || review) return;
                selected = key;
                inspecting = true;
                message = "";
                dialog.Refresh();
              };
              const toggle = () => {
                if (folded.has(key)) folded.delete(key);
                else folded.add(key);
                reset();
                dialog.Refresh();
              };
              return processRow(
                view,
                entry,
                selected === key,
                narrow,
                choose,
                filter === "all" && n.children.length ? toggle : undefined,
                folded.has(key),
              );
            }),
          ]),
        pages > 1 &&
          ui.row({ gap: 8, wrap: true, align: "center" }, [
            page > 0 && button(view, "上一页", () => go(page - 1)),
            ui.text(`${page + 1}/${pages}页`, { size: 15, tabular: true }),
            page + 1 < pages && button(view, "下一页", () => go(page + 1)),
          ]),
      ]);
    },
  });
  ctx.AddCommand({
    id: "orphans",
    title: "Still Running? · 已关闭残留",
    slash: { name: "orphans" },
    run: () => open("closed"),
  });
  ctx.AddCommand({
    id: "procscope",
    title: "Still Running? · 全部后台",
    slash: { name: "procscope" },
    run: () => open("all"),
  });
  function invalidate() {
    network++;
    reset();
    previous = [];
    candidate = synced = "";
    roots = undefined;
    error = "";
    refresh();
    void poll();
  }
  let lastHost = servers.Current();
  servers.Changed.Connect(() => {
    if (lastHost === servers.Current()) return;
    lastHost = servers.Current();
    invalidate();
  });
  server.Connected.Connect(invalidate);
  tabs.Changed.Connect(() => {
    tabChanged = true;
    void poll();
  });
  app.VisibilityChanged.Connect((shown) => {
    visible = shown;
    if (shown) void poll();
  });
  setInterval(poll, 5000);
  void poll();
});
