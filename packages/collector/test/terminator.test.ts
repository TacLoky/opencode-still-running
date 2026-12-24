import { expect, test } from "bun:test";
import { identity, planKill, SafeProcessTerminator, type RawProcessRecord } from "../src/index.js";
import { isCoreProtected, isSharedService, sharedInfrastructure, type AttributionInfo } from "@procscope/protocol";

const row = (pid: number, parentPid: number, name = "worker"): RawProcessRecord => ({
  pid,
  parentPid,
  name,
  startedAt: pid,
  timestamp: 500,
  cpuPercent: 0,
  rssBytes: 0,
  io: null,
  gpu: null,
  ports: null,
});
const owner: AttributionInfo = {
  sessionTitle: null,
  sessionClosedAt: null,
  sessionClosedReason: null,
  method: "pid-lineage",
  confidence: 0.95,
  sessionId: "s",
  harness: "generic",
  agentId: null,
  command: null,
  runId: null,
  toolId: null,
  toolName: null,
};
const rows = [
  row(900001, 0),
  row(900002, 900001),
  row(900003, 900002),
  row(900004, 900003),
  row(900005, 900004),
];
const owners = new Map(rows.map((r) => [identity(r), owner]));
const target = { sessionId: "s", pid: 900003, startedAt: 900003, dryRun: true } as const;
test("explicit manual permissions never override core, ancestor or mixed-session guards", () => {
  const manual = { ...target, sessionId: null, force: true };
  const map = new Map<string, AttributionInfo>(rows.map(r => [identity(r), { ...owner, harness: "opencode", sessionId: null }]));
  const allowed = { ...manual, allowUnlinked: true };
  const both = { ...allowed, allowShared: true };
  expect(planKill(manual, rows, map).blocked[0]?.code).toBe("weak-attribution");
  expect(planKill(allowed, rows, map).candidates).toEqual([900005, 900004, 900003]);
  for (const name of ["system", "lsass.exe", "OpenCode-cli.exe", "opencode-pty", "services.exe"]) {
    expect(isCoreProtected(name)).toBe(true);
    expect(isSharedService(name)).toBe(false);
    expect(planKill(both, [...rows.slice(0,-1), row(900005,900004,name)], map).blocked[0]?.code).toBe("protected");
  }
  expect(planKill(both, rows, map, false, { hostPid: 900005 }).blocked[0]?.code).toBe("protected");
  expect(planKill({ ...both, pid: 4 }, rows, map).blocked[0]?.code).toBe("protected");
  for (const name of ["mcp-server", "pyright", "tsserver", "rust-analyzer"]) {
    expect(sharedInfrastructure(name)).toBe(true);
    expect(isCoreProtected(name)).toBe(false);
    const shared = [...rows.slice(0,-1), row(900005,900004,name)];
    expect(planKill(allowed, shared, map).blocked[0]?.code).toBe("protected");
    expect(planKill(both, shared, map).blocked).toEqual([]);
  }
  map.set(identity(rows[4]!), owner);
  expect(planKill(both, rows, map).blocked[0]?.code).toBe("wrong-session");
});
test("recheck exact leaf identity and added descendants immediately before signaling", async () => {
  for (const [changed, code] of [
    [[...rows.slice(0, -1), { ...rows[4]!, startedAt: 999999 }], "pid-reused"],
    [[...rows, row(900006, 900005)], "confirmation-required"],
  ] as const) {
    let calls = 0;
    const term = new SafeProcessTerminator({
      sample: async () => (calls++ ? [...changed] : rows),
      dispose: async () => {},
    });
    const result = await term.killTree(
      { ...target, dryRun: false, confirmationToken: "x", force: true },
      owners,
      true,
    );
    expect(result.blocked).toEqual([{ pid: 900005, code }]);
    expect(result.killed).toEqual([]);
  }
});
test("protect host PPID chain, current process, reserved and system identities", () => {
  for (const pid of [1, 4, process.pid, 900001, 900002]) {
    expect(planKill({ ...target, pid }, rows, owners, false, { hostPid: 900002 }).blocked[0]?.code).toBe(
      "protected",
    );
  }
  for (const name of [
    "System",
    "REGISTRY",
    "csrss.exe",
    "wininit.exe",
    "services.exe",
    "lsass.exe",
    "systemd",
    "launchd",
  ]) {
    expect(planKill(target, [row(target.pid, 0, name)], owners).blocked[0]?.code).toBe("protected");
  }
});
test("preview is leaf-first and never signals; reject missing, reused or unconfirmed", async () => {
  const term = new SafeProcessTerminator({ sample: async () => rows, dispose: async () => {} });
  expect(await term.killTree(target, owners)).toEqual({
    candidates: [900005, 900004, 900003],
    identities: rows.slice(2).reverse().map(({ pid, startedAt, parentPid }) => ({ pid, startedAt, parentPid })),
    blocked: [],
    dryRun: true,
    killed: [],
  });
  expect(planKill(target, [], owners).blocked[0]?.code).toBe("not-found");
  expect(planKill({ ...target, startedAt: 0 }, rows, owners).blocked[0]?.code).toBe("pid-reused");
  expect(planKill({ ...target, startedAt: 900002 }, rows, owners, false, { toleranceMs: 1 }).blocked).toEqual(
    [],
  );
  expect(planKill({ ...target, dryRun: false, confirmationToken: "x" }, rows, owners).blocked[0]?.code).toBe(
    "confirmation-required",
  );
});
test("a protected or mismatched descendant vetoes even a forced execution", async () => {
  for (const [patch, code] of [
    [{ harness: "opencode" }, "wrong-session"],
    [{ sessionId: "other" }, "wrong-session"],
    [{ confidence: 0.59 }, "weak-attribution"],
    [{ method: "window-heuristic", confidence: 1 }, "weak-attribution"],
    [{ method: "unattributed" }, "weak-attribution"],
  ] as const) {
    const copy = new Map(owners);
    copy.set(identity(rows[4]!), { ...owner, ...patch });
    const term = new SafeProcessTerminator({ sample: async () => rows, dispose: async () => {} });
    const result = await term.killTree(
      { ...target, dryRun: false, confirmationToken: "x", force: true },
      copy,
      true,
    );
    expect(result.blocked).toEqual([{ pid: 900005, code }]);
    expect(result.killed).toEqual([]);
  }
});
test("permission denial after one leaf reports partial success and spares the parent", async () => {
  let current = rows;
  const signals: number[] = [];
  const term = new SafeProcessTerminator({ sample: async () => current, dispose: async () => {} });
  Object.assign(term, { signal: async (pid: number) => {
    signals.push(pid);
    if (pid !== 900005) throw new Error("EPERM");
    current = current.filter(r => r.pid !== pid);
  } });
  const result = await term.killTree(
    { ...target, dryRun: false, confirmationToken: "test", force: true }, owners, true,
    new Map(rows.slice(2).map(p => [identity(p), p.parentPid])),
  );
  expect(signals).toEqual([900005, 900004]);
  expect(result.killed).toEqual([900005]);
  expect(result.blocked).toEqual([{ pid: 900004, code: "permission-denied" }]);
});

test("a new sibling after planning cancels the entire preview before the first signal", async () => {
  let calls = 0, signals = 0;
  const term = new SafeProcessTerminator({
    sample: async () => calls++ ? [...rows, row(900006, 900003)] : rows,
    dispose: async () => {},
  });
  Object.assign(term, { signal: async () => { signals++; } });
  const result = await term.killTree(
    { ...target, dryRun: false, confirmationToken: "test", force: true }, owners, true,
    new Map(rows.slice(2).map(p => [identity(p), p.parentPid])),
  );
  expect(signals).toBe(0);
  expect(result.blocked).toEqual([{ pid: 900006, code: "weak-attribution" }]);
});
