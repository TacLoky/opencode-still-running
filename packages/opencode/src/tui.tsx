import type { Plugin } from "@opencode/plugin/tui";
import * as host from "solid-js";
import { createElement, setProp, type JSX } from "@opentui/solid";
// OpenCode supplies the bare peer to the renderer. Never import a second
// client when that peer is reactive (including Bun --conditions=browser).
const reactive = host.createRoot((dispose) => {
  const [get, set] = host.createSignal(false);
  let updated = false;
  host.createRenderEffect(() => {
    updated = get();
  });
  set(true);
  dispose();
  return updated;
});
// Plain Bun resolves the bare peer to SSR. Only there, isolate the text
// effect in an explicitly disposed client root; slot cleanup always belongs
// to the renderer's bare peer, not the fallback's owner stack.
const { createSignal, createRoot, createRenderEffect }: typeof host = reactive
  ? host
  : // @ts-expect-error Solid ships its client build without adjacent declarations.
    await import("solid-js/dist/solid.js");
export { createSignal };
type TextRenderer = (
  read: () => string,
  cleanup: (dispose: () => void) => void,
) => import("@opentui/solid").JSX.Element;
export const reactiveText: TextRenderer = (read, cleanup) =>
  createRoot((dispose) => {
    cleanup(dispose);
    const node = createElement("text");
    createRenderEffect(() => {
      setProp(node, "content", read());
    });
    return node;
  });
import { RPC_DEFINITION, type ProcScopeSnapshot, type AttributedProcessNode as Node } from "./rpc.js";
import {
  leftover,
  caution,
  trees,
  select,
  identity,
  initial,
  ordered,
  key,
  result,
  row,
  title,
  detail,
  truncate,
  clean,
} from "./overlay-state.js";
import { entries, restriction, shape, summary } from "./gui-state.js";
import { english } from "./presentation.js";

