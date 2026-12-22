import type { HarnessId } from "@procscope/protocol";

export interface HostRoot {
  pid: number;
  harness: HarnessId;
}

export function parseAgentRoots(
  rows: readonly { pid: number; name: string }[],
  workerPid?: number,
): HostRoot[] {
  const roots: HostRoot[] = [];
  for (const { pid, name } of rows) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || pid === workerPid) continue;
    const base = name
      .split(/[\\/]/)
      .pop()!
      .toLowerCase()
      .replace(/\.exe$/, "");
    if (base === "opencode" || base === "codex") roots.push({ pid, harness: base });
    else if (/^(agy|antigravity|language_server_(windows_x64|linux_x64|macos.*))$/.test(base))
      roots.push({ pid, harness: "antigravity" });
  }
  return roots;
}

export function parseAgentPs(text: string) {
  return parseAgentRoots(
    text.split("\n").flatMap((line) => {
      const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
      return m ? [{ pid: Number(m[1]), name: m[2]! }] : [];
    }),
  );
}
