import { expect, test } from "bun:test";
import { ProcScopeEngine } from "@procscope/core";
import type { SyncTabsRequest } from "@procscope/protocol";
import { setup } from "../src/tui.js";

type State = {
  ids: string[];
  route?: string;
  active?: string[];
  disabled?: boolean;
  error?: "list" | "route" | "send" | "snapshot";
};
const both = { ids: ["a", "b"], route: "a" };
const onlyA = { ids: ["a"], route: "a" };

// Exercise the registered refresh command and the actual server vote logic.
// No background engine, real sampling or termination RPC is provided.
async function fixture(initial: State, check: (f: {
  poll: (next: State) => Promise<void>;
  reports: SyncTabsRequest[];
  closed: () => number;
  other: (ids: string[], lost?: string[]) => void;
}) => Promise<void>) {
  const engine = new ProcScopeEngine({
    gpu: null,
    collector: { sample: async () => [], dispose: async () => {} },
  });
  let state = initial, sequence = 0;
  let refresh!: () => Promise<void>;
  const reports: SyncTabsRequest[] = [];
  const ctx = {
    storage: { store: () => [{ expanded: true }, async () => {}] },
    data: { on: () => () => {} },
    keymap: {
      layer: (read: () => { commands: { id: string; run: () => Promise<void> }[] }) => {
        refresh = read().commands.find(c => c.id === "procscope.refresh")!.run;
      },
    },
    ui: {
      slot: () => () => {},
      tabs: {
        enabled: () => !state.disabled,
        list: () => {
          if (state.error === "list") throw Error("tab inventory unavailable");
          return state.ids.map(sessionID => ({
            sessionID, title: sessionID, active: state.active?.includes(sessionID) ?? state.route === sessionID,
          }));
        },
      },
      router: { current: () => {
        if (state.error === "route") throw Error("route unavailable");
        return state.route ? { type: "session", sessionID: state.route } : { type: "home" };
      } },
    },
    client: { rpc: () => ({
      syncTabs: async (q: SyncTabsRequest) => {
        if (state.error === "send") throw Error("transport failed");
        reports.push(q);
        return engine.syncOpenTabs(q);
      },
      snapshot: async () => {
        if (state.error === "snapshot") throw Error("snapshot unavailable");
        return { roots: [] };
      },
    }) },
  };
  const dispose = setup(ctx as unknown as Parameters<typeof setup>[0]);
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    await check({
      reports,
      poll: async next => { state = next; await refresh(); },
      closed: () => engine.syncOpenTabs({ tabsEnabled: false, openSessionIds: [] }).closedSessionCount,
      other: (openSessionIds, closedSessionIds = []) => {
        engine.syncOpenTabs({
          observer: "second-window", sequence: ++sequence, tabsEnabled: true, openSessionIds, closedSessionIds,
        });
      },
    });
    expect(reports.every((q, i) => q.observer === reports[0]!.observer &&
      q.sequence! > (reports[i - 1]?.sequence ?? 0))).toBe(true);
  } finally {
    dispose();
    await engine.dispose();
  }
}

test("TUI retains A+B across empty lists with or without a route and closes B only after two reliable reads", async () => {
  for (const gap of [{ ids: [] }, { ids: [], route: "a" }]) {
    await fixture(both, async ({ poll, reports, closed, other }) => {
      other(["b", "c"]);
      await poll(gap);
      other(["c"], ["b"]);
      expect(closed()).toBe(0); // B is still held open by the TUI
      await poll(onlyA);
      expect(reports).toHaveLength(1);
      expect(closed()).toBe(0);
      await poll(onlyA);
      expect(reports[1]).toMatchObject({ openSessionIds: ["a"], closedSessionIds: ["b"] });
      expect(closed()).toBe(1);
      await poll(both);
      expect(closed()).toBe(0);
    });
  }
});

test("TUI incomplete inventories and exceptions interrupt proof without withdrawing the previous vote", async () => {
  const gaps: State[] = [
    { ids: [] }, { ids: [], route: "a" }, { ids: ["a"] }, { ...onlyA, active: [] },
    { ids: ["a"], route: "b" }, { ids: ["a"], route: "b", active: ["a"] },
    { ids: ["a"], active: ["a"] }, { ...both, active: ["a", "b"] },
    { ids: ["a", "a"], route: "a" }, { ...onlyA, error: "list" },
    { ...onlyA, error: "route" }, { ...onlyA, error: "send" },
  ];
  for (const gap of gaps) await fixture(both, async ({ poll, reports, closed, other }) => {
    await poll(onlyA);
    await poll(gap);
    expect(reports).toHaveLength(1);
    other(["a", "b"]);
    other(["a"], ["b"]);
    expect(closed()).toBe(0);
    await poll(onlyA);
    expect(reports).toHaveLength(1);
    await poll(onlyA);
    expect(reports[1]?.closedSessionIds).toEqual(["b"]);
    expect(closed()).toBe(1);
  });
});

test("TUI switch, cancelled removal, transient replacement, re-open and stable rebase never fabricate a close", async () => {
  await fixture(both, async ({ poll, reports, closed }) => {
    await poll({ ...both, route: "b" });
    await poll(onlyA);
    await poll(both);
    await poll({ ids: ["c"], route: "c" });
    expect(reports.at(-1)?.openSessionIds).toEqual(["a", "b"]);
    await poll(both);
    for (const next of [{ ids: ["a", "c"], route: "c" }, { ids: ["d"], route: "d" }, both]) {
      await poll(next);
      await poll(next);
      expect(reports.at(-1)?.openSessionIds).toEqual(next.ids);
      expect(closed()).toBe(0);
    }
    expect(reports.every(q => !q.closedSessionIds?.length)).toBe(true);
    await poll(onlyA);
    await poll(onlyA);
    expect(closed()).toBe(1);
    await poll({ ...both, route: "b" });
    expect(closed()).toBe(0);
  });
});

test("TUI startup gaps, snapshot failure and disabled tabs cannot manufacture removal evidence", async () => {
  for (const start of [{ ids: [] }, { ...both, error: "list" as const }, { ...both, disabled: true }]) {
    await fixture(start, async ({ poll, reports, closed }) => {
      await poll(onlyA);
      await poll(onlyA);
      expect(reports.every(q => !q.closedSessionIds?.length)).toBe(true);
      await poll(both);
      await poll({ ...onlyA, error: "snapshot" });
      await poll(onlyA);
      expect(closed()).toBe(0);
      await poll({ ...onlyA, disabled: true });
      await poll(onlyA);
      await poll(onlyA);
      expect(closed()).toBe(0);
      expect(reports.every(q => !q.closedSessionIds?.length)).toBe(true);
    });
  }
});
