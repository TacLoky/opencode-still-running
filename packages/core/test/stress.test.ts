import { expect, test } from "bun:test";
import { LogTailBuffer, ProcScopeEngine, RingTimeSeriesStore, flatten } from "../src/index.js";

test("concurrent harnesses isolate descendants, totals, history and kill scopes", async () => {
  const groups = (["opencode", "antigravity", "codex"] as const).map((harness, i) => ({
    harness, sessionId: `session-${i}`, pid: 810001 + 2 * i, rssBytes: (i + 1) * 100,
  }));
  const rows = Array.from({ length: 7 }, (_, i) => ({
    pid: 810000 + i, parentPid: !i ? null : i % 2 ? 810000 : 809999 + i,
    timestamp: 200, startedAt: 100 + i, name: "worker", rssBytes: Math.ceil(i / 2) * 100,
    ports: [], gpu: null, io: null, cpuPercent: i,
  }));
  const engine = new ProcScopeEngine({
    hostRootPids: [810000], gpu: null, tokenTtlMs: 50,
    collector: { async sample() { return rows; }, async dispose() {} },
  });
  try {
    await Promise.all(groups.map(async ({ harness, sessionId, pid }) => {
      const base = { version: 1, timestamp: 100, harness, sessionId } as const;
      engine.ingest({ ...base, type: "session.start", cwd: "." });
      await Promise.resolve();
      engine.ingest({ ...base, type: "tool.start", toolId: "same", name: "shell", agentId: "a" });
      engine.ingest({ ...base, type: "shell.spawn", toolId: "same", pid, startedAt: pid - 810000 + 100 });
    }));
    const snapshot = await engine.snapshot();
    await Promise.all(groups.map(async ({ harness, sessionId, pid, rssBytes }, i) => {
      for (const q of [{ harness }, { sessionId }, { harness, sessionId }]) {
        const s = await engine.getLatestSnapshot(q);
        expect(flatten(s.roots).map(n => n.sample.pid)).toEqual([pid, pid + 1]);
        expect(engine.history(q).points.map(p => p.rssBytes)).toEqual([2 * rssBytes]);
      }
      const wrong = groups[(i + 1) % groups.length]!.sessionId;
      expect((await engine.getLatestSnapshot({ harness, sessionId: wrong })).roots).toEqual([]);
      expect(engine.history({ harness, sessionId: wrong }).points).toEqual([]);
    }));
    const target = { pid: 810001, startedAt: 101, sessionId: "session-0" };
    const denied = await engine.killTree({ ...target, sessionId: "session-1", dryRun: true });
    expect(denied.blocked[0]?.code).toBe("wrong-session");
    expect(denied.confirmationToken).toBeUndefined();
    for (const expired of [false, true]) {
      const preview = await engine.killTree({ ...target, dryRun: true });
      expect(preview.confirmationToken).toBeTruthy();
      if (expired) await Bun.sleep(65);
      const req = { ...target, dryRun: false, confirmationToken: preview.confirmationToken! } as const;
      for (const force of [!expired, false]) {
        const result = await engine.killTree({ ...req, force });
        expect(result.blocked[0]?.code).toBe("confirmation-required");
        expect(result.killed).toEqual([]);
      }
    }
    const store = new RingTimeSeriesStore(17);
    for (let timestamp = 0; timestamp < 1000; timestamp++) store.append({ ...snapshot, timestamp });
    for (const { harness, rssBytes } of groups) {
      const points = store.query({ harness }).points;
      expect(points).toHaveLength(17);
      expect(points[0]?.timestamp).toBe(983);
      expect(points.at(-1)).toMatchObject({ timestamp: 999, rssBytes: rssBytes * 2 });
    }
  } finally { await engine.dispose(); }
});

test("5000 log lines evict old PIDs and respect both capacities", () => {
  const logs = new LogTailBuffer(7, 53);
  for (let i = 0; i < 5000; i++)
    logs.append("s", { pid: i < 4990 ? i + 2 : 1, timestamp: i, stream: "stdout", text: String(i) });
  const q = { sessionId: "s", limit: 10000 };
  expect(logs.query(q).lines).toHaveLength(50);
  expect(logs.query(q).lines[0]?.timestamp).toBe(4947);
  expect(logs.query({ ...q, pid: 1 }).lines).toHaveLength(7);
  expect(logs.query({ ...q, pid: 2 }).lines).toHaveLength(0);
});
