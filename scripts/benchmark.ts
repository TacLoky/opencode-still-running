import { createPlatformCollector, NvidiaSmiProvider, WindowsCollector } from "@procscope/collector";
import { ProcScopeEngine } from "@procscope/core";

const round = (x: number) => +x.toFixed(3);
function stats(values: number[]) {
  const a = values.map(round).sort((x, y) => x - y);
  const percentile = (p: number) => a[Math.ceil(p * a.length) - 1];
  return { n: a.length, min: a[0], p50: percentile(0.5), p95: percentile(0.95), max: a.at(-1) };
}
async function synthetic() {
  const rows = Array.from({ length: 500 }, (_, i) => ({
    pid: 800000 + i,
    parentPid: i ? 800000 + Math.floor((i - 1) / 4) : null,
    startedAt: i + 1,
    timestamp: 501,
    name: "worker",
    cpuPercent: 1,
    rssBytes: 1024,
    ports: [],
    io: null,
    gpu: null,
  }));
  const engine = new ProcScopeEngine({
    hostRootPids: [800000],
    gpu: null,
    collector: {
      async sample() {
        return rows;
      },
      async dispose() {},
    },
  });
  const query = { harness: "opencode", sessionId: "bench" } as const;
  try {
    for (const p of rows.slice(1, 5))
      engine.ingest({
        ...query,
        type: "shell.spawn",
        version: 1,
        timestamp: 501,
        toolId: String(p.pid),
        pid: p.pid,
        startedAt: p.startedAt,
      });
    const tabs = { tabsEnabled: true, observer: "bench-window" };
    engine.syncOpenTabs({ ...tabs, sequence: 1, openSessionIds: ["bench", "other"] });
    if (engine.syncOpenTabs({ ...tabs, sequence: 2, openSessionIds: [] }).closedSessionCount)
      throw Error("Empty inventory must not close a session");
    engine.syncOpenTabs({ ...tabs, sequence: 3, openSessionIds: ["other"], closedSessionIds: ["bench"] });
    const ms = [];
    for (let i = -5; i < 100; i++) {
      const t = performance.now();
      await engine.snapshot();
      const filtered = await engine.getLatestSnapshot({ ...query, closedSessionsOnly: true });
      if (filtered.totals.processCount !== 499) throw Error("Synthetic attribution mismatch");
      if (i >= 0) ms.push(performance.now() - t);
    }
    return stats(ms);
  } finally {
    await engine.dispose();
  }
}

const collector = createPlatformCollector();
const gpu = new NvidiaSmiProvider();
const collectorMs: number[] = [],
  ticks: number[] = [];
const engine = new ProcScopeEngine({
  gpu,
  collector: {
    async sample() {
      const t = performance.now();
      const rows = await collector.sample();
      collectorMs.push(performance.now() - t);
      return rows;
    },
    dispose: () => collector.dispose(),
  },
});
try {
  for (let i = 0; i < 3; i++) await engine.snapshot();
  collectorMs.length = 0;
  const pid = collector instanceof WindowsCollector ? collector.workerPid : undefined;
  const cpu = process.cpuUsage(),
    start = performance.now();
  for (let i = 0; i < 20; i++) {
    const t = performance.now();
    await engine.snapshot();
    ticks.push(performance.now() - t);
    await Bun.sleep(Math.max(0, (i < 15 ? 1500 : 5000) - (performance.now() - t)));
  }
  const elapsed = performance.now() - start,
    used = process.cpuUsage(cpu);
  let workerRssMiB: number | null = null;
  if (pid && collector instanceof WindowsCollector) {
    if (pid !== collector.workerPid) throw Error("Worker restarted");
    const result = Bun.spawnSync(
      [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-Process -Id ${pid}).WorkingSet64`,
      ],
      { timeout: 5000 },
    );
    if (!result.success || !(Number(result.stdout) > 0)) throw Error("Worker RSS unavailable");
    workerRssMiB = round(Number(result.stdout) / 1048576);
  }
  console.log(
    JSON.stringify({
      platform: process.platform,
      warmup: 3,
      active: 15,
      idle: 5,
      elapsedMs: round(elapsed),
      collectorMs: stats(collectorMs),
      tickWithGpuMs: stats(ticks),
      activeMs: stats(ticks.slice(0, 15)),
      idleMs: stats(ticks.slice(15)),
      workerPid: pid,
      workerRssMiB,
      selfCpuPercent: round((used.user + used.system) / (10 * elapsed)),
      synthetic500Ms: await synthetic(),
    }),
  );
} finally {
  await engine.dispose();
}
