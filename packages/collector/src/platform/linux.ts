import { parseAgentPs } from "../discovery.js";
import { readdir, readFile, readlink } from "node:fs/promises";
import { cpus } from "node:os";
import type { ListeningPort } from "@procscope/protocol";
import {
  delta,
  identity,
  type Counters,
  type CollectorOptions,
  type OsCollector,
  type RawProcessRecord,
} from "../types.js";
import { scope, output } from "./unix.js";

export function parseStat(line: string, bootMs: number, hz = 100) {
  const end = line.lastIndexOf(")");
  const fields = line
    .slice(end + 1)
    .trim()
    .split(/\s+/);
  if (end < 0 || fields.length < 22) throw new Error("invalid proc stat");
  return {
    pid: Number(line.split(" ")[0]),
    name: line.slice(line.indexOf("(") + 1, end),
    parentPid: Number(fields[1]),
    startedAt: bootMs + Math.floor((Number(fields[19]) * 1000) / hz),
    cpuMs: ((Number(fields[11]) + Number(fields[12])) * 1000) / hz,
  };
}
export function parseStatus(text: string) {
  return Number(/^VmRSS:\s+(\d+)\s+kB/m.exec(text)?.[1] ?? 0) * 1024;
}
export function parseIo(text: string) {
  const read = /^read_bytes:\s*(\d+)/m.exec(text);
  const write = /^write_bytes:\s*(\d+)/m.exec(text);
  return { read: read ? Number(read[1]) : null, write: write ? Number(write[1]) : null };
}
export function parseTokens(data: Buffer) {
  const tokens: NonNullable<RawProcessRecord["envTokens"]> = {};
  // procfs has no per-key API. Never decode or retain other entries.
  for (let i = 0; i < data.length;) {
    let end = data.indexOf(0, i);
    if (end === -1) end = data.length;
    for (const [prefix, key] of [
      ["PROCSCOPE_RUN_ID=", "runId"],
      ["PROCSCOPE_HARNESS=", "harness"],
    ] as const) {
      if (data.subarray(i, i + prefix.length).equals(Buffer.from(prefix)))
        tokens[key] = data.toString("utf8", i + prefix.length, end);
    }
    i = end + 1;
  }
  return tokens;
}
export function parseSockets(text: string, protocol: ListeningPort["protocol"]) {
  const result = new Map<string, ListeningPort>();
  for (const row of text.trim().split("\n")) {
    const f = row.trim().split(/\s+/);
    if (!f[9] || f[3] !== (protocol === "tcp" ? "0A" : "07")) continue;
    const [hex, port] = f[1]!.split(":");
    if (!hex || !port || ![8, 32].includes(hex.length)) continue;
    const bytes = Buffer.from(hex, "hex").swap32();
    const address =
      bytes.length === 4
        ? [...bytes].join(".")
        : bytes
            .toString("hex")
            .match(/.{4}/g)!
            .map((s) => parseInt(s, 16).toString(16))
            .join(":");
    result.set(f[9], { protocol, address, port: parseInt(port, 16) });
  }
  return result;
}
const text = (path: string) => readFile(path, "utf8");
export class LinuxCollector implements OsCollector {
  async discoverAgentRoots() {
    const lines = await Promise.all(
      (await readdir("/proc"))
        .filter((p) => /^\d+$/.test(p))
        .map(async (pid) => {
          const dir = "/proc/" + pid + "/";
          const name = await readlink(dir + "exe").catch(() => text(dir + "comm").catch(() => ""));
          return pid + " " + name.trim().replace(/[\r\n]/g, "");
        }),
    );
    return parseAgentPs(lines.join("\n"));
  }
  private previous = new Map<number, Counters>();
  private tracked = new Set<string>();
  private abort = new AbortController();
  private hz?: number;
  constructor(private options: CollectorOptions = {}) {}
  async sample() {
    const hz = (this.hz ??= Number(
      await output("getconf", ["CLK_TCK"], this.abort.signal).catch(() => "100"),
    ));
    const boot = Number(/^btime (\d+)/m.exec(await text("/proc/stat"))![1]) * 1000;
    const timestamp = Date.now(),
      cores = cpus().length || 1;
    const rows = [];
    for (const pid of await readdir("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        rows.push(parseStat(await text(`/proc/${pid}/stat`), boot, hz));
      } catch {
        /* exited */
      }
    }
    const sockets = new Map<string, ListeningPort>();
    let available = true;
    for (const file of ["tcp", "tcp6", "udp", "udp6"]) {
      try {
        for (const [inode, port] of parseSockets(
          await text("/proc/net/" + file),
          file.startsWith("tcp") ? "tcp" : "udp",
        ))
          sockets.set(inode, port);
      } catch {
        available = false;
      }
    }
    const result: RawProcessRecord[] = [];
    const next = new Map<number, Counters>();
    for (const row of scope(rows, this.options.hostRootPids ?? [process.pid], this.tracked)) {
      const { cpuMs, ...p } = row;
      const dir = `/proc/${p.pid}/`;
      const tracked = this.tracked.has(identity(row));
      const [status, io, cmd, cwd, env, fds] = await Promise.all([
        text(dir + "status").catch(() => ""),
        text(dir + "io").catch(() => ""),
        tracked ? text(dir + "cmdline").catch(() => null) : null,
        tracked ? readlink(dir + "cwd").catch(() => null) : null,
        tracked
          ? readFile(dir + "environ")
              .then(parseTokens)
              .catch(() => ({}))
          : {},
        tracked ? readdir(dir + "fd").catch(() => null) : null,
      ]);
      const inodes = new Set<string>();
      for (const fd of fds ?? []) {
        const inode = /^socket:\[(\d+)\]$/.exec(await readlink(dir + "fd/" + fd).catch(() => ""))?.[1];
        if (inode && sockets.has(inode)) inodes.add(inode);
      }
      const check = await text(dir + "stat").catch(() => null);
      if (!check || identity(parseStat(check, boot, hz)) !== identity(row)) continue;
      const counters = { ...p, timestamp, cpuMs, ...parseIo(io) };
      next.set(p.pid, counters);
      result.push({
        ...p,
        timestamp,
        ...delta(counters, this.previous.get(p.pid), cores),
        rssBytes: parseStatus(status),
        commandLine: cmd ? cmd.replace(/\0$/, "").replaceAll("\0", " ") : null,
        cwd,
        envTokens: env,
        gpu: null,
        ports: available && fds ? [...inodes].map((i) => sockets.get(i)!) : null,
      });
    }
    this.previous = next;
    return result;
  }
  async dispose() {
    this.abort.abort();
  }
}
