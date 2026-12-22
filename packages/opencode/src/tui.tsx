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
  closed,
  sessionTrees,
  select,
  identity,
  initial,
  key,
  result,
  row,
  title,
  resources,
  detail,
  truncate,
  clean,
} from "./overlay-state.js";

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
  const rpc = context.client.rpc(RPC_DEFINITION);
  const abort = new AbortController(),
    options = { signal: abort.signal };
  const [prefs, save] = context.storage.store("procscope.sidebar", { initial: { expanded: true } });
  const [expanded, setExpanded] = createSignal(prefs.expanded);
  const [roots, setRoots] = createSignal<Node[]>([]),
    [online, setOnline] = createSignal(false);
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
  async function refresh() {
    if (options.signal.aborted) return;
    if (refreshing) {
      again = true;
      return;
    }
    refreshing = true;
    clearTimeout(timer);
    try {
      const tabs = context.ui.tabs.list();
      const tabsEnabled = context.ui.tabs.enabled();
      let activeSessionId = tabsEnabled ? tabs.find((t) => t.active)?.sessionID : undefined;
      if (activeSessionId === undefined) {
        const route = context.ui.router.current();
        if (route.type === "session") activeSessionId = route.sessionID;
      }
      const titles = Object.fromEntries(context.data.session.list().map((s) => [s.id, s.title ?? ""]));
      for (const t of tabs) if (t.title && !titles[t.sessionID]) titles[t.sessionID] = t.title;
      const ids = new Set(tabs.flatMap((t) => [t.sessionID, ...context.data.session.family(t.sessionID)]));
      await rpc.syncTabs(
        {
          tabsEnabled,
          openSessionIds: [...ids],
          activeSessionId: activeSessionId ?? null,
          sessionTitles: titles,
        },
        options,
      ).catch(() => undefined);
      if (options.signal.aborted) return;
      const snapshot: ProcScopeSnapshot = await rpc.snapshot({ harness: "opencode" }, options);
      if (options.signal.aborted) return;
      const next = sessionTrees(snapshot);
      setRoots(next);
      setOnline(true);
      updateOverlay?.();
      const current = new Set<string>();
      const confirmed = next.filter((n) => closed(n) && n.orphan === "confirmed");
      const fresh = confirmed.filter((n) => {
        const id = identity(n) + ":" + n.attribution.sessionClosedAt;
        current.add(id);
        return !seen.has(id);
      });
      seen = current;
      if (fresh.length)
        toast(`已关闭对话“${truncate(title(fresh[0]!))}”等新增${fresh.length}个残存进程树，输入/orphans查看`);
    } catch {
      if (!options.signal.aborted) setOnline(false);
    } finally {
      refreshing = false;
      if (!options.signal.aborted)
        timer = setTimeout(refresh, again ? 0 : updateOverlay || roots().length ? 1500 : 5000);
      again = false;
    }
  }
  const release = context.ui.slot({
    append: "sidebar.content",
    render(props) {
      const leftovers = () => roots().filter(closed);
      const summary = () => {
        if (!expanded()) return "";
        if (leftovers().length)
          return leftovers()
            .slice(0, 3)
            .map((n) => `${truncate(title(n))}\n${resources(n)}`)
            .join("\n");
        const own = roots().filter((n) => n.attribution.sessionId === props.sessionID);
        return own.length ? `当前对话：${own.length}个后台进程树` : "";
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
                `${expanded() ? "▾" : "▸"} 后台进程 · ${!online() ? "连接中" : leftovers().length ? "⚠ " + leftovers().length + "个已关闭对话残存" : "正常"}`,
              () => (leftovers().length ? colors().warning : colors().ok),
              () => {
                const value = !expanded();
                setExpanded(value);
                void save((d) => {
                  d.expanded = value;
                }).catch(() => toast("无法保存折叠状态"));
              },
            )}
            {line(summary, () => colors().base, openOverlay)}
            {line(
              () => (expanded() && leftovers().length ? "[点击或输入/orphans打开覆盖管理]" : ""),
              () => colors().info,
              openOverlay,
            )}
          </box>
        );
      });
    },
  });
  let closeOverlay: (() => void) | undefined;
  function openOverlay() {
    if (closeOverlay || options.signal.aborted) return;
    const local = new AbortController();
    const [view, setView] = createSignal(initial()),
      [logs, setLogs] = createSignal("");
    const list = () => (view().all ? roots() : roots().filter(closed));
    const selected = () => list()[view().index];
    let busy = false,
      revision = 0,
      lastSelection: string | undefined;
    let disposeKeys: (() => void) | undefined;
    let disposeView: (() => void) | undefined;
    function sync() {
      if (busy || local.signal.aborted) return;
      setView(select(view(), list()));
      const n = selected(),
        id = ++revision;
      if (lastSelection !== view().selected) {
        lastSelection = view().selected;
        setLogs("");
      }
      if (!n) {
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
                .join("\n") || "暂无日志",
            );
        })
        .catch(() => {
          if (id === revision && !local.signal.aborted) setLogs("日志不可用");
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
        toast("请先刷新后台状态");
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
      busy = true;
      try {
        const r = await rpc.killTree(req, { signal: local.signal });
        if (!local.signal.aborted) setView(result(view(), req, r, title(n)));
      } catch {
        if (!local.signal.aborted) setView({ ...view(), message: "请求失败，请刷新后检查进程状态" });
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
            <text fg={colors().base} onMouseDown={() => void input("q")}>
              <span>Still Running? · 已关闭对话孤儿后台管理</span> [Esc关闭]
            </text>
            <box flexDirection="row" gap={2}>
              {line(
                () => `[1] 已关闭对话残存 (${roots().filter(closed).length})`,
                () => (view().all ? colors().muted : colors().warning),
                () => void input("1"),
              )}
              {line(
                () => `[2] 全部AI后台进程 (${roots().length})`,
                () => (view().all ? colors().info : colors().muted),
                () => void input("2"),
              )}
            </box>
            {line(
              () => (!online() ? "暂时无法读取状态" : !list().length ? "暂无进程" : ""),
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
                    return n ? (active() ? "› " : "  ") + row(n, Date.now()) : "";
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
                () => (selected() ? detail(selected()!) : ""),
                () => colors().base,
              )}
              {line(
                () => (logs() ? "近期日志\n" + logs() : ""),
                () => colors().muted,
              )}
            </scrollbox>
            <box flexDirection="column">
              {line(
                () => {
                  const p = view().pending;
                  return p
                    ? `确认${p.request.force ? "强制" : ""}终止？${p.session} (${clean(p.request.sessionId)})\nPID ${p.pids.join(", ")} · y/Enter确认 · n/Esc取消`
                    : view().message;
                },
                () => (view().pending ? colors().error : colors().warning),
              )}
            </box>
            <text fg={colors().muted}>↑↓/jk选择 · Tab切换 · Enter/x终止 · f强制 · r刷新 · Esc/q关闭</text>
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
      toast("无法打开管理窗口");
    }
  }
  context.keymap.layer(() => ({
    mode: "global",
    enabled: () => !options.signal.aborted,
    commands: [
      {
        id: "procscope.orphans",
        title: "Still Running? · 管理孤儿后台进程",
        slash: { name: "orphans", aliases: ["procscope"] },
        palette: true,
        run: openOverlay,
      },
      { id: "procscope.refresh", title: "Still Running? · 刷新后台状态", palette: true, run: refresh },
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
      const state = JSON.stringify([
        context.ui.tabs.enabled(),
        context.ui.tabs.list().map((t) => [t.sessionID, t.active, t.title]),
      ]);
      if (last && state !== last) queueMicrotask(() => void refresh());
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
