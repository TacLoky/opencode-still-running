import { expect, test } from "bun:test";
import type { AttributedProcessNode as Node } from "@procscope/protocol";
import { confirm, entries, preview, removed, response, restriction, reviewed, summary, tabState } from "../src/gui-state.js";
import { category, initial, risk, status, key, ordered, identity } from "../src/overlay-state.js";
import { serviceName, origin } from "../src/gui-state.js";
import { english, plots } from "../src/presentation.js";

test("time bins retain real gaps and zero observations in both languages", () => {
  expect(english("zh-Hans")).toBe(false);
  expect(english("en-US")).toBe(true);
  const data = {
    until: 60000,
    points: [0, 1000, 60000].map(timestamp => ({
      timestamp, cpu: timestamp ? 10 : 0, rss: 1048576, read: 0, write: null, gpu: null, vram: null,
    })),
  };
  expect(plots(data, 1, 4, true)).toEqual([
    "CPU █··█  10.00%", "RSS █··█  1.00MiB", "GPU No data", "VRAM No data",
    "Read ▁··▁  0.00MiB/s", "Write No data",
  ]);
  expect(plots(data, 1, 4, false)).toContain("GPU：无数据");
});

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

test("flat resource rankings ignore folds, put missing metrics last and cycle in the TUI", () => {
  const nodes = [20,21,22,23,24,25].map(pid => worker(pid, "s"));
  const root = nodes[0]!;
  root.children = nodes.slice(1).reverse();
  for (const [i, n] of nodes.entries()) {
    n.sample.cpuPercent = [0,30,30,30,0,0][i]!;
    n.sample.rssBytes = [0,10,20,20,100,0][i]!;
  }
  nodes[4]!.sample.cpuAvailable = false;
  nodes[5]!.sample.rssAvailable = false;
  const folded = new Set([identity(root)]);
  expect(entries([root], "all", folded)).toHaveLength(1);
  let view = { ...initial(), all: true };
  for (const [sort, expected] of [["cpu",[22,23,21,20,25,24]],["rss",[24,22,23,21,20,25]],["tree",[20,25,24,23,22,21]]] as const) {
    view = key(view, [root, ...root.children], "s").view;
    expect(view.sort).toBe(sort);
    expect(ordered(view, [root, ...root.children]).map(n => n.sample.pid)).toEqual([...expected]);
    if (sort === "tree") continue;
    const list = entries([root], "all", folded, sort);
    expect(list.map(r => r.node.sample.pid)).toEqual([...expected]);
    expect(list.every(r => r.depth === 0)).toBe(true);
  }
});

test("shared service labels never expose paths, arguments, user names or arbitrary tokens", () => {
  const n = worker(30, "s");
  n.attribution.sessionId = null;
  for (const [cmd, name] of [
    ["node /mcp/context-mode/server.mjs", "context-mode"],
    ["node /mcp/premiere-pro-mcp/dist/index.js", "premiere-pro-mcp"],
    ["node /mcp/rea-agents/scripts/rea.mjs", "rea"],
    ["node /editor/tsserver.js", "tsserver"],
  ] as const) {
    n.sample.commandLine = cmd;
    expect(serviceName(n)).toBe(name);
    expect(origin(n)).toBe("共享服务 · " + name);
    expect(origin(n, true)).toBe("Shared · " + name);
  }
  n.sample.name = "pythonw.exe";
  n.sample.commandLine = "pythonw /mcp/launch-silent.pyw";
  const child = worker(31, "s");
  child.sample.commandLine = "node /mcp/context-mode/bin/index.js";
  n.children = [child];
  expect(serviceName(n)).toBe("context-mode");
  n.children = [];
  n.sample.commandLine = "node /home/rea/mcp/private-package/index.js --token=tsserver https://example.invalid/rea?key=secret";
  expect(serviceName(n)).toBeUndefined();
  expect(origin(n)).toBe("共享服务（跨对话）");
});

