import { test, expect } from "bun:test";
import { parseAgentRoots, parseAgentPs, WindowsCollector } from "../src/index.js";

test.skipIf(process.platform !== "win32")("stuck worker stdout cannot wedge the sample queue", async () => {
  const collector = new WindowsCollector({}, 50);
  const w = collector["worker"];
  w.lines.next = () => new Promise(() => {});
  try {
    await expect(collector.sample()).rejects.toThrow("timed out");
    expect(collector["pending"]).toBeUndefined();
    expect(w.child.exitCode !== null || w.child.killed || w.child.signalCode !== null).toBe(true);
  } finally {
    await collector.dispose();
  }
}, 5000);

test("fixture discovery matches executable basenames, not arguments, self or workers", () => {
  expect(
    parseAgentPs(
      "  900001 /opt/Opencode\n900002 /opt/language_server_linux_x64\n900003 /Applications/Antigravity.app/Contents/MacOS/language_server_macos_arm64\n900004 /bin/bash codex",
    ),
  ).toEqual([
    { pid: 900001, harness: "opencode" },
    { pid: 900002, harness: "antigravity" },
    { pid: 900003, harness: "antigravity" },
  ]);
  expect(
    parseAgentRoots(
      [
        { pid: process.pid, name: "agy.exe" },
        { pid: 10, name: "opencode.exe" },
        { pid: 11, name: "codex.exe" },
        { pid: 12, name: "language_server_windows_x64.exe" },
      ],
      10,
    ),
  ).toEqual([
    { pid: 11, harness: "codex" },
    { pid: 12, harness: "antigravity" },
  ]);
});

test.skipIf(process.platform !== "win32")(
  "worker restarts after unexpected exit but not after disposal",
  async () => {
    const c = new WindowsCollector();
    try {
      const w = c["worker"];
      w.child.kill();
      await w.exited;
      const [rows, roots] = await Promise.all([c.sample(), c.discoverAgentRoots()]);
      expect(rows.some((p) => p.pid === process.pid)).toBe(true);
      expect(roots.some((p) => p.pid === process.pid || p.pid === c["worker"].child.pid)).toBe(false);
      expect(c["retries"]).toBe(1);
    } finally {
      await c.dispose();
    }
    await expect(c.sample()).rejects.toThrow("disposed");
    expect(c["retries"]).toBe(1);
  },
  15000,
);
