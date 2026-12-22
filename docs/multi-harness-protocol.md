# OpenCode wire contract

The internal version-1 envelope is `{version, harness, sessionId, timestamp, type, ...payload}`. Times are epoch milliseconds. The plugin produces `opencode` events: `session.start`, `session.update`, `session.end`, `session.reopened`, `tool.start`, `tool.end`, `shell.prepare`, `shell.spawn` and `log.chunk`. The shared format also understands `agent.spawn` and `agent.end`. The authoritative payload fields are in `packages/protocol/src/harness.ts`.

The `procscope` RPC definition exposes only:

- `snapshot`: optional harness, sessionId, orphan and closedSessionsOnly filters. Unmatched ancestors are omitted and totals recalculated.
- `syncTabs`: openSessionIds, tabsEnabled, optional activeSessionId and sessionTitles. Returns closedSessionCount and confirmedOrphanCount (processes, not tree roots).
- `logs`: sessionId, optional pid and cursor after, and limit (1–1000).
- `killTree`: pid, startedAt, sessionId, optional force and explicit dryRun. Execution requires a single-use confirmationToken from an unblocked preview.

The `orphan` event carries PID, start time, session ID and title, process name, close reason, detection time and alert reason. There is no separate network transport.
