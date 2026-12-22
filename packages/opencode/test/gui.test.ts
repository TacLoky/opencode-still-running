import { expect, test } from "bun:test";
import type { AttributedProcessNode as Node } from "@procscope/protocol";
import { confirm, preview, removed, response, reviewed, summary, tabState } from "../src/gui-state.js";
import { initial } from "../src/overlay-state.js";

function worker(pid: number, sessionId: string, closed = false): Node {
  return {
    sample: {
      pid,
      startedAt: 12,
      timestamp: 20,
      name: "worker",
      parentPid: null,
      cpuPercent: 1.25,
      rssBytes: 524288,
      io: null,
      gpu: null,
      ports: null,
    },
    attribution: {
      sessionId,
      sessionTitle: "Build",
      sessionClosedAt: closed ? 15 : null,
      sessionClosedReason: closed ? "tab-closed" : null,
      method: "pid-lineage",
      harness: "opencode",
      confidence: 1,
      agentId: null,
      toolId: null,
      toolName: null,
      command: null,
      runId: null,
    },
    orphan: closed ? "confirmed" : "active",
    children: [],
  };
}

test("footer counts processes globally, not sessions or roots", () => {
  const a = worker(1, "a"),
    b = worker(2, "b", true);
  a.children.push(worker(3, "a"));
  b.children.push(worker(4, "b", true));
  const roots = [a, b, worker(5, "c")];
  expect(summary(roots)).toMatchObject({
    total: 5,
    cpu: "6.3%",
    rss: "2.5MiB",
    warning: "⚠ 已关闭对话残留2个进程",
    trees: 3,
  });
  expect(summary([])).toMatchObject({ total: 0, cpu: "0.0%", rss: "0.0MiB", warning: "" });
});

test("sync ignores drafts and sessions on other servers", () => {
  expect(
    tabState(
      [
        { id: "1", server: "local", title: "New" },
        { id: "2", server: "remote", sessionId: "r", title: "Remote" },
        { id: "3", server: "local", sessionId: "s", title: "Build" },
      ],
      "local",
      "s",
    ),
  ).toEqual({
    openSessionIds: ["s"],
    activeSessionId: "s",
    tabsEnabled: true,
    sessionTitles: { s: "Build" },
  });
});

test("missing, empty or inconsistent tab views cannot close sessions", () => {
  const [a, b] = ["a", "b"].map((id) => ({ id, server: "local", sessionId: id, title: id })) as [Tab, Tab];
  type Tab = Parameters<typeof removed>[0][number];
  expect(removed([a, b], [], [])).toBeUndefined();
  expect(removed([a, b], [a], ["a", "b"])).toBeUndefined();
  expect(removed([a, b], [b, a], ["a", "b"])).toBeUndefined();
  expect(removed([a, b], [a], ["a"])).toBe("b");
});

test("both termination modes require a matching, unblocked preview and explicit confirm", () => {
  const node = worker(45, "s");
  const reply = { dryRun: true, candidates: [45], confirmationToken: "one", killed: [], blocked: [] };
  for (const force of [true, false]) {
    expect(preview(node, force)).toEqual({ pid: 45, startedAt: 12, sessionId: "s", force, dryRun: true });
    const view = reviewed(node, force, reply);
    expect(confirm(view, node)).toEqual({ ...preview(node, force), dryRun: false, confirmationToken: "one" });
    expect(confirm(initial(), node)).toBeUndefined();
    expect(confirm(view, undefined)).toBeUndefined();
    expect(confirm(view, worker(45, "other"))).toBeUndefined();
    expect(confirm(view, { ...node, sample: { ...node.sample, startedAt: 13 } })).toBeUndefined();
    expect(confirm(reviewed(node, force, { ...reply, confirmationToken: null }), node)).toBeUndefined();
    expect(
      confirm(reviewed(node, force, { ...reply, blocked: [{ pid: 45, code: "protected" }] }), node),
    ).toBeUndefined();
  }
});

test("RPC failures never expose raw payloads or treat absent JSON as success", async () => {
  const ok = (json: unknown) => Promise.resolve({ ok: true, status: 200, json });
  const tabResult = { closedSessionCount: 2, confirmedOrphanCount: 1 };
  expect(await response("syncTabs", ok({ output: tabResult }))).toEqual(tabResult);
  expect(await response("logs", ok({ output: { lines: [], nextCursor: null } }))).toEqual({
    lines: [],
    nextCursor: null,
  });
  for (const json of [
    null,
    {},
    { error: "sensitive" },
    { output: null },
    { output: { roots: null } },
    { output: tabResult, error: "sensitive" },
  ]) {
    await expect(response("snapshot", ok(json))).rejects.toThrow(/服务/);
  }
  await expect(response("killTree", ok({ output: { dryRun: true } }))).rejects.toThrow("服务数据格式错误");
  await expect(response("snapshot", Promise.reject(new Error("secret")))).rejects.toThrow(
    "无法连接Still Running?后台服务",
  );
  await expect(response("snapshot", Promise.resolve({ ok: false, status: 503 }))).rejects.toThrow(
    "请求失败（503）",
  );
  await expect(response("snapshot", Promise.resolve({ ok: true, status: 200 }))).rejects.toThrow(
    "服务返回异常",
  );
});
