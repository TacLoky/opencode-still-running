import { expect, test } from "bun:test";
import {
  closed,
  detail,
  elapsed,
  initial,
  key,
  reason,
  result,
  row,
  select,
  trees,
  truncate,
} from "../src/overlay-state.js";
import type { AttributedProcessNode as Node, ProcScopeSnapshot } from "../src/rpc.js";
import { aggregateMetrics } from "@procscope/protocol";
const make = (pid: number, sessionId: string | null, ended: boolean): Node => ({
  sample: {
    pid,
    parentPid: null,
    startedAt: 10,
    timestamp: 20,
    name: "worker",
    cpuPercent: 1,
    rssBytes: 1048576,
    gpu: [{ deviceId: "0", utilizationPercent: null, memoryBytes: 2097152 }],
    ports: [{ address: "::1", protocol: "tcp", port: 1234 }],
    io: null,
  },
  attribution: {
    sessionId,
    sessionTitle: "Build",
    sessionClosedAt: ended ? 20 : null,
    sessionClosedReason: ended ? "tab-closed" : null,
    method: "pid-lineage",
    confidence: 1,
    harness: "opencode",
    toolName: null,
    toolId: null,
    agentId: null,
    runId: null,
    command: "run",
  },
  orphan: ended ? "confirmed" : "active",
  children: [],
});
const a = make(10, "a", true),
  b = make(11, "b", false),
  c = make(12, "c", true);
test("global forest preserves anonymous and mixed branches, descendants and metrics", () => {
  const host = make(1, null, false);
  host.children = [{ ...a, children: [make(14, "a", true), b] }, c];
  const snapshot: ProcScopeSnapshot = {
    roots: [host],
    alerts: [],
    timestamp: 30,
    totals: aggregateMetrics([]),
  };
  const roots = trees(snapshot);
  expect(roots.map((n) => n.sample.pid)).toEqual([1]);
  expect(roots[0]!.children.filter(closed)).toHaveLength(2);
  const text = row(roots[0]!.children[0]!, 3020);
  for (const word of ["已关闭残留", "Build", "Tab已关闭", "3s", "PID 10 +2", "RAM 3MiB", "VRAM 6MiB", "1234"])
    expect(text).toContain(word);
  expect(detail(roots[0]!)).toContain("  14 worker");
  expect(truncate("ab\x1bc")).toBe("ab c");
  expect(elapsed(61200)).toBe("1m1s");
  expect(reason("interrupted:user")).toBe("已中断·user");
});
test("selection follows identity and clamps when rows disappear", () => {
  const list = [a, b, c];
  let v = key(initial(), list, "j").view;
  expect(v.index).toBe(1);
  expect(key(v, list, "down").view.index).toBe(1);
  expect(select(v, [c, a]).index).toBe(0);
  expect(select(v, []).index).toBe(0);
  v = key(v, list, "tab").view;
  expect(v.all).toBe(true);
  expect(v.index).toBe(0);
  expect(key(v, list, "1").view.all).toBe(false);
  expect(key(v, list, "r").action).toBe("refresh");
  expect(key(v, list, "q").action).toBe("close");
  expect(key(initial(), [b], "enter").request).toBeUndefined();
});
test("preview binds target, mode and token; navigation cannot retarget a confirmation", () => {
  for (const k of ["enter", "x", "f"]) {
    const preview = key(initial(), [a, c], k);
    const request = preview.request!;
    expect(request).toEqual({ pid: 10, sessionId: "a", startedAt: 10, force: k === "f", dryRun: true });
    const response = {
      dryRun: true,
      candidates: [10],
      identities: [{ pid: 10, startedAt: 10, parentPid: null }],
      confirmationToken: "one",
      blocked: [],
      killed: [],
    };
    const pending = result(preview.view, request, response, "Build", false, a);
    expect(pending.pending?.pids).toEqual([10]);
    expect(key(pending, [a, c], "j").view.index).toBe(0);
    expect(key(pending, [c], "enter").request).toBeUndefined();
    for (const cancel of ["escape", "n"]) {
      const v = key(pending, [a], cancel);
      expect(v.action).toBeUndefined();
      expect(v.view.pending).toBeUndefined();
      expect(key(v.view, [a], "escape").action).toBe("close");
    }
    for (const confirm of ["y", "enter"]) {
      const exec = key(pending, [a], confirm);
      expect(exec.request).toEqual({ ...request, dryRun: false, confirmationToken: "one" });
      expect(exec.view.pending).toBeUndefined();
      expect(
        result(
          exec.view,
          exec.request!,
          { dryRun: false, candidates: [10], killed: [10], blocked: [] },
          "Build",
        ).message,
      ).toContain("已终止PID 10");
    }
    const blocked = result(
      preview.view,
      request,
      { ...response, blocked: [{ pid: 14, code: "protected" }] },
      "Build",
    );
    expect(blocked.message).toContain("14: 受保护的进程");
    expect(key(blocked, [a], "y").request).toBeUndefined();
  }
});
