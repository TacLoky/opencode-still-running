import { expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import * as host from "solid-js";
import { createSignal, reactiveText, setup } from "../src/tui.js";

// setup reads the locale synchronously. Restore it before any asynchronous rendering.
function setupWithLocale(ctx: Parameters<typeof setup>[0], lcAll?: string, lang?: string) {
  const { LC_ALL, LC_MESSAGES, LANG } = process.env;
  const set = (key: string, value?: string) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  try {
    set("LC_ALL", lcAll);
    set("LC_MESSAGES", undefined);
    set("LANG", lang);
    return setup(ctx);
  } finally {
    set("LC_ALL", LC_ALL);
    set("LC_MESSAGES", LC_MESSAGES);
    set("LANG", LANG);
  }
}

test("native sidebar, modal lifecycle, keymap and polling cleanup", async () => {
  let render!: () => any,
    dialog: () => any = () => null,
    close = () => {};
  let signal!: AbortSignal,
    syncCalls = 0,
    syncedTabs: unknown,
    released = 0,
    removed = 0,
    expanded = true;
  const layers: any[] = [],
    kills: any[] = [],
    notices: string[] = [];
  const node = {
    sample: {
      pid: 333,
      parentPid: null,
      startedAt: 1,
      name: "worker",
      commandLine: "shell test",
      rssBytes: 10,
      cpuPercent: 1,
      ports: [],
      gpu: [],
      io: null,
    },
    attribution: {
      harness: "opencode",
      method: "pid-lineage",
      confidence: 1,
      sessionId: "s",
      sessionTitle: "Build",
      sessionClosedAt: 1,
      sessionClosedReason: "tab-closed",
    },
    children: [],
    orphan: "confirmed",
  };
  let withChild = false, childStart = 2, childParent = 333;
  const ctx = {
    theme: {},
    storage: {
      store: () => [
        { expanded },
        async (fn: any) => {
          const draft = { expanded };
          fn(draft);
          expanded = draft.expanded;
        },
      ],
    },
    data: {
      session: { list: () => [{ id: "s", title: "Build" }], family: () => ["s"] },
      on: () => () => removed++,
    },
    keymap: { layer: (fn: any) => layers.push(fn()) },
    client: {
      rpc: () => ({
        syncTabs: async (input: unknown, o: any) => {
          syncCalls++;
          syncedTabs = input;
          signal = o.signal;
        },
        snapshot: async () => ({ roots: [withChild ? { ...node, children: [{
          ...node, sample: { ...node.sample, pid: 335, startedAt: 2, parentPid: 333 }, orphan: "active",
        }] } : node, {
          ...node, sample: { ...node.sample, pid: 334, name: "anonymous" },
          attribution: { sessionId: null, sessionClosedAt: null, sessionClosedReason: null },
        }, {
          ...node, sample: { ...node.sample, pid: 336, name: "mcp-server" },
          attribution: { sessionId: null, sessionClosedAt: null, sessionClosedReason: null },
        }] }),
        logs: async () => ({ lines: [{ text: "recent log" }] }),
        killTree: async (q: any) => {
          kills.push(q);
          return {
            dryRun: q.dryRun,
            candidates: withChild ? [335, 333] : [q.pid],
            killed: q.dryRun ? [] : [333],
            blocked: [],
            ...(q.dryRun && { confirmationToken: "preview", identities: [
              ...(withChild ? [{ pid: 335, startedAt: childStart, parentPid: childParent }] : []),
              { pid: q.pid, startedAt: 1, parentPid: null },
            ] }),
          };
        },
      }),
    },
    ui: {
      toast: { show: (t: any) => notices.push(t.message) },
      tabs: { enabled: () => false, list: () => [{ sessionID: "stale", active: true }] },
      router: { current: () => ({ type: "session", sessionID: "s" }) },
      slot: (slot: any) => {
        render = () => slot.render({ sessionID: "s" });
        return () => released++;
      },
      dialog: {
        show: (r: any, c: any) => {
          dialog = r;
          close = c;
        },
        set: (o: any) => expect(o).toEqual({ size: "large", centered: true }),
        clear: () => close(),
      },
    },
  };
  const context = ctx as unknown as Parameters<typeof setup>[0];
  const release = setupWithLocale(context, "zh_CN.UTF-8");
  // The host drops and remounts sidebar.content across the width threshold.
  // A mount shouldn't start or queue another poll.
  const first = await testRender(() => render(), { width: 32, height: 8 });
  try {
    await first.renderOnce();
    expect(first.captureCharFrame()).toContain("后台进程");
  } finally {
    first.renderer.destroy();
  }
  const sidebar = await testRender(() => render(), { width: 70, height: 8 });
  try {
    await sidebar.renderOnce();
    expect(syncCalls).toBe(1);
    expect(syncedTabs).toMatchObject({ tabsEnabled: false, activeSessionId: "s", sequence: 1 });
    expect(sidebar.captureCharFrame()).toContain("后台进程");
    // A default-mode layer disappears when OpenCode opens the slash picker.
    expect(layers[0].mode).toBe("global");
    expect(layers[0].commands[0].slash).toEqual({ name: "stillrunning", aliases: ["procscope"] });
    expect(layers[0].commands[1].slash).toEqual({ name: "orphans" });
    layers[0].commands[0].run();
    const modal = await testRender(() => dialog(), { width: 100, height: 25 });
    try {
      await modal.renderOnce();
      expect(modal.captureCharFrame()).toContain("Still Running?");
      expect(layers[1].mode).toBe("modal");
      expect(layers[1].enabled()).toBe(true);
      const press = (k: string) => layers[1].commands.find((c: any) => c.bind === k).run();
      const frame = modal.captureCharFrame();
      expect(frame).toContain("Build");
      expect(frame).toContain("worker");
      expect(frame).toContain("anonymous");
      for (const pid of [334, 336]) {
        await press("down");
        await press("x");
        await modal.renderOnce();
        expect(modal.captureCharFrame()).toContain("高风险手动终止");
        expect(modal.captureCharFrame()).toContain(pid === 334 ? "请核对PID" : "MCP");
        await press("y");
        expect(kills.splice(0)).toMatchObject([true, false].map(dryRun =>
          ({ pid, dryRun, sessionId: null, allowUnlinked: true, allowShared: pid === 336 })));
      }
      await press("l");
      await modal.renderOnce();
      expect(modal.captureCharFrame()).toContain("Unlinked");
      await press("l");
      await press("1");
      await modal.renderOnce();
      expect(modal.captureCharFrame()).not.toContain("anonymous");
      expect(frame).not.toContain("shell test");
      expect(frame).toContain("recent log");
      await press("return");
      await modal.renderOnce();
      expect(modal.captureCharFrame()).toContain("y/Enter");
      await press("escape");
      expect(layers[1].enabled()).toBe(true);
      expect(kills.length).toBe(1);
      await press("f");
      await press("y");
      expect(kills[2]).toMatchObject({
        force: true,
        dryRun: false,
        pid: 333,
        sessionId: "s",
        confirmationToken: "preview",
      });
      expect(notices.length).toBe(1);
      withChild = true;
      const refresh = layers[0].commands.find((c: any) => c.id === "procscope.refresh").run;
      await new Promise<void>(done => setImmediate(done));
      await refresh();
      for (const [start, parent] of [[3, 333], [2, 334]] as const) {
        childStart = start;
        childParent = parent;
        await press("x");
        await modal.renderOnce();
        expect(modal.captureCharFrame()).not.toContain("y/Enter");
        await press("y");
      }
      expect(kills.slice(3).map(k => k.dryRun)).toEqual([true, true]);
      childParent = 333;
      await press("x");
      await modal.renderOnce();
      expect(modal.captureCharFrame()).toContain("y/Enter");
      withChild = false;
      await new Promise<void>(done => setImmediate(done));
      await refresh();
      await press("y");
      expect(kills.slice(3).every(k => k.dryRun)).toBe(true);
      await press("escape");
      expect(layers[1].enabled()).toBe(false);
    } finally {
      modal.renderer.destroy();
    }
    expect(signal.aborted).toBe(false);
    const [get, set] = host.createSignal(0);
    let seen = 0;
    host.createRoot((d) => {
      host.createRenderEffect(() => {
        seen = get();
      });
      set(1);
      d();
    });
    if (seen) expect(createSignal).toBe(host.createSignal);
  } finally {
    release();
    sidebar.renderer.destroy();
  }
  expect(signal.aborted).toBe(true);
  expect(released).toBe(1);
  expect(removed).toBe(6);

  for (const [lcAll, lang] of [["en_US.UTF-8", undefined], [undefined, "C.UTF-8"]] as const) {
    const dispose = setupWithLocale(context, lcAll, lang);
    try {
      const view = await testRender(() => render(), { width: 70, height: 8 });
      try {
        await view.renderOnce();
        expect(view.captureCharFrame()).toContain("Process monitor");
      } finally {
        view.renderer.destroy();
      }
    } finally {
      dispose();
    }
  }
});
test("OpenTUI text getter updates the actual rendered frame", async () => {
  const [read, set] = createSignal("first frame");
  let dispose!: () => void;
  const view = await testRender(
    () =>
      reactiveText(read, (d) => {
        dispose = d;
      }),
    { width: 40, height: 5 },
  );
  try {
    await view.renderOnce();
    expect(view.captureCharFrame()).toContain("first frame");
    set("second frame");
    await view.renderOnce();
    expect(view.captureCharFrame()).toContain("second frame");
    dispose();
    set("after cleanup");
    await view.renderOnce();
    expect(view.captureCharFrame()).not.toContain("after cleanup");
  } finally {
    dispose();
    view.renderer.destroy();
  }
});
