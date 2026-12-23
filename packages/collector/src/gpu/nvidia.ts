import type { GpuProcessMetric } from "@procscope/protocol";
import type { GpuProvider } from "../types.js";
import { output } from "../platform/unix.js";

type App = GpuProcessMetric & { pid: number };
const number = (s?: string) => (s && /^\d+(\.\d+)?$/.test(s) ? Number(s) : null);
const memory = (s?: string) => (number(s) === null ? null : Number(s) * 1048576);
export function parseCompute(text: string) {
  const rows: App[] = [];
  for (const line of text.split("\n")) {
    const [pid, deviceId, mib] = line.split(",").map((s) => s.trim());
    if (number(pid) && deviceId)
      rows.push({ pid: Number(pid), deviceId, memoryBytes: memory(mib), utilizationPercent: null });
  }
  return rows;
}
export function parsePmon(text: string, devices = new Map<string, string>()) {
  const rows: App[] = [];
  let fb = -1;
  for (const line of text.trim().split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols[0] === "#" && cols[1] === "gpu") fb = cols.indexOf("fb") - 1;
    const [gpu, pid, type, sm] = cols;
    if (!gpu || number(gpu) === null || !number(pid) || !type || !/[CG]/.test(type)) continue;
    rows.push({
      pid: Number(pid),
      deviceId: devices.get(gpu) ?? gpu,
      memoryBytes: memory(cols[fb]),
      utilizationPercent: number(sm),
    });
  }
  return rows;
}
export function mergeGpu(...groups: App[][]) {
  const result = new Map<number, GpuProcessMetric[]>();
  for (const group of groups)
    for (const { pid, ...app } of group) {
      const devices = result.get(pid) ?? [];
      const old = devices.find((d) => d.deviceId === app.deviceId);
      if (old) {
        old.memoryBytes ??= app.memoryBytes;
        old.utilizationPercent ??= app.utilizationPercent;
      } else devices.push(app);
      result.set(pid, devices);
    }
  return result;
}
export class NvidiaSmiProvider implements GpuProvider {
  private cache = new Map<number, GpuProcessMetric[]>();
  private expires = 0;
  private pending?: Promise<Map<number, GpuProcessMetric[]>>;
  private abort = new AbortController();
  available = false;
  sampledAt = 0;
  constructor(private ttlMs = 3000) {}
  private run(...args: string[]) {
    return output("nvidia-smi", args, this.abort.signal).catch(() => null);
  }
  private async refresh() {
    this.sampledAt = Date.now();
    const format = "--format=csv,noheader,nounits";
    const devices = new Map<string, string>();
    const listing = await this.run("--query-gpu=index,uuid", format);
    for (const row of listing?.split("\n") ?? []) {
      const [index, uuid] = row.split(",").map((s) => s.trim());
      if (index && uuid) devices.set(index, uuid);
    }
    this.available = devices.size > 0;
    if (this.available) {
      const [apps, pmon] = await Promise.all([
        this.run("--query-compute-apps=pid,gpu_uuid,used_gpu_memory", format),
        this.run("pmon", "-c", "1", "-s", "um"),
      ]);
      this.cache = mergeGpu(parseCompute(apps ?? ""), parsePmon(pmon ?? "", devices));
    } else this.cache = new Map();
    this.expires = Date.now() + this.ttlMs * (!this.available ? 10 : this.cache.size ? 1 : 2);
    return this.cache;
  }
  sample() {
    if (this.abort.signal.aborted || Date.now() < this.expires) return Promise.resolve(this.cache);
    return (this.pending ??= this.refresh().finally(() => {
      delete this.pending;
    }));
  }
  async dispose() {
    this.abort.abort();
    await this.pending;
  }
}
