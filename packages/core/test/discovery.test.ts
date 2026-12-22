import { test, expect } from "bun:test";
import { ProcScopeEngine, flatten } from "../src/index.js";
test("dynamic roots tag descendants without granting kill permission", async () => {
  const sample = {
    pid: 91234,
    startedAt: 42,
    timestamp: 43,
    parentPid: null,
    name: "agent",
    cpuPercent: 0,
    rssBytes: 1,
    io: null,
    ports: [],
    gpu: null,
  };
  const child = { ...sample, pid: 91235, parentPid: sample.pid };
  const engine = new ProcScopeEngine({
    gpu: null,
    autoDiscoverAgents: true,
    collector: {
      async discoverAgentRoots() {
        return [{ pid: sample.pid, harness: "codex" }];
      },
      async sample() {
        return [sample, child];
      },
      async dispose() {},
    },
  });
  try {
    const nodes = flatten((await engine.snapshot()).roots);
    expect(nodes.map((n) => n.attribution.harness)).toEqual(["codex", "codex"]);
    expect(nodes[1]!.attribution.confidence).toBeLessThan(0.6);
    expect(nodes[1]!.attribution.sessionId).toBeNull();
    expect(engine.history({ harness: "codex" }).points[0]?.processCount).toBe(2);
    expect(
      (await engine.killTree({ sessionId: "fake", pid: child.pid, startedAt: 42, dryRun: true })).blocked,
    ).toContainEqual({ pid: child.pid, code: "weak-attribution" });
    engine.setHostRoots([{ pid: sample.pid, harness: "antigravity" }]);
    expect(flatten((await engine.snapshot()).roots)[1]!.attribution.harness).toBe("antigravity");
  } finally {
    await engine.dispose();
  }
});
