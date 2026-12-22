import { expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import * as host from "solid-js";
import { createSignal, reactiveText, setup } from "../src/tui.js";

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
      sessionId: "s",
      sessionTitle: "Build",
      sessionClosedAt: 1,
      sessionClosedReason: "tab-closed",
    },
    children: [],
    orphan: "confirmed",
  };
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
        snapshot: async () => ({ roots: [node] }),
        logs: async () => ({ lines: [{ text: "recent log" }] }),
        killTree: async (q: any) => {
          kills.push(q);
          return {
            dryRun: q.dryRun,
            candidates: [333],
            killed: q.dryRun ? [] : [333],
            blocked: [],
            confirmationToken: "preview",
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
  const release = setup(ctx as unknown as Parameters<typeof setup>[0]);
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
    expect(syncedTabs).toMatchObject({ tabsEnabled: false, activeSessionId: "s" });
    expect(sidebar.captureCharFrame()).toContain("后台进程");
    // A default-mode layer disappears when OpenCode opens the slash picker.
    expect(layers[0].mode).toBe("global");
    expect(layers[0].commands[0].slash).toEqual({ name: "orphans", aliases: ["procscope"] });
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
      expect(frame).toContain("shell test");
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
