import { expect, test } from "bun:test";
import {
  delta,
  parseWindows,
  parsePs,
  parseLsof,
  parseIo,
  parseSockets,
  parseStat,
  parseStatus,
  parseTokens,
  parseCompute,
  parsePmon,
  mergeGpu,
} from "../src/index.js";
import { scope } from "../src/platform/unix.js";

test("Windows NDJSON rates normalize CPU and handle reset, reuse and missed port tables", () => {
  const row = {
    pid: 10,
    parentPid: 1,
    name: "bun.exe",
    commandLine: "bun test",
    timestamp: 1000,
    startedAt: 500,
    cpuMs: 500,
    read: 1024,
    write: 50,
    rssBytes: 5000,
    ports: [],
  };
  const previous = new Map();
  const read = (p: typeof row, complete = true) =>
    parseWindows(JSON.stringify({ rows: [p], cores: 8, complete }), previous)[0]!;
  expect(read(row).cpuPercent).toBe(0);
  const next = { ...row, timestamp: 1500, cpuMs: 1500, read: 2048, write: 256 };
  expect(read(next)).toMatchObject({
    cpuPercent: 25,
    io: { readBytesPerSec: 2048, writeBytesPerSec: 412 },
    ports: [],
  });
  expect(read({ ...next, startedAt: 1200, timestamp: 2000, cpuMs: 2000 }, false)).toMatchObject({
    cpuPercent: 0,
    ports: null,
  });
  expect(delta({ ...row, timestamp: 2000 }, next).io?.readBytesPerSec).toBe(0);
  expect(delta({ ...row, write: null }, row).io).toBeNull();
  expect(delta(next, next).cpuPercent).toBe(0);
});
test("Linux stat handles spaces and right parentheses; status and io use physical byte counters", () => {
  expect(
    parseStat(
      "124 (shell (x) ) S 42 124 4 0 -1 4194304 355 0 0 0 125 25 0 0 20 0 2 0 12345 991232 228",
      100000,
    ),
  ).toEqual({ pid: 124, name: "shell (x) ", parentPid: 42, startedAt: 223450, cpuMs: 1500 });
  expect(() => parseStat("bad", 0)).toThrow();
  expect(parseStatus("Name:\tbash\nVmSize:\t  8192 kB\nVmRSS:\t  1536 kB\n")).toBe(1572864);
  expect(parseIo("rchar: 90\nread_bytes: 4096\nwrite_bytes: 8192\ncancelled_write_bytes: 2")).toEqual({
    read: 4096,
    write: 8192,
  });
  expect(parseIo("")).toEqual({ read: null, write: null });
});
test("only allowlisted token values are decoded, including final unterminated entry", () => {
  expect(
    parseTokens(
      Buffer.from("SECRET=abc\0XPROCSCOPE_RUN_ID=skip\0PROCSCOPE_RUN_ID=r=2\0PROCSCOPE_HARNESS=generic"),
    ),
  ).toEqual({ runId: "r=2", harness: "generic" });
  expect(parseTokens(Buffer.from("KEY=PROCSCOPE_RUN_ID=x\0"))).toEqual({});
});
test("proc net inode joins TCP listeners and unconnected UDP v4/v6 only", () => {
  const line =
    "  0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000  0 123456 1";
  expect([...parseSockets(line + "\n" + line.replace("0A", "01").replace("123456", "222"), "tcp")]).toEqual(
    [["123456", { protocol: "tcp", address: "127.0.0.1", port: 8080 }]],
  );
  const udp = line.replace("0100007F", "00000000000000000000000001000000").replace("0A", "07");
  expect(parseSockets(udp, "udp").get("123456")).toEqual({
    protocol: "udp",
    address: "0:0:0:0:0:0:0:1",
    port: 8080,
  });
});
test("Darwin ps and lsof machine fields preserve arguments, wildcards and IPv6", () => {
  const [p] = parsePs(
    "  123   1 Fri Dec  4 10:03:22 2026   5.5   2048 /usr/local/bin/bun run hello world\nbad",
    100,
  );
  expect(p).toMatchObject({
    pid: 123,
    parentPid: 1,
    cpuPercent: 5.5,
    rssBytes: 2097152,
    name: "bun",
    commandLine: "/usr/local/bin/bun run hello world",
  });
  const ports = parseLsof(
    "p123\nPTCP\nn[::1]:8912\nPUDP\nn*:5353\np567\nPTCP\nn127.0.0.1:20->127.0.0.1:456",
  );
  expect(ports.get(123)).toEqual([
    { protocol: "tcp", address: "::1", port: 8912 },
    { protocol: "udp", address: "*", port: 5353 },
  ]);
  expect(ports.has(567)).toBe(false);
});
test("Unix scope preserves ancestors and detached children but not siblings or reused PIDs", () => {
  const r = (pid: number, parentPid: number, startedAt = pid) => ({ pid, parentPid, startedAt });
  const prev = new Set<string>();
  expect(scope([r(10, 1), r(11, 10), r(12, 10), r(13, 11)], [11], prev).map((p) => p.pid)).toEqual([
    10, 11, 13,
  ]);
  expect(scope([r(13, 1), r(14, 13)], [11], prev)).toHaveLength(2);
  expect(scope([r(13, 1, 22)], [11], prev)).toHaveLength(0);
});
test("GPU UUID merge preserves compute memory, graphics, unknowns and separate GPUs", () => {
  const compute = parseCompute("42, GPU-a, 1024\n42,GPU-b,[N/A]\n-,-,-");
  const pmon = parsePmon(
    `# gpu pid type sm mem enc dec jpg ofa fb ccpm command
# Idx # C/G % % % % % % MB MB name
0 42 C+G 90 30 - - - - 1000 0 python
0 42 C+G 90 30 - - - - 1000 0 python
1 42 C - - - - - - 128 0 other
1 55 G - - - - - - - - compositor
0 - - - - - - - - - - -`,
    new Map([
      ["0", "GPU-a"],
      ["1", "GPU-b"],
    ]),
  );
  const result = mergeGpu(compute, pmon);
  expect(result.get(42)).toEqual([
    { deviceId: "GPU-a", memoryBytes: 1073741824, utilizationPercent: 90 },
    { deviceId: "GPU-b", memoryBytes: 134217728, utilizationPercent: null },
  ]);
  expect(result.get(55)).toEqual([{ deviceId: "GPU-b", memoryBytes: null, utilizationPercent: null }]);
  expect(mergeGpu(parsePmon("Not Supported"), parseCompute("No running processes found"))).toHaveLength(0);
});
