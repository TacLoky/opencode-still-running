import { parseAgentPs } from "../discovery.js";
import type { ListeningPort } from "@procscope/protocol";
import { identity, type RawProcessRecord, type CollectorOptions, type OsCollector } from "../types.js";
import { output, scope } from "./unix.js";

export function parsePs(text: string, timestamp = Date.now()) {
  const rows: RawProcessRecord[] = [];
  for (const line of text.split("\n")) {
    const m =
      /^\s*(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+([\d.]+)\s+(\d+)\s+(.+)$/.exec(
        line,
      );
    if (!m || !Number.isFinite(Date.parse(m[3]!))) continue;
    const commandLine = m[6]!;
    rows.push({
      pid: +m[1]!,
      parentPid: +m[2]!,
      startedAt: Date.parse(m[3]!),
      timestamp,
      cpuPercent: +m[4]!,
      rssBytes: +m[5]! * 1024,
      name: commandLine.split(/\s/)[0]!.split("/").pop() || commandLine,
      commandLine,
      cwd: null,
      ports: null,
      io: null,
      gpu: null,
    });
  }
  return rows;
}
export function parseLsof(text: string) {
  const map = new Map<number, ListeningPort[]>();
  let pid = 0,
    protocol: ListeningPort["protocol"] | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1));
      protocol = undefined;
    }
    if (line.startsWith("P")) protocol = line === "PTCP" ? "tcp" : line === "PUDP" ? "udp" : undefined;
    const match = /^n(.+):(\d+)$/.exec(line);
    if (pid && protocol && match && !line.includes("->")) {
      const ports = map.get(pid) ?? [];
      ports.push({ protocol, address: match[1]!.replace(/^\[|\]$/g, ""), port: +match[2]! });
      map.set(pid, ports);
    }
  }
  return map;
}
export class MacOSCollector implements OsCollector {
  async discoverAgentRoots() {
    return parseAgentPs(await output("ps", ["-axww", "-o", "pid=,comm="], this.abort.signal));
  }
  private abort = new AbortController();
  private tracked = new Set<string>();
  constructor(private options: CollectorOptions = {}) {}
  async sample() {
    const [ps, ports] = await Promise.all([
      output("ps", ["-axww", "-o", "pid=,ppid=,lstart=,%cpu=,rss=,command="], this.abort.signal),
      output("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-iUDP", "-FpPn"], this.abort.signal)
        .then(parseLsof)
        .catch(() => null),
    ]);
    return scope(parsePs(ps), this.options.hostRootPids ?? [process.pid], this.tracked).map((p) => ({
      ...p,
      commandLine: this.tracked.has(identity(p)) ? (p.commandLine ?? null) : null,
      ports: ports ? (ports.get(p.pid) ?? []) : null,
    }));
  }
  async dispose() {
    this.abort.abort();
  }
}
