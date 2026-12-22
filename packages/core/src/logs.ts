import type { LogQuery, LogResponse, LogLine } from "@procscope/protocol";
import { Ring } from "./timeseries.js";

export class LogTailBuffer {
  private sessions = new Map<string, { lines: Ring<LogLine>; pids: Map<number, Ring<LogLine>> }>();
  private cursor = 0;
  constructor(
    private perPid = 200,
    private perSession = 2000,
  ) {}
  append(sessionId: string, line: Omit<LogLine, "cursor">) {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = { lines: new Ring(this.perSession), pids: new Map() };
      this.sessions.set(sessionId, session);
    }
    const item = { ...line, cursor: String(++this.cursor) };
    const pid = session.pids.get(line.pid) ?? new Ring<LogLine>(this.perPid);
    pid.push(item);
    session.pids.set(line.pid, pid);
    const old = session.lines.push(item);
    if (old && session.pids.get(old.pid)?.values().at(-1) === old) session.pids.delete(old.pid);
  }
  query(q: LogQuery): LogResponse {
    const session = this.sessions.get(q.sessionId);
    const all = session?.lines.values() ?? [];
    const valid = new Set(Array.from(session?.pids.values() ?? []).flatMap((r) => r.values()));
    const matches = all.filter(
      (l) => valid.has(l) && (!q.pid || l.pid === q.pid) && Number(l.cursor) > Number(q.after ?? 0),
    );
    const lines = matches.slice(0, q.limit);
    return { lines, nextCursor: matches.length > lines.length ? (lines.at(-1)?.cursor ?? null) : null };
  }
}
