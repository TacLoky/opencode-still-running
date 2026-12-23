# Contributing

Use Bun at the repository root. Install with `bun install --frozen-lockfile`,
then run `bun run typecheck`, `bun run build`, `bun run lint`, `bun test`,
`bun test --conditions=browser packages/opencode/test/reactivity.test.ts`
and `bun run release:zip`. CI uses Bun 1.5.0. Test in a development directory,
not the plugin folder loaded by your daily client. The Windows integration
tests spawn and terminate their own fixtures and briefly listen on loopback.
Keep machine paths and runtime overrides out of tracked files. Commit lockfile
changes alongside dependency changes.

For protocol changes, update `docs/opencode-protocol.md` and both READMEs where relevant.
Add positive and negative fixtures using synthetic data. Check compatibility
with the OpenCode promise API and avoid runtime dependencies in the protocol.
Keep the UI native to OpenCode. Review safety explicitly: no listeners,
no telemetry or exfiltration, and no kill without preview, confirmation, ownership
and process identity checks. Never include real tokens or logs in a PR.

Use `docs/acceptance-0.1.1.md` to record verification. The `docs/` files and
development scripts are in the source checkout, not the offline plugin ZIP.
Branch pushes and pull requests run CI. The Release workflow calls the same CI
on `v*` tag pushes, or manually from `main` for a rehearsal. Other manual refs
are skipped. Only a tag run checks that the tag matches the package version.
The workflow uploads an Actions artifact, **not** a GitHub Release. For manual
publication, verify the commit and use the inner plugin ZIP and `SHA256SUMS`
as separate assets, never the Actions wrapper archive.
