# OpenCode wire contract

## [v0.1.2](https://github.com/TacLoky/opencode-still-running/releases/tag/v0.1.2) — 2026-12-24

The GUI declares only `capabilities = ["server-rpc"]`. Multiple plugin locations share an engine and deduplicate native events. `execute.after` reads cached ownership without waiting for a sample. Windows collector reads have a bounded timeout. MCP/LSP display names are derived without displaying raw command lines.

Read `shell.created` metadata (`sessionID`, optional `callID`) immediately; join shell jobs by shellID when metadata is missing. A closed tab, archive or deletion marks attributed survivors as closed-session leftovers; confirmed post-tool survivors are orphaned jobs, not evidence of tab closure. Shared (MCP/LSP) and Unlinked are separate filters. Neither implies a leftover.

### Optional local owner hints

Plugins sharing the same JavaScript global can register synchronous, read-only providers in `globalThis[Symbol.for("opencode.processOwners.v1")]` (a Set of functions or a Map from names to functions). Each returns an iterable of `{ pid, startedAt?, sessionId, sessionTitle?, toolName?, harness?: "opencode" }`. Use the OS creation time in epoch milliseconds and remove the provider on disposal. Never publish credentials, commands or unbound processes. Up to 512 records are read per sample. Hints cannot add sampling roots or override native ownership; shared services, protected processes and stale identities are excluded.

Manual killTree requires sessionId: null and allowUnlinked: true for an entirely unlinked local OpenCode tree. Shared services additionally require allowShared: true. Both clients warn before preview and confirmation. Tokens bind both flags, force and session identity. Core processes, hosts and their ancestors cannot be overridden. Never clean up automatically.

Still Running? uses the host's `procscope` RPC namespace. There is no separate network service. `harness` is an internal discriminator, not a list of supported products.

## Events

The version-1 envelope is `{version, harness, sessionId, timestamp, type, ...payload}`. Times are epoch milliseconds. The plugin produces `opencode` events: `session.start`, `session.update`, `session.end`, `session.reopened`, `tool.start`, `tool.end`, `shell.prepare`, `shell.spawn` and `log.chunk`. The shared format also understands `agent.spawn` and `agent.end`. See the [event types](../packages/protocol/src/harness.ts).

The `orphan` notification carries PID, start time, session ID and title, process name, close reason, detection time and alert reason. It does not request termination.

## RPC

- `snapshot`: optional `harness`, `sessionId`, `orphan` and `closedSessionsOnly` filters. Unmatched ancestors are omitted and totals recalculated.
- `syncTabs`: `openSessionIds`, `tabsEnabled`, optional `activeSessionId`, `sessionTitles`, `closedSessionIds` and `draftVisible`. Mutations also require the pair `observer`, `sequence` described below. Omitted or empty `closedSessionIds` reports no removals. Returns `closedSessionCount` and `confirmedOrphanCount`; the latter counts confirmed processes, not roots or all rows in the leftovers view.
- `logs`: `sessionId`, optional `pid` and cursor `after`, and `limit` (1–1000).
- `killTree`: `pid`, `startedAt`, `sessionId`, optional `force` and explicit `dryRun`. A successful preview returns a single-use `confirmationToken` (default lifetime 30 seconds), leaf-first `candidates` and a parallel `identities` array of `{pid, startedAt, parentPid}` from the same OS sample. Each PID must appear exactly once, with every child preceding its parent and the target last. Both clients compare all identities and edges with the complete displayed subtree before enabling confirmation and again when confirming. A legacy PID-only response cannot authorize a stop. Keep server and client versions together. Execution consumes the token and rechecks ownership, identities and links before signaling.
- `history`: `minutes` must be `1`, `5` or `15`. Omit `tree` for the global forest or pass `tree: {pid, startedAt}` for a subtree. The response is `{until, points}`. Each point has `timestamp` and six nullable numeric fields: `cpu` and `gpu` (summed percentages), `rss` and `vram` (bytes), `read` and `write` (bytes per second). Times are epoch milliseconds. The interval includes both endpoints. No sample means no point; an unavailable metric is `null`, not zero. These are observations, not chart buckets. See the [metric types](../packages/protocol/src/metrics.ts).

## Window observations in v0.1.1

Each client instance uses a distinct `observer` (nonblank, at most 128 characters) and assigns a strictly increasing positive safe-integer `sequence` before dispatch. Ordering is per observer, not by arrival time or across windows. The server ignores duplicates and older reports, including their titles. Reports omitting both fields are read-only count queries; supplying just one field fails validation.

A removal requires enabled tabs and either a nonempty open set or a visible draft. The active session counts as open. The reporting observer must have held the ID previously. Its new inventory replaces its old vote before checking other windows. A gap without draft or active session advances the sequence watermark but does not withdraw any votes. Silence is not a disconnect. Another window's last known open vote can therefore delay a warning indefinitely.

The server retains at most 128 observers. A 129th distinct observer disables tab-based closure for the engine lifetime and withdraws prior tab-only warnings rather than evicting evidence. Known observers can still update titles in order. Archive and delete remain authoritative.

Consult the [request types](../packages/protocol/src/control.ts), [RPC validators](../packages/protocol/src/rpc.ts) and [architecture](architecture.md) before changing either endpoint.
