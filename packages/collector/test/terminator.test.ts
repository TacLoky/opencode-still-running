import { expect, test } from "bun:test";
import { identity, planKill, SafeProcessTerminator, type RawProcessRecord } from "../src/index.js";
import type { AttributionInfo } from "@procscope/protocol";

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
