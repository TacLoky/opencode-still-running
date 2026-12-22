import { expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { ProcScopeEngine, flatten } from "../src/index.js";

test.skipIf(process.platform !== "win32")("live detached listener survives parent and is reaped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "procscope-detached-"));
  const path = join(dir, "listener.json");
  const leaf = `
    const socket = Bun.listen({hostname:"127.0.0.1",port:0,socket:{data(){}}});
    setTimeout(()=>process.exit(), 20000);
    await Bun.write(${JSON.stringify(path)},JSON.stringify({pid:process.pid,port:socket.port}));
  `;
  // Hold the parent only until the first sample; EOF releases the barrier.
  const parent = `
    const p = Bun.spawn([process.execPath,"-e",${JSON.stringify(leaf)}],{
      detached:true,stdin:"ignore",stdout:"ignore",stderr:"ignore"});
    console.log(p.pid);
    p.unref();
    await Bun.stdin.text();
    process.exit(0);
  `;
  const engine = new ProcScopeEngine({ gpu: null, orphan: { softDelayMs: 150, graceMs: 300 }, killGraceMs: 100 });
  let child: Bun.Subprocess<"pipe","pipe","inherit"> | undefined;
  let pid = 0;
  const alerts: number[] = [];
  engine.onOrphan(a => alerts.push(a.pid));
  try {
    await engine.snapshot();
    const base = { version: 1, harness: "opencode", sessionId: "detached", timestamp: Date.now() } as const;
    const cwd = process.cwd(), tool = { ...base, toolId: "shell", cwd, command: dir.split("\\").at(-1)! };
    engine.ingest({ ...base, type: "session.start", cwd });
    engine.ingest({ ...tool, type: "tool.start", name: "shell", agentId: "a" });
    engine.ingest({ ...tool, type: "shell.prepare", runId: "run", startedAt: base.timestamp });
    child = Bun.spawn([process.execPath,"-e",parent], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    pid = Number(new TextDecoder().decode((await child.stdout.getReader().read()).value));
    expect(pid).toBeGreaterThan(0);
    for (let i=0; i<150 && !Bun.file(path).size; i++) await Bun.sleep(20);
    const ready = await Bun.file(path).json();
    expect(ready.pid).toBe(pid);
    const first = flatten((await engine.snapshot()).roots).find(n => n.sample.pid === child!.pid)!;
    const grand = first.children.find(n => n.sample.pid === pid)!;
    engine.ingest({ ...base, type: "shell.spawn", toolId: "shell", pid: child.pid, startedAt: first.sample.startedAt });
    await engine.snapshot();
    expect(grand.attribution).toMatchObject({ method: "pid-lineage", sessionId: base.sessionId, toolId: tool.toolId });
    expect(grand.sample.ports).toContainEqual({ address: "127.0.0.1", protocol: "tcp", port: ready.port });
    child.stdin.end();
    expect(await child.exited).toBe(0);
    engine.ingest({ ...base, type: "tool.end", toolId: tool.toolId, success: true, timestamp: Date.now() });
    await Bun.sleep(500);
    const root = (await engine.snapshot()).roots.find(n => n.sample.pid === pid)!;
    expect(root.attribution).toMatchObject({ method: "inherited-detached", sessionId: base.sessionId, toolId: tool.toolId });
    expect(root.orphan).toBe("confirmed");
    expect(alerts).toEqual([pid]);
    const target = { pid, startedAt: root.sample.startedAt, sessionId: base.sessionId };
    const preview = await engine.killTree({ ...target, dryRun: true });
    expect(preview.candidates).toEqual([pid]);
    expect(preview.confirmationToken).toBeTruthy();
    const result = await engine.killTree({ ...target, dryRun: false, confirmationToken: preview.confirmationToken! });
    expect(result.killed).toEqual([pid]);
    const check = Bun.spawnSync(["tasklist.exe", "/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
    expect(check.success).toBe(true);
    expect(check.stdout.toString()).not.toContain(`"${pid}"`);
    pid = 0;
  } finally {
    if (child && child.exitCode === null) child.kill();
    await child?.exited;
    if (pid > 0) try { process.kill(pid); } catch {}
    await engine.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
