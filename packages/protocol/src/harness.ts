export const HARNESS_IDS = ["opencode", "antigravity", "codex", "generic"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];
export const LOG_STREAMS = ["stdout", "stderr", "system"] as const;
export type LogStream = (typeof LOG_STREAMS)[number];

interface Envelope {
  version: 1;
  harness: HarnessId;
  sessionId: string;
  timestamp: number;
}

interface Payloads {
  "session.start": { cwd: string; title?: string };
  "session.reopened": { reason?: string };
  "session.update": { title: string };
  "session.end": { reason: string };
  "tool.start": { toolId: string; name: string; agentId?: string; command?: string; cwd?: string };
  "tool.end": { toolId: string; success: boolean };
  "shell.prepare": {
    runId: string;
    command: string;
    cwd: string;
    shell?: string;
    toolId?: string;
    agentId?: string;
    startedAt: number;
  };
  "shell.spawn": {
    toolId: string;
    pid: number;
    startedAt: number;
    runId?: string;
    command?: string;
    cwd?: string;
  };
  "agent.spawn": { agentId: string; parentSessionId: string };
  "agent.end": { agentId: string; success: boolean };
  "log.chunk": { pid: number; stream: LogStream; text: string };
}

export type HarnessEvent = {
  [K in keyof Payloads]: Envelope & { type: K } & Payloads[K];
}[keyof Payloads];

const text = (x: unknown) => typeof x === "string" && x.trim().length > 0;
const timestamp = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
const pid = (x: unknown) => timestamp(x) && x !== 0;
const success = (x: unknown) => typeof x === "boolean";
const member = (values: readonly string[]) => (x: unknown) => typeof x === "string" && values.includes(x);
// Missing keys are distinct from present keys with invalid (including undefined) values.
const optionalText = { optional: true, check: text } as const;
type Rules<T> = { [P in keyof T]-?: undefined extends T[P] ? typeof optionalText : (x: unknown) => boolean };
const base: Rules<Envelope> = {
  version: (x) => x === 1,
  harness: member(HARNESS_IDS),
  sessionId: text,
  timestamp,
};
const variants: { [K in keyof Payloads]: Rules<Payloads[K]> } = {
  "session.start": { cwd: text, title: optionalText },
  "session.reopened": { reason: optionalText },
  "session.update": { title: text },
  "session.end": { reason: text },
  "tool.start": { toolId: text, name: text, agentId: optionalText, command: optionalText, cwd: optionalText },
  "tool.end": { toolId: text, success },
  "shell.prepare": {
    runId: text,
    command: text,
    cwd: text,
    shell: optionalText,
    toolId: optionalText,
    agentId: optionalText,
    startedAt: timestamp,
  },
  "shell.spawn": {
    toolId: text,
    pid,
    startedAt: timestamp,
    runId: optionalText,
    command: optionalText,
    cwd: optionalText,
  },
  "agent.spawn": { agentId: text, parentSessionId: text },
  "agent.end": { agentId: text, success },
  "log.chunk": { pid, stream: member(LOG_STREAMS), text: (x) => typeof x === "string" },
};

export function isHarnessEvent(value: unknown): value is HarnessEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    return false;
  const record = value as Record<string, unknown>;
  const type = record.type;
  if (!Object.hasOwn(record, "type") || typeof type !== "string" || !Object.hasOwn(variants, type)) {
    return false;
  }
  const rules = { ...base, ...variants[type as keyof Payloads] };
  const entries = Object.entries(rules);
  return (
    Object.keys(record).every((key) => key === "type" || Object.hasOwn(rules, key)) &&
    entries.every(([key, rule]) =>
      typeof rule === "function"
        ? Object.hasOwn(record, key) && rule(record[key])
        : !Object.hasOwn(record, key) || rule.check(record[key]),
    )
  );
}

export function parseHarnessEvent(value: unknown): HarnessEvent | null {
  return isHarnessEvent(value) ? value : null;
}

/** Accept one record, with an optional LF or CRLF terminator. Never echo bad input. */
export function parseHarnessEventLine(line: string): HarnessEvent | null {
  if (typeof line !== "string") return null;
  const body = line.replace(/\r?\n$/, "");
  if (/[\r\n]/.test(body)) return null;
  try {
    return parseHarnessEvent(JSON.parse(body));
  } catch {
    return null;
  }
}
