import {
  RPC_ID,
  type AttributedProcessNode as Node,
  type RpcMethod,
  type RpcRequest,
  type ChartResponse,
} from "@procscope/protocol";
import { english, plots } from "../src/presentation.js";
import { caution, identity, initial, result, title, trees, type View as Review } from "../src/overlay-state.js";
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
  type SortMode,
} from "../src/gui-state.js";
import { button, details, field, header, processRow, warning } from "./layout.js";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
// Bound the native node count, not the number of rows visible in the viewport.

module.exports = plugin.defineWindow((ctx) => {
  const server = ctx.GetService("Server");
  const servers = ctx.GetService("Servers");
  const sessions = ctx.GetService("Sessions");
  const tabs = ctx.GetService("Tabs");
  const dialogs = ctx.GetService("Dialog");
  const layout = ctx.GetService("Layout");
  const app = ctx.GetService("App");
  const i18n = ctx.GetService("I18n");
  const locale = i18n?.Locale();
  let en = english(locale?.tag || locale?.id);
  const t = (zh: string, eng: string) => en ? eng : zh;
  const observer = `desktop:${Date.now()}:${Math.random()}`;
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
    sort: SortMode = "tree",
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
      server.RpcAsync<unknown>(RPC_ID, method, input, { server: "local", timeout: 10 }), en,
    );
  }
  // This is optional metadata, independent from the sampling path. Never infer
  // a close from a window's initial state, a focus switch or a transient gap.
  let sequence = 0, changes = 0, inFlight = "";
  async function sync(epoch: number) {
    const event = changes;
    let ticket = 0;
    try {
      const live = tabs.List().filter((t) => t.server === "local").map(t => ({ ...t }));
      const open = sessions
        .Open()
        .filter((s) => s.serverId === "local")
        .map((s) => s.id);
      const routed = sessions.Routed();
      const active = routed?.serverId === "local" ? routed.id : undefined;
      const next = tabState(live, "local", active);
      // Tabs.Changed can arrive before the routing and session inventories.
      // Keep the last acknowledged baseline through arbitrarily many partial
      // reads. Retry at normal poll cadence, never on a tight timer.
      const lag = !live.length || live.some(t => !t.sessionId && t.kind !== "draft") ||
        open.some(id => !next.openSessionIds.includes(id)) ||
        next.openSessionIds.some(id => !open.includes(id)) ||
        (active && !next.openSessionIds.includes(active));
      if (lag) {
        candidate = "";
        return;
      }
      next.observer = observer;
      next.draftVisible = live.some(t => t.kind === "draft");
      const lost = tabChanged ? removed(previous, live, open) : undefined;
      const proof = JSON.stringify([lost, live.map(t => [t.id, t.sessionId])]);
      if (lost && candidate !== proof) {
        candidate = proof;
        return;
      }
      next.closedSessionIds = lost ?? [];
      const stamp = JSON.stringify(next);
      // Do not keep superseding a slow request with identical polls. Only
      // the most recently dispatched state is eligible for this shortcut.
      if (stamp === inFlight) return;
      if (stamp !== synced) {
        // Invalidate dedup before dispatch: A → B in flight → A must send
        // a newer A even if B times out or its acknowledgement arrives last.
        synced = "";
        inFlight = stamp;
        next.sequence = ticket = ++sequence;
        await rpc("syncTabs", next);
        if (ticket !== sequence || epoch !== network) return;
        synced = stamp;
      }
      previous = live;
      if (event === changes) {
        candidate = "";
        tabChanged = false;
      }
    } catch {
      if (epoch !== network || (ticket && ticket !== sequence)) return;
      candidate = "";
      synced = "";
    } finally {
      if (ticket && ticket === sequence && epoch === network) inFlight = "";
    }
  }
  let chart = false, minutes: 1 | 5 | 15 = 5, serial = 0;
  let data: ChartResponse | null | undefined;
  async function history() {
    if (!opened || !chart || !roots || review || busy) return;
    const ticket = ++serial;
    const sample = inspecting ? current()?.sample : undefined;
    if (inspecting && !sample) return;
    try {
      const reply = await rpc("history", {
        minutes, ...(sample && { tree: { pid: sample.pid, startedAt: sample.startedAt } }),
      });
      if (ticket === serial) data = reply;
    } catch {
      if (ticket === serial) data = null;
    }
    if (ticket === serial && opened) dialog.Refresh();
  }
  function clearChart() {
    serial++;
    data = undefined;
    chart = false;
  }
  function reset() {
    clearChart();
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
      if (!local()) throw new Error(t("未连接本机OpenCode服务", "Not connected to local OpenCode"));
      void sync(epoch);
      const snapshot = await rpc("snapshot", { harness: "opencode" });
      if (epoch !== network || !local()) return;
      roots = trees(snapshot);
      error = "";
      const target = current();
      if (selected && (!target || (review && (restriction(target) || shape(target) !== reviewedShape)))) {
        reset();
        message = t("目标已变化，已取消", "Target changed; cancelled");
      }
      void history();
    } catch (e) {
      if (epoch !== network) return;
      roots = undefined;
      reset();
      error = e instanceof Error ? e.message : t("读取失败", "Read failed");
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
    return entries(roots ?? [], filter, folded, sort);
  }
  function current() {
    return list().find((r) => identity(r.node) === selected)?.node;
  }
  async function terminate(target: string, displayed: Node, force: boolean, pending?: Review) {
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
    if (before !== shape(displayed) || (pending && before !== reviewedShape)) return;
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
      if (reply.dryRun !== req.dryRun) throw new Error(t("操作响应不匹配，请刷新核对", "Unexpected response; refresh"));
      const next = req.dryRun ? reviewed(node, force, reply, en) : result(initial(), req, reply, title(node), en);
      if (next.pending) {
        const now = current();
        if (!now || shape(now) !== before || !confirm(next, now)) {
          message = t("进程树已变化，请重新预览", "Tree changed; preview again");
          return;
        }
        review = next;
        reviewedShape = before;
      }
      message = next.message;
    } catch (e) {
      if (epoch === generation) message = e instanceof Error ? e.message : t("操作失败，请刷新", "Operation failed; refresh");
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
      const stats = roots && summary(roots, en);
      const manage = () => open("all");
      return ui.col(
        { w: "full", gap: 6, pad: 7, radius: 7, fill: "surface-1", border: "border-weak", borderWidth: 1 },
        [
          ui.row({ w: "full", align: "center", gap: 5 }, [
            ui.frame({ grow: 1, shrink: true, minW: 0, cursor: "pointer", onPress: view.Handler(manage) }, [
              ui.text("Still Running?", {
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
                  label: t(`${stats.total}个后台进程`, `${stats.total} background processes`),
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
            button(view, t("管理", "Manage"), manage, "outline", "procscope-manage"),
          ]),
          ui.text(t("后台进程监控", "Background process monitor"), { size: 12, wrap: true, color: "text-base" }),
          stats
            ? ui.row({ w: "full", gap: 8, cursor: "pointer", onPress: view.Handler(manage) }, [
                field("CPU", stats.cpu, "procscope-cpu", true),
                field(t("内存", "RSS"), stats.rss, "procscope-memory", true),
              ])
            : ui.text(error || t("正在读取…", "Loading…"), {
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
    title: "Still Running?",
    // v2.6.6 dialog.rs: keep the table centered at 880 × 680.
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
      const narrow = layout.Narrow();
      const tools = () => ui.row({ gap: 6, wrap: true }, [
        button(view, t("English", "中文"), () => {
          en = !en;
          message = error = "";
          refresh();
          void poll();
        }),
        !!roots && button(view, chart ? t("收起曲线", "Hide charts") :
          inspecting ? t("进程树曲线", "Tree history") : t("全局曲线", "Global history"), () => {
          if (chart) clearChart();
          else { chart = true; void history(); }
          dialog.Refresh();
        }),
      ]);
      const graph = () => ui.col({ w: "full", gap: 4, shrink: false }, [
        ui.row({ gap: 6, wrap: true }, [
          ui.text(inspecting ? t("选中进程及后代", "Selected subtree") : t("全部后台", "All processes"), { size: 15 }),
          ...([1, 5, 15] as const).map(m => button(view, `${m}${t("分钟", " min")}`, () => {
            minutes = m;
            data = undefined;
            void history();
            dialog.Refresh();
          }, minutes === m ? "primary" : "outline")),
        ]),
        ui.text(t(`最近${minutes}分钟 → 现在 · 每格峰值，右侧为最大值 · 仅计已采集值，· 表示缺测`,
          `Last ${minutes} min → now · bucket peaks, max at right · observed values only; · = gap`),
          { size: 13, wrap: true }),
        ...(data ? plots(data, minutes, narrow ? 12 : 30, en) :
          [data === null ? t("历史不可用", "History unavailable") : t("正在读取…", "Loading…")])
          .map(text => ui.text(text, { size: 15, tabular: true, wrap: true })),
      ]);
      const mode = pending?.pending ? "preview" : inspecting ? "details" : `list-${filter}-${sort}-${page}`;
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
            ui.col({ gap: 6, w: "full", shrink: false, pad: narrow ? 10 : 12 }, [
              ui.row({ w: "full", gap: 8, align: "center", justify: "between", wrap: true }, [
                ui.text(t("Still Running? · 后台进程管理", "Still Running? · Background processes"), {
                  key: "procscope-manager-title",
                  role: "heading",
                  size: 20,
                  weight: "semibold",
                  color: "text-strong",
                  wrap: true,
                }),
                !busy && !pending && tools(),
              ]),
              !busy && !pending && chart && graph(),
              ...children,
            ]),
          ],
        );
      if (!roots)
        return frame([
          ui.text(error || t("正在读取本机后台进程…", "Loading local processes…"), {
            color: error ? "status-warning" : "text-weak",
            wrap: true,
          }),
          !!error && button(view, t("重试", "Retry"), poll),
        ]);
      const stats = summary(roots, en);
      if (pending?.pending && node) {
        const { request, session, pids } = pending.pending;
        return frame([
          ui.text(en ? `${request.force ? "Force stop" : "Stop"} ${safe(node.sample.name)} and descendants?` : `确认${request.force ? "强制结束" : "正常终止"}${safe(node.sample.name)}及子进程？`, {
            weight: "semibold",
            size: 18,
            wrap: true,
          }),
          ui.row({ gap: 12, wrap: true }, [
            field(t("目标PID", "Target PID"), String(request.pid), "target"),
            field(t("涉及进程", "Processes"), String(pids.length), "affected"),
          ]),
          ui.text(t("对话：", "Session: ") + safe(session), { wrap: true, size: 15, color: "text-base" }),
          warning(caution(node, en)),
          ui.text(
            request.force ? t("立即强制结束，未保存的数据可能丢失。", "Force stop immediately. Unsaved data may be lost.") : t("宽限期后仍未退出的进程会被强制结束。", "Survivors will be force-stopped after the grace period."),
            { color: "status-warning", size: 15, wrap: true },
          ),
          ui.row({ gap: 8, wrap: true }, [
            button(view, t("取消", "Cancel"), () => {
              review = undefined;
              dialog.Refresh();
            }),
            button(view, t("确认执行", "Confirm stop"), () => terminate(target, node, !!request.force, pending), "danger"),
          ]),
          ui.text(t("执行顺序（PID）", "Stop order (PID)"), { size: 15, weight: "semibold", color: "text-base" }),
          ui.text(pids.join(" → "), { w: "full", size: 16, tabular: true, wrap: true, selectable: true }),
        ]);
      }
      if (busy) return frame([ui.text(t("正在处理，请稍候…", "Working…"))]);
      const limit = narrow ? 20 : 50;
      const pages = Math.max(1, Math.ceil(items.length / limit));
      page = Math.min(page, pages - 1);
      if (inspecting && node) {
        const block = restriction(node, en);
        return frame([
          ui.row({ gap: 8, wrap: true }, [
            button(view, t("返回列表", "Back"), () => {
              clearChart();
              inspecting = false;
              const index = items.findIndex((r) => identity(r.node) === selected);
              if (index >= 0) page = Math.floor(index / limit);
              dialog.Refresh();
            }),
            button(view, t("刷新", "Refresh"), poll),
          ]),
          !!message && ui.text(message, { wrap: true, size: 15 }),
          !block && warning(caution(node, en)),
          details(
            node,
            narrow,
            block
              ? warning(t("仅查看：", "Read only: ") + block)
              : ui.row({ gap: 8, wrap: true }, [
                  button(view, t("正常终止…", "Stop…"), () => terminate(target, node, false)),
                  button(view, t("强制结束…", "Force stop…"), () => terminate(target, node, true), "danger"),
                ]),
            en,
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
      const order = (label: string, value: SortMode) =>
        button(view, label, () => { sort = value; go(0); }, sort === value ? "primary" : "outline");
      return frame([
        ui.row({ w: "full", fill: "surface-1", radius: 7, px: 12, py: 5, gap: 10, wrap: narrow }, [
          field(t("进程", "Processes"), String(stats.total), "summary-total"),
          field(t("进程树", "Trees"), String(stats.trees), "summary-trees"),
          field("CPU", stats.cpu, "summary-cpu"),
          field(t("内存", "RSS"), stats.rss, "summary-memory"),
        ]),
        !!stats.warning && warning(stats.warning),
        ui.row({ w: "full", gap: 6, wrap: true, align: "center", justify: "between" }, [
          ui.row({ gap: 4, wrap: true, align: "center" }, [
            tab(`${t("全部后台", "All")}(${stats.total})`, "all"),
            tab(`${t("残留孤儿", "Leftovers")}(${stats.count})`, "closed"),
            tab(`${t("未关联", "Unlinked")}(${stats.unlinked})`, "unknown"),
            tab(`${t("共享服务", "Shared")}(${stats.shared})`, "shared"),
          ]),
          ui.row({ gap: 4, wrap: true, align: "center" }, [
            ui.text(t("排序：", "Sort:"), { size: 14, color: "text-base", weight: "medium" }),
            order(t("树形", "Tree"), "tree"),
            order(t("最高CPU", "Top CPU"), "cpu"),
            order(t("最高内存", "Top RSS"), "rss"),
            button(view, t("刷新", "Refresh"), poll),
          ]),
        ]),
        !!message && ui.text(message, { wrap: true }),
        !items.length &&
          ui.text(filter === "all" ? t("未发现后台进程", "No background processes") : t("此分类暂无进程", "No matches"), { color: "text-weak", py: 8 }),
        !!items.length &&
          ui.col({ w: "full", gap: 2, shrink: false }, [
            header(narrow, en, sort),
            ...items.slice(page * limit, (page + 1) * limit).map((entry) => {
              const n = entry.node,
                key = identity(n);
              const choose = () => {
                if (busy || review) return;
                clearChart();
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
                sort === "tree" && filter === "all" && n.children.length ? toggle : undefined,
                folded.has(key),
                en,
              );
            }),
          ]),
        pages > 1 &&
          ui.row({ gap: 8, wrap: true, align: "center" }, [
            page > 0 && button(view, t("上一页", "Previous"), () => go(page - 1)),
            ui.text(`${page + 1}/${pages}${t("页", "")}`, { size: 15, tabular: true }),
            page + 1 < pages && button(view, t("下一页", "Next"), () => go(page + 1)),
          ]),
      ]);
    },
  });
  ctx.AddCommand({
    id: "orphans",
    title: t("Still Running? · 残留孤儿", "Still Running? · Leftovers"),
    slash: { name: "orphans" },
    run: () => open("closed"),
  });
  for (const name of ["stillrunning", "procscope"]) ctx.AddCommand({
    id: name,
    title: t("Still Running? · 全部后台", "Still Running? · All processes"),
    slash: { name },
    run: () => open("all"),
  });
  function invalidate() {
    network++;
    reset();
    previous = [];
    tabChanged = false;
    candidate = synced = inFlight = "";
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
  i18n?.Changed?.Connect(language => {
    en = english(language.tag || language.id);
    error = message = "";
    refresh();
    void poll();
  });
  tabs.Changed.Connect(() => {
    tabChanged = true;
    changes++;
    candidate = "";
    void poll();
  });
  app.VisibilityChanged.Connect((shown) => {
    visible = shown;
    if (shown) void poll();
  });
  setInterval(poll, 5000);
  void poll();
});
