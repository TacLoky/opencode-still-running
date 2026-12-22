import { execFile } from "node:child_process";
import { identity, type RawProcessRecord } from "../types.js";

export function output(file: string, args: string[], signal: AbortSignal) {
  return new Promise<string>((resolve, reject) =>
    execFile(
      file,
      args,
      { signal, timeout: 5000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    ),
  );
}

// Only follow ancestry back in time. Keep detached identities, not recycled PID numbers.
export function scope<T extends Pick<RawProcessRecord, "pid" | "parentPid" | "startedAt">>(
  rows: T[],
  roots: readonly number[],
  previous: Set<string>,
) {
  const byPid = new Map(rows.map((p) => [p.pid, p]));
  const tracked = new Set<number>(roots),
    selected = new Set<number>();
  for (const row of rows) if (previous.has(identity(row))) tracked.add(row.pid);
  for (const row of rows) {
    let p: T | undefined = row;
    const path = new Set<number>();
    while (p && !path.has(p.pid)) {
      path.add(p.pid);
      if (tracked.has(p.pid)) {
        for (const pid of path) tracked.add(pid);
        break;
      }
      const parent: T | undefined = byPid.get(p.parentPid ?? 0);
      p = parent && parent.startedAt <= p.startedAt ? parent : undefined;
    }
    if (roots.includes(row.pid)) {
      let ancestor: T | undefined = row;
      while (ancestor && !selected.has(ancestor.pid)) {
        selected.add(ancestor.pid);
        ancestor = byPid.get(ancestor.parentPid ?? 0);
      }
    }
  }
  previous.clear();
  for (const row of rows) if (tracked.has(row.pid)) previous.add(identity(row));
  return rows.filter((p) => tracked.has(p.pid) || selected.has(p.pid));
}
