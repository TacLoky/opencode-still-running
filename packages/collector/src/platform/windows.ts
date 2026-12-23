import { parseAgentRoots } from "../discovery.js";
import { setTimeout as delay } from "node:timers/promises";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import {
  delta,
  type CollectorOptions,
  type Counters,
  type OsCollector,
  type RawProcessRecord,
} from "../types.js";
import { bootstrap, worker } from "./worker.js";

type Row = Counters &
  Pick<RawProcessRecord, "name" | "parentPid" | "rssBytes" | "rssAvailable" | "commandLine" | "ports" | "ptyHost">;
export function parseWindows(line: string, previous = new Map<number, Counters>()) {
  const { rows, complete, cores } = JSON.parse(line) as { rows: Row[]; complete: boolean; cores: number };
  const records = rows.map(({ cpuMs, read, write, ...p }) => ({
    ...p,
    ...delta({ ...p, cpuMs, read, write }, previous.get(p.pid), cores),
    gpu: null,
    cwd: null,
    ports: complete ? p.ports : null,
  }));
  previous.clear();
  for (const row of rows) previous.set(row.pid, row);
  return records;
}

export class WindowsCollector implements OsCollector {
  private previous = new Map<number, Counters>();
  private pending?: Promise<RawProcessRecord[]>;
  private closed = false;
  private worker = this.start();
  private queue = Promise.resolve();
  private retries = 0;
  private abort = new AbortController();
  constructor(private options: CollectorOptions = {}) {}
  get workerPid() {
    return this.worker.child.pid;
  }
  private start() {
    const child = spawn(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", bootstrap],
      { windowsHide: true },
    );
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
    let error = "";
    child.on("error", (e) => {
      error = e.message;
    });
    child.stdin.on("error", () => child.kill());
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      error = (error + chunk).slice(-1000);
    });
    child.stdin.write(Buffer.from(worker).toString("base64") + "\n");
    return {
      child,
      lines,
      exited,
      get error() {
        return error;
      },
    };
  }
  sample() {
    const mode = this.options.localOpenCode ? "local:" : "";
    return (this.pending ??= this.request(mode + JSON.stringify(this.options.hostRootPids ?? [process.pid]))
      .then((line) => parseWindows(line, this.previous))
      .finally(() => {
        delete this.pending;
      }));
  }
  async discoverAgentRoots() {
    return parseAgentRoots(JSON.parse(await this.request("discover")), this.worker.child.pid);
  }
  private request(message: string) {
    const result = this.queue.then(async () => {
      while (!this.closed) {
        const w = this.worker;
        const timer = setTimeout(() => w.child.kill(), 15000);
        try {
          if (w.child.exitCode === null && !w.child.killed) {
            w.child.stdin.write(message + "\n");
            const line = await w.lines.next();
            if (!line.done) return line.value;
          }
        } catch {
          w.child.kill();
        } finally {
          clearTimeout(timer);
        }
        if (this.closed) break;
        w.child.kill();
        await w.exited;
        if (this.retries >= 3) throw Error("Windows worker exited: " + w.error);
        await delay(100 * 2 ** this.retries++, undefined, { signal: this.abort.signal });
        if (!this.closed) this.worker = this.start();
      }
      throw Error("collector disposed");
    });
    this.queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  async dispose() {
    this.closed = true;
    this.abort.abort();
    this.worker.child.kill();
    await Promise.all([this.worker.exited, this.queue]);
  }
}