test("post-tool and closed leftovers, shared descendants and core veto", () => {
  const job = worker(21, "a"), closed = worker(22, "b", true), active = worker(23, "c");
  const anon = worker(24, "d"), shared = worker(25, "e"), core = worker(4, "f");
  anon.attribution.sessionId = shared.attribution.sessionId = null;
  shared.sample.commandLine = "node language-server";
  anon.children.push(shared);
  job.orphan = "suspected";
  expect(category(job)).toBe("running");
  job.orphan = "confirmed";
  const roots = [job, closed, active, anon, core];
  expect(entries(roots).map(({ node }) => category(node))).toEqual([
    "leftover", "leftover", "running", "unlinked", "shared", "protected",
  ]);
  expect(entries(roots, "closed").map(({ node }) => status(node))).toEqual(["任务残留", "已关闭残留"]);
  expect(summary(roots)).toMatchObject({ total: 6, trees: 5, count: 2, shared: 1, unlinked: 1 });
  expect(risk(anon)).toBe("shared");
  expect(preview(anon, true)).toMatchObject({ sessionId: null, allowShared: true, allowUnlinked: true });
  anon.children.push(active);
  expect(restriction(anon)).toContain("已知对话");
  anon.children.push(core);
  expect(restriction(anon)).toContain("宿主受保护");
});

test("footer counts processes globally, not sessions or roots", () => {
  const a = worker(11, "a"),
    b = worker(12, "b", true);
  a.children.push(worker(13, "a"));
  b.children.push(worker(14, "b", true));
  const roots = [a, b, worker(5, "c")];
  expect(summary(roots)).toMatchObject({
    total: 5,
    cpu: "6.3%",
    rss: "2.5MiB",
    warning: "⚠ 残留2个进程",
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
  expect(removed([a, b], [a], ["a"])).toEqual(["b"]);
  const draft = { id: "new", server: "local", kind: "draft", title: "New" };
  expect(removed([a, b], [draft], [])).toEqual(["a", "b"]);
  expect(removed([a], [draft], ["a"])).toBeUndefined();
  expect(removed([a], [{ ...a, sessionId: "b" }], ["b"])).toBeUndefined();
  expect(removed([a, { ...a, id: "second" }], [a], ["a"])).toBeUndefined();
});

test("a preview cannot authorize recycled, reparented, duplicate, partial or differently owned descendants", () => {
  const root = worker(45, "s"), child = worker(46, "s"), leaf = worker(47, "s");
  child.sample.parentPid = 45;
  leaf.sample.parentPid = 46;
  root.children = [child];
  child.children = [leaf];
  const ids = [leaf, child, root].map(({ sample: { pid, parentPid, startedAt } }) => ({ pid, parentPid, startedAt }));
  const reply = { dryRun: true, candidates: [47, 46, 45], confirmationToken: "t", blocked: [], killed: [] };
  const [a, b, c] = [ids[0]!, ids[1]!, ids[2]!];
  for (const identities of [[{ ...a, startedAt: 13 }, b, c], [{ ...a, parentPid: 45 }, b, c],
    [a, a, c], [b, c], [b, a, c], [a, b, c, c], []]) {
    expect(reviewed(root, false, { ...reply, identities, candidates: identities.map(p => p.pid) }).pending).toBeUndefined();
  }
  expect(reviewed(root, false, reply).pending).toBeUndefined();
  const ok = { ...reply, identities: ids };
  const pending = reviewed(root, false, ok);
  expect(confirm(pending, root)?.dryRun).toBe(false);
  leaf.sample.startedAt++;
  expect(confirm(pending, root)).toBeUndefined();
  leaf.sample.startedAt--;
  leaf.attribution.sessionId = "other";
  expect(reviewed(root, false, ok).pending).toBeUndefined();
  expect(confirm(pending, root)).toBeUndefined();
  leaf.attribution.sessionId = "s";
  leaf.attribution.confidence = 0.7;
  expect(reviewed(root, false, ok).pending).toBeUndefined();
  expect(confirm(pending, root)).toBeUndefined();
});

test("both termination modes require a matching, unblocked preview and explicit confirm", () => {
  const node = worker(45, "s");
  const reply = { dryRun: true, candidates: [45], identities: [{ pid: 45, startedAt: 12, parentPid: null }], confirmationToken: "one", killed: [], blocked: [] };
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
