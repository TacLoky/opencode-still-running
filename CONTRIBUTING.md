# Contributing

Use Bun at the repository root. Install with `bun install --frozen-lockfile`,
then run `bun run typecheck`, `bun run build`, `bun run lint`, `bun test`,
`bun test --conditions=browser packages/opencode/test/reactivity.test.ts`
and `bun run release:zip`. CI uses Bun 1.5.0. Test in a development directory,
not the plugin folder loaded by your daily client. The Windows integration
tests spawn and terminate their own fixtures and briefly listen on loopback.
Keep machine paths and runtime overrides out of tracked files. Commit lockfile
changes alongside dependency changes.

For protocol changes, update the wire guide and both READMEs where relevant.
Add positive and negative fixtures using synthetic data. Check compatibility
with the OpenCode promise API and avoid runtime dependencies in the protocol.
Keep the UI native to OpenCode. Review safety explicitly: no listeners,
no telemetry or exfiltration, and no kill without preview, confirmation, ownership
and process identity checks. Never include real tokens or logs in a PR.