export function resolveColors(theme: Plugin.Context["theme"] | undefined) {
  const t = theme?.text,
    f = t?.feedback;
  return {
    base: t?.base ?? "#dddddd",
    muted: t?.muted ?? "#909090",
    ok: f?.success?.base ?? "#74ca83",
    warning: f?.warning?.base ?? "#efb64a",
    error: f?.error?.base ?? "#ff6868",
    info: f?.info?.base ?? "#78aeef",
    selected: t?.action?.primary?.selected ?? "#ffffff",
    raised: theme?.background?.raised?.high ?? "#404040",
  };
}
// Static JSX owns layout. Explicit client effects also work when bare Solid resolves to SSR.
function line(read: () => string, color: () => unknown, click?: () => void, highlight?: () => unknown) {
  const node = createElement("text");
  if (click) setProp(node, "onMouseDown", click);
  createRenderEffect(() => {
    const text = read();
    setProp(node, "content", text);
    setProp(node, "visible", !!text);
    setProp(node, "fg", color());
    if (highlight) setProp(node, "bg", highlight());
  });
  return node;
}
export function setup(context: Plugin.Context) {
  const [en, setEn] = createSignal(english(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG));
  const t = (zh: string, eng: string) => en() ? eng : zh;
  const observer = `tui:${Date.now()}:${Math.random()}`;
  let previous: string[] = [], candidate = "", sequence = 0;
  let tabEpoch = 0, baselineEpoch = -1;
  const rpc = context.client.rpc(RPC_DEFINITION);
  const abort = new AbortController(),
    options = { signal: abort.signal };
  const [prefs, save] = context.storage.store("procscope.sidebar", { initial: { expanded: true } });
  const [expanded, setExpanded] = createSignal(prefs.expanded);
  const [roots, setRoots] = createSignal<Node[]>([]),
    [online, setOnline] = createSignal(false);
  const [stats, setStats] = createSignal(summary([]));
  const colors = () => resolveColors(context.theme);
  const toast = (message: string) => {
    if (!options.signal.aborted) context.ui.toast.show({ title: "Still Running?", message, duration: 9000 });
  };
  let seen = new Set<string>();
  const sidebars = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined,
    refreshing = false,
    again = false;
  let updateOverlay: (() => void) | undefined;
  async function syncTabs() {
    try {
      const tabsEnabled = context.ui.tabs.enabled();
      if (!tabsEnabled) tabEpoch++;
      const epoch = tabEpoch;
      const route = context.ui.router.current();
      const activeSessionId = route.type === "session" ? route.sessionID : undefined;
      if (!tabsEnabled) {
        candidate = "";
        // A route alone can attest to an open session in a tabless TUI.
        // It must never replace an existing multi-tab vote or seed a close.
        if (!previous.length && activeSessionId) await rpc.syncTabs({
          observer, sequence: ++sequence, tabsEnabled, openSessionIds: [], activeSessionId,
        }, options);
        return;
      }
      const tabs = context.ui.tabs.list();
      const active = tabs.filter(t => t.active);
      const ids = tabs.map(tab => tab.sessionID).sort();
      // Partial lists are not inventories. Even sending a partial list with
      // no explicit closes would erase the server's prior open votes.
      if (!ids.length || ids.some(id => !id?.trim()) || new Set(ids).size !== ids.length ||
          active.length !== 1 || !activeSessionId || active[0]!.sessionID !== activeSessionId) {
        candidate = "";
        return;
      }
      const lost = previous.filter(id => !ids.includes(id));
      const replacement = ids.some(id => !previous.includes(id));
      // A switch to a different set is ambiguous. Wait for stabilization
      // before rebasing, but never announce removals during that transition.
      if (lost.length) {
        const proof = JSON.stringify([ids, activeSessionId]);
        if (candidate !== proof) {
          candidate = proof;
          return;
        }
      }
      candidate = "";
      const titles = Object.fromEntries(tabs.map(tab => [tab.sessionID, tab.title ?? ""]));
      await rpc.syncTabs({
        observer, sequence: ++sequence, tabsEnabled, openSessionIds: ids,
        closedSessionIds: baselineEpoch === epoch && !replacement ? lost : [],
        activeSessionId,
        sessionTitles: titles,
      }, options);
      previous = ids;
      baselineEpoch = epoch;
    } catch {
      // Retain only the last acknowledged full inventory across failures.
      candidate = "";
    }
  }
  async function refresh() {
    if (options.signal.aborted) return;
    if (refreshing) {
      again = true;
      return;
    }
    refreshing = true;
    clearTimeout(timer);
    try {
      await syncTabs();
      if (options.signal.aborted) return;
      const snapshot: ProcScopeSnapshot = await rpc.snapshot({ harness: "opencode" }, options);
      if (options.signal.aborted) return;
      const forest = trees(snapshot);
      const next = entries(forest).map(r => r.node);
      setStats(summary(forest));
      setRoots(next);
      setOnline(true);
      updateOverlay?.();
      const current = new Set<string>();
      const confirmed = next.filter((n) => leftover(n) && n.orphan === "confirmed");
      const fresh = confirmed.filter((n) => {
        const id = identity(n) + ":" + n.attribution.sessionClosedAt;
        current.add(id);
        return !seen.has(id);
      });
      seen = current;
      if (fresh.length)
        toast(t(`对话“${truncate(title(fresh[0]!))}”等新增${fresh.length}个残留进程，输入/orphans查看`,
          `${fresh.length} new leftover processes · /orphans`));
    } catch {
      if (!options.signal.aborted) {
        candidate = "";
        setOnline(false);
        setRoots([]);
        updateOverlay?.();
      }
    } finally {
      refreshing = false;
      if (!options.signal.aborted)
        timer = setTimeout(refresh, again ? 0 : updateOverlay || roots().length ? 1500 : 5000);
      again = false;
    }
  }
  const release = context.ui.slot({
    append: "sidebar.content",
    render() {
      const leftovers = () => roots().filter(leftover);
      const summary = () => {
        if (!expanded() || !online()) return "";
        const s = stats();
        return t(`${s.total}个进程 · ${s.trees}棵树 · ${s.unlinked}未关联 · ${s.shared}共享服务`, `${s.total} processes · ${s.trees} trees · ${s.unlinked} unlinked · ${s.shared} shared`) +
          `\nCPU ${s.cpu} · RSS ${s.rss}\n/stillrunning`;
      };
      // Sidebar mounts are layout events. Polling and tab changes already
      // refresh the shared state; don't subscribe the slot to RPC inputs.
      let disposeSidebar!: () => void;
      host.onCleanup(() => {
        if (sidebars.delete(disposeSidebar)) disposeSidebar();
      });
      return createRoot((dispose) => {
        disposeSidebar = dispose;
        sidebars.add(dispose);
        return (
          <box flexDirection="column">
            {line(
              () =>
                `${expanded() ? "▾" : "▸"} Still Running?\n${t("后台进程监控", "Process monitor")} · ${!online() ? t("连接中", "Connecting") : leftovers().length ? "⚠ " + leftovers().length + t("个残留进程", " leftovers") : t("正常", "OK")}`,
              () => (leftovers().length ? colors().warning : colors().ok),
              () => {
                const value = !expanded();
                setExpanded(value);
                void save((d) => {
                  d.expanded = value;
                }).catch(() => toast(t("无法保存折叠状态", "Cannot save sidebar state")));
              },
            )}
            {line(summary, () => colors().base, openOverlay)}
            {line(
              () => (expanded() && leftovers().length ? t("[查看残留 /orphans]", "[Leftovers /orphans]") : ""),
              () => colors().info,
              () => openOverlay(false),
            )}
          </box>
        );
      });
    },
  });
  let closeOverlay: (() => void) | undefined;
  function openOverlay(all = true) {
    if (closeOverlay || options.signal.aborted) return;
    const local = new AbortController();
    const [view, setView] = createSignal({ ...initial(), all }),
      [logs, setLogs] = createSignal("");
    const list = () => ordered(view(), roots());
    const selected = () => list()[view().index];
    let busy = false,
      revision = 0,
      lastSelection: string | undefined;
    let disposeKeys: (() => void) | undefined;
    let disposeView: (() => void) | undefined;
    let reviewedShape = "";
    function sync() {
      if (busy || local.signal.aborted) return;
      const before = view();
      const next = select(before, list());
      const target = list()[next.index];
      if (before.pending && (!next.pending || !target || restriction(target) || shape(target) !== reviewedShape)) {
        delete next.pending;
        next.message = t("目标已变化，已取消", "Target changed; cancelled");
      }
      setView(next);
      const n = selected(),
        id = ++revision;
      if (lastSelection !== view().selected) {
        lastSelection = view().selected;
        setLogs("");
      }
      if (!n?.attribution.sessionId) {
        setLogs("");
        return;
      }
      void rpc
        .logs(
          { sessionId: n.attribution.sessionId!, pid: n.sample.pid, limit: 200 },
          { signal: local.signal },
        )
        .then((r) => {
          if (id === revision && !local.signal.aborted)
            setLogs(
              r.lines
                .slice(-5)
                .map((l) => clean(l.text))
                  .join("\n") || t("暂无日志", "No logs"),
            );
        })
        .catch(() => {
          if (id === revision && !local.signal.aborted) setLogs(t("日志不可用", "Logs unavailable"));
        });
    }
    function finish() {
      if (local.signal.aborted) return;
      local.abort();
      updateOverlay = undefined;
      closeOverlay = undefined;
      disposeKeys?.();
      disposeView?.();
    }
    closeOverlay = () => {
      context.ui.dialog.clear();
      finish();
    };
    updateOverlay = sync;
    async function input(k: string) {
      if (local.signal.aborted || busy) return;
      if (!online() && ["enter", "y", "x", "f"].includes(k)) {
        toast(t("请先刷新后台状态", "Refresh process state first"));
        return;
      }
      if (k === "l" && !view().pending) {
        setEn(!en());
        setView({ ...view(), message: "" });
        sync();
        return;
      }
      const next = key(view(), roots(), k);
      if (next.action === "close") {
        closeOverlay?.();
        return;
      }
      if (next.action === "refresh") {
        void refresh();
        return;
      }
      if (next.view.selected !== view().selected) setLogs("");
      setView(next.view);
      if (!next.request) {
        sync();
        return;
      }
      const req = next.request,
        n = selected()!;
      const guard = restriction(n, en());
      const before = shape(n);
      if (guard || (!req.dryRun && before !== reviewedShape)) {
        setView({ ...next.view, message: guard || t("进程树已变化", "Tree changed") });
        return;
      }
      busy = true;
      try {
        const r = await rpc.killTree(req, { signal: local.signal });
        if (!local.signal.aborted) {
          const reply = result(view(), req, r, title(n), en(), n);
          if (reply.pending) {
            const now = selected();
            if (!now || restriction(now) || shape(now) !== before) {
              delete reply.pending;
              reply.message = t("进程树已变化，请重新预览", "Tree changed; preview again");
            } else reviewedShape = before;
          }
          setView(reply);
        }
      } catch {
        if (!local.signal.aborted) setView({ ...view(), message: t("请求失败，请刷新后检查进程状态", "Request failed; refresh to verify") });
      } finally {
        busy = false;
        if (!local.signal.aborted) {
          sync();
          void refresh();
        }
      }
    }
    const offset = () => Math.max(0, view().index - 2);
    function render(): JSX.Element {
      host.createRoot((dispose) => {
        disposeKeys = dispose;
        context.keymap.layer(() => ({
          mode: "modal",
          enabled: () => !local.signal.aborted,
          commands: [
            "up",
            "down",
            "j",
            "k",
            "1",
            "2",
            "tab",
            "return",
            "x",
            "f",
            "y",
            "n",
            "escape",
            "q",
            "r",
            "s",
            "l",
          ].map((bind) => ({
            bind,
            title: "Still Running? · " + bind,
            run: (_, event) => {
              event?.preventDefault();
              return input(bind === "return" ? "enter" : bind);
            },
          })),
        }));
      });
      return createRoot((dispose) => {
        disposeView = dispose;
        return (
          <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingBottom={1}>
            {line(() => "Still Running? · " + t("后台进程监控", "Background processes") + " [L：中文/English]", () => colors().base, () => void input("l"))}
            <box flexDirection="row" gap={2}>
              {line(
                () => `[1] ${t("残留孤儿", "Leftovers")} (${roots().filter(leftover).length})`,
                () => (view().all ? colors().muted : colors().warning),
                () => void input("1"),
              )}
              {line(
                () => `[2] ${t("全部后台进程", "All processes")} (${roots().length})`,
                () => (view().all ? colors().info : colors().muted),
                () => void input("2"),
              )}
              {line(
                () => "[s] " + (view().sort === "tree" ? t("树形", "Tree") :
                  view().sort === "cpu" ? t("最高CPU", "Top CPU") : t("最高内存", "Top RSS")),
                () => colors().info,
                () => void input("s"),
              )}
            </box>
            {line(
              () => (!online() ? t("暂时无法读取状态", "Status unavailable") : !list().length ? t("暂无进程", "No processes") : ""),
              () => colors().muted,
            )}
            <box
              flexDirection="column"
              onMouseScroll={(event) => {
                const direction = event.scroll?.direction;
                if (direction === "up" || direction === "down") void input(direction);
              }}
            >
              {[0, 1, 2].map((i) => {
                const index = () => offset() + i,
                  active = () => index() === view().index;
                return line(
                  () => {
                    const n = list()[index()];
                    return n ? (active() ? "› " : "  ") + row(n, Date.now(), en(), view().sort) : "";
                  },
                  () => (active() ? colors().selected : colors().base),
                  () => {
                    if (!busy && !view().pending) {
                      setLogs("");
                      setView(select(view(), list(), index()));
                      sync();
                    }
                  },
                  () => (active() ? colors().raised : "transparent"),
                );
              })}
            </box>
            <scrollbox height={7}>
              {line(
                () => (selected() ? [restriction(selected()!, en()) || caution(selected()!, en()), detail(selected()!, en())].filter(Boolean).join("\n") : ""),
                () => colors().base,
              )}
              {line(
                () => (logs() ? t("近期日志\n", "Recent logs\n") + logs() : ""),
                () => colors().muted,
              )}
            </scrollbox>
            <box flexDirection="column">
              {line(
                () => {
                  const p = view().pending;
                  return p
                    ? `${p.request.force ? t("立即强制结束，数据可能丢失", "Force stop now; risk of data loss") : t("宽限期后强制结束", "Force stop after grace period")} · ${p.session} ${p.request.sessionId ? clean(p.request.sessionId) : ""}\n${caution(selected()!, en())}\nPID ${p.pids.join(", ")} · ${t("y/Enter确认 · n/Esc取消", "y/Enter confirm · n/Esc cancel")}`
                    : view().message;
                },
                () => (view().pending ? colors().error : colors().warning),
              )}
            </box>
            {line(() => t("↑↓/jk选择 · Tab切换 · Enter/x预览 · f强制预览 · r刷新 · Esc/q关闭", "↑↓/jk select · Tab filter · Enter/x preview · f force preview · r refresh · Esc/q close"), () => colors().muted)}
          </box>
        );
      });
    }
    try {
      sync();
      context.ui.dialog.show(render, finish);
      context.ui.dialog.set({ size: "large", centered: true });
      void refresh();
    } catch {
      finish();
      toast(t("无法打开管理窗口", "Cannot open manager"));
    }
  }
  context.keymap.layer(() => ({
    mode: "global",
    enabled: () => !options.signal.aborted,
    commands: [
      {
        id: "procscope.manage",
        title: t("Still Running? · 全部后台进程", "Still Running? · All processes"),
        slash: { name: "stillrunning", aliases: ["procscope"] },
        palette: true,
        run: () => openOverlay(),
      },
      {
        id: "procscope.orphans",
        title: t("Still Running? · 残留孤儿", "Still Running? · Leftovers"),
        slash: { name: "orphans" },
        palette: true,
        run: () => openOverlay(false),
      },
      { id: "procscope.refresh", title: t("Still Running? · 刷新后台状态", "Still Running? · Refresh"), palette: true, run: refresh },
    ],
  }));
  const events = [
    "session.created",
    "session.renamed",
    "session.archived",
    "session.unarchived",
    "session.deleted",
    "session.execution.interrupted",
  ] as const;
  // A tab close is a local UI operation, not necessarily a session event.
  const stopWatching = host.createRoot((dispose) => {
    let last = "";
    host.createRenderEffect(() => {
      let state: string;
      try {
        const enabled = context.ui.tabs.enabled();
        // Do not infer across a disabled interval, even when an earlier
        // report is still waiting for its acknowledgement.
        if (!enabled) tabEpoch++;
        const route = context.ui.router.current();
        state = JSON.stringify([
          enabled, route.type === "session" ? route.sessionID : null,
          enabled ? context.ui.tabs.list().map(t => [t.sessionID, t.active, t.title]) : [],
        ]);
      } catch {
        candidate = "";
        return;
      }
      // A transient intermediate state can disappear before the queued poll.
      if (last && state !== last) {
        candidate = "";
        queueMicrotask(() => void refresh());
      }
      last = state;
    });
    return dispose;
  });
  const off = events.map((type) => context.data.on(type, () => void refresh()));
  void refresh();
  return () => {
    abort.abort();
    stopWatching();
    clearTimeout(timer);
    closeOverlay?.();
    for (const dispose of sidebars) dispose();
    sidebars.clear();
    for (const unsubscribe of off) unsubscribe();
    release();
  };
}
export default {
  id: "procscope.tui",
  async setup(context) {
    return setup(context);
  },
} satisfies Plugin.Definition;
