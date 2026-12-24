import { test, expect } from "bun:test";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { WindowsCollector, NvidiaSmiProvider } from "@procscope/collector";
import { ProcScopeEngine, flatten } from "../src/index.js";

for (const shared of [false, true]) test.skipIf(process.platform !== "win32")(
  `live manual stop of disposable two-node tree, shared=${shared}`,
  async () => {
    const path = join(process.env.TEMP!, `${shared ? "mcp" : "worker"}-${crypto.randomUUID()}.json`);
    const engine = new ProcScopeEngine({
      localOpenCode: true, collector: new WindowsCollector(), hostRootPids: [process.pid], gpu: null,
    });
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "fixture.ts"), path], {
      stdin: "ignore", stdout: "pipe", stderr: "inherit",
    });
    try {
      const ready = await child.stdout.getReader().read();
      const leaf = JSON.parse(new TextDecoder().decode(ready.value)).pid;
      for (let i = 0; i < 100 && !(await Bun.file(path).exists()); i++) await Bun.sleep(20);
      expect((await Bun.file(path).json()).pid).toBe(leaf);
      const node = (await engine.snapshot()).roots.find(n => n.sample.pid === child.pid)!;
      expect(node.children.map(n => n.sample.pid)).toEqual([leaf]);
      const q = { pid: child.pid, startedAt: node.sample.startedAt, sessionId: null, force: true, dryRun: true } as const;
      expect((await engine.killTree(q)).blocked[0]?.code).toBe(shared ? "protected" : "weak-attribution");
      const request = { ...q, allowUnlinked: true, allowShared: shared };
      const plan = await engine.killTree(request);
      expect(plan.candidates).toEqual([leaf, child.pid]);
      expect(plan.confirmationToken).toBeTruthy();
      expect(child.exitCode).toBeNull();
      const result = await engine.killTree({ ...request, dryRun: false, confirmationToken: plan.confirmationToken! });
      expect(result.blocked).toEqual([]);
      expect(result.killed).toEqual([leaf, child.pid]);
      await child.exited;
    } finally {
      if (child.exitCode === null) child.kill();
      await engine.dispose();
      await unlink(path).catch(() => {});
    }
  }, 20000,
);

