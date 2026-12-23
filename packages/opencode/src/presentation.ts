import type { ChartResponse, KillGuardrailCode } from "@procscope/protocol";

export const english = (locale?: string) => !!locale && !/^zh(?:[-_]|$)/i.test(locale);
export const reasons: Record<KillGuardrailCode, [string, string]> = {
  "not-found": ["目标已退出", "Target exited"],
  "pid-reused": ["PID已复用", "PID reused"],
  protected: ["受保护的进程", "Protected process"],
  "wrong-session": ["属于其他对话", "Different session"],
  "weak-attribution": ["无法可靠验证归属", "Unverified owner"],
  "confirmation-required": ["预览已失效，请重新确认", "Preview invalidated; review again"],
  "permission-denied": ["权限不足或进程未退出", "Permission denied or still running"],
};
export function plots(data: ChartResponse, minutes: number, columns: number, en: boolean) {
  const start = data.until - minutes * 60000;
  const lines: string[] = [];
  for (const k of ["cpu", "rss", "gpu", "vram", "read", "write"] as const) {
    const bins = Array<number | null>(columns).fill(null);
    const label = k === "read" ? (en ? "Read" : "读取") : k === "write" ? (en ? "Write" : "写入") : k.toUpperCase();
    const unit = k === "gpu" || k === "cpu" ? "%" : k === "read" || k === "write" ? "MiB/s" : "MiB";
    for (const p of data.points) {
      if (p.timestamp < start || p.timestamp > data.until || p[k] === null) continue;
      const index = Math.min(columns - 1, Math.floor((p.timestamp - start) * columns / (minutes * 60000)));
      const value = p[k]! / (unit === "%" ? 1 : 1048576);
      bins[index] = Math.max(value, bins[index] ?? 0);
    }
    const peak = Math.max(...bins.map(v => v ?? -1));
    const line = bins.map(v => v === null ? "·" : "▁▂▃▄▅▆▇█"[Math.round(7 * v / (peak || 1))]).join("");
    const max = peak > 0 && peak < 0.01 ? "<0.01" : peak.toFixed(2);
    lines.push(peak < 0 && !en ? `${label}：无数据` : `${label} ${peak < 0 ? "No data" : `${line}  ${max}${unit}`}`);
  }
  return lines;
}