test.skipIf(process.platform !== "win32")(
  "live Windows: TCP, RSS, tool attribution, orphan and confirmed leaf-first kill",
  async () => {
    const path = join(process.env.TEMP!, "procscope-" + crypto.randomUUID() + ".json");
    const collector = new WindowsCollector();
    const engine = new ProcScopeEngine({
      collector,
      gpu: null,
      orphan: { softDelayMs: 150, graceMs: 300 },
      killGraceMs: 120,
    });
    let child: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
    let leaf = 0;
    const alerts: number[] = [];
    engine.onOrphan((a) => alerts.push(a.pid));
    try {
      const before = await engine.snapshot();
      const host = before.roots.find((n) => n.sample.pid === process.pid)!.sample;
      const base = { version: 1, harness: "opencode", sessionId: "live", timestamp: Date.now() } as const;
      const cwd = process.cwd();
      engine.ingest({ ...base, type: "session.start", cwd });
      engine.ingest({
        ...base,
        type: "tool.start",
        toolId: "t",
        name: "shell",
        agentId: "a",
        command: path,
        cwd,
      });
      engine.ingest({
        ...base,
        type: "shell.prepare",
        toolId: "t",
        command: path,
        runId: "live-run",
        cwd,
        startedAt: base.timestamp,
      });
      child = Bun.spawn([process.execPath, join(import.meta.dir, "fixture.ts"), path], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "inherit",
      });
      const reader = child.stdout.getReader();
      const data = await reader.read();
      const ready = JSON.parse(new TextDecoder().decode(data.value));
      leaf = ready.pid;
      for (let i = 0; i < 100 && !(await Bun.file(path).exists()); i++) await Bun.sleep(20);
      const info = await Bun.file(path).json();
      expect(info.pid).toBe(leaf);
      // Reuse this test-owned collector, not the user's service or PTY.
      const global = new ProcScopeEngine({
        localOpenCode: true,
        gpu: null,
        hostRootPids: [process.pid],
        collector: { sample: () => collector.sample(), dispose: async () => {} },
      });
      try {
        const jobs = flatten((await global.getLatestSnapshot({ harness: "opencode" })).roots);
        expect(jobs.some((n) => n.sample.pid === process.pid || n.sample.pid === collector.workerPid)).toBe(
          false,
        );
        for (const pid of [child.pid, leaf]) {
          expect(jobs.filter((n) => n.sample.pid === pid)).toHaveLength(1);
          expect(jobs.find((n) => n.sample.pid === pid)!.attribution.sessionId).toBeNull();
        }
      } finally {
        await global.dispose();
      }
      const sample = await engine.snapshot();
      const node = flatten(sample.roots).find((n) => n.sample.pid === child!.pid)!;
      expect(node.attribution).toMatchObject({
        sessionId: "live",
        agentId: "a",
        toolId: "t",
        runId: "live-run",
        method: "window-heuristic",
      });
      const weak = await engine.killTree({
        pid: child.pid,
        startedAt: node.sample.startedAt,
        sessionId: "live",
        dryRun: true,
      });
      expect(weak.blocked[0]?.code).toBe("weak-attribution");
      engine.ingest({
        ...base,
        type: "shell.spawn",
        toolId: "t",
        pid: child.pid,
        startedAt: node.sample.startedAt,
      });
      await engine.snapshot();
      const grand = node.children.find((n) => n.sample.pid === leaf)!;
      expect(grand.attribution.method).toBe("pid-lineage");
      expect(node.sample.rssBytes).toBeGreaterThan(0);
      expect(grand.sample.rssBytes).toBeGreaterThan(0);
      expect(node.sample.ports).toContainEqual({ address: "127.0.0.1", port: ready.port, protocol: "tcp" });
      expect(grand.sample.ports).toContainEqual({ address: "127.0.0.1", port: info.port, protocol: "tcp" });
      engine.ingest({ ...base, type: "tool.end", toolId: "t", success: true, timestamp: Date.now() });
      await Bun.sleep(170);
      expect(flatten((await engine.snapshot()).roots).find((n) => n.sample.pid === leaf)?.orphan).toBe(
        "suspected",
      );
      await Bun.sleep(310);
      expect((await engine.snapshot()).alerts).toHaveLength(2);
      expect((await engine.snapshot()).alerts).toHaveLength(0);
      expect(alerts).toContain(leaf);
      const target = { pid: child.pid, startedAt: node.sample.startedAt, sessionId: "live" };
      expect(
        (await engine.killTree({ ...target, pid: host.pid, startedAt: host.startedAt, dryRun: true }))
          .blocked[0]?.code,
      ).toBe("protected");
      const order = [leaf, child.pid];
      const preview = await engine.killTree({ ...target, dryRun: true });
      expect(preview.candidates).toEqual(order);
      expect(
        (
          await engine.killTree({
            ...target,
            dryRun: false,
            confirmationToken: preview.confirmationToken!,
          })
        ).killed,
      ).toEqual(order);
      await child.exited;
      expect((await collector.sample()).filter((p) => order.includes(p.pid))).toHaveLength(0);
      for (const pid of order) {
        const check = Bun.spawnSync(["tasklist.exe", "/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
        expect(check.success).toBe(true);
        expect(check.stdout.toString()).not.toContain(`"${pid}"`);
      }
      console.log(
        "Verified child/leaf",
        child.pid,
        leaf,
        "RSS",
        node.sample.rssBytes,
        grand.sample.rssBytes,
        "TCP",
        ready.port,
        info.port,
        "both exited",
      );
      leaf = 0;
    } finally {
      try {
        if (leaf) {
          const p = (await collector.sample().catch(() => [])).find(
            (r) => r.pid === leaf && r.commandLine?.includes(path),
          );
          if (p)
            try {
              process.kill(leaf, "SIGKILL");
            } catch {}
        }
        if (child) {
          if (child.exitCode === null) child.kill();
          await child.exited;
        }
      } finally {
        await engine.dispose();
        await unlink(path).catch(() => {});
      }
    }
  },
  25000,
);

test.skipIf(process.platform !== "win32")(
  "live NVIDIA: query and pmon, cache reuse",
  async () => {
    const provider = new NvidiaSmiProvider();
    try {
      const rows = await provider.sample();
      const smi = Bun.which("nvidia-smi")
        ? Bun.spawnSync(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"])
        : null;
      if (smi?.success) {
        expect(provider.available).toBe(true);
        console.log(smi.stdout.toString().trim(), "GPU process count", rows.size);
      } else expect(rows.size).toBe(0);
      expect(await provider.sample()).toBe(rows);
    } finally {
      await provider.dispose();
    }
  },
  20000,
);
