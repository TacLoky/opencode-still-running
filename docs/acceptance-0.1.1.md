# Still Running? v0.1.1 acceptance

**Final v0.1.1 release preparation, 2026-12-23.** Windows 10 Pro 10.0.19045 (zh-CN), Bun 1.5.0, OpenCode 2.6.6. Live Windows Desktop review approved the release. Native TUI visual review and a full 15-minute live soak were not separately recorded. Hosted CI, the Release workflow and public download verification remain pending. Unchecked scenarios below are not individually certified by the Desktop review.

The isolated host results below used the pre-publication RC4 ZIP (58,888 bytes, SHA-256 `63f283fc0eebc32e228f811aafd898074948a6233eebb43139596d0f6fa30db8`). The final ZIP includes revised documentation; use its accompanying `SHA256SUMS`.

## Local automation

- [x] Frozen install (lock unchanged), typecheck, lint, temporary no-emit server/TUI check against 2.6.6 promise and TUI declarations, isolated staging and packaging exited 0. The first direct checkout tests resolved outdated workspace dist files and failed. Without rebuilding them, both source-mapped tests and direct `bun test` in an isolated test layout with fresh staged outputs passed: 83/83 (3,294 assertions), plus the separate browser-condition reactivity run 2/2 (37 assertions), exit 0. Includes Windows termination and GPU collection fixtures.
- [x] Fresh independent staging reproduced the ZIP digest. Checked all 11 extracted entries, workspace and packaged versions, archive name, GUI metadata, both source READMEs and all six relative links. Recomputed SHA-256 matched `SHA256SUMS`.
- [x] Synthetic PID reuse, changed descendants, mixed/unknown ownership, protected services, denied permissions, stale/replayed confirmations and both force-mode changes. Partial failure reported the completed leaf and denied child without signaling its parent.
- [x] Bounded 1/5/15-minute history: empty, sparse, gaps, inclusive boundaries, 901-frame rollover, exit and distinct identities on PID reuse.

## Hosted CI and artifacts

- [ ] Record the run and commit for Linux, macOS and Windows. Require tests, packaging and checksum checks on each. Do not infer Desktop support from collector tests.
- [ ] Rehearse Release on `main`; verify the downloaded Actions artifact contains only the plugin ZIP and `SHA256SUMS`. Check the inner ZIP and digest. For an authorized tag push, separately verify a Release run for the exact tag and commit, not just a green branch build.

## Isolated host, offline ZIP

Use a disposable profile and a separate local service with disposable jobs only. Load the extracted ZIP without the source workspace, dependency installs or network downloads. Never use a daily profile or terminate real workloads.

**RC4 live server, not native UI.** The first trial exposed a Windows collector bug: a custom XDG cache did not replace the default PTY path. After the fix, the stock collector found the isolated daemon and its jobs instead of the daily daemon's tree. Only the extracted ZIP was configured. Credentials, full paths and session identifiers are omitted.

- [x] Loopback server on an ephemeral port: anonymous 401, authenticated 200. A unique username and password were set; this build rejected the custom Basic username and accepted `opencode` with the random password. `/api/plugin` showed `procscope` active, server/TUI/RPC/GUI true.
- [x] Two real session shells with listening workers, child and grandchild: OS PIDs, lineage owners, CPU, RSS, and individually connected TCP ports matched. Preview for a separate unlinked PTY job was blocked (`weak-attribution`).
- [x] RPC observer reports (not real windows): switch/rename, single and bulk closes with survivor, second observer veto, last-session gap without draft versus visible draft, reopen, real archive/unarchive and delete. A verified close confirmed four processes after 4.67 s without killing them; reopen cleared both counts.
- [x] Preview abandoned without execution; added child invalidated the next token (`confirmation-required`). Fresh non-force stop removed all four A workers. Separate force stop removed one disposable worker. OS checks confirmed B, its child, the unrelated job and the server survived both.
- [x] Six RPC history queries (global and A, 1/5/15 minutes) each returned six recent points with timestamps in range, numeric or null metrics (percent, bytes, bytes/s; GPU and VRAM unavailable). No live 15-minute soak.
- [x] Removed the plugin from isolated config and verified it was no longer active. B, its child and the unrelated job survived. Workers then exited on a fixture signal; the private Windows job drained.

- [ ] Start jobs in A and B, including a child and a listening socket. From Home and either conversation inspect both trees, PID, CPU, memory, ports, known owners and read-only unassociated jobs. Compare with OS observations. Check Desktop and TUI separately, including `/stillrunning`, `/procscope` and `/orphans`.
- [ ] Switch, rename and refocus tabs without a closure warning. Test single and bulk closes with stable survivors. For the last session, distinguish Desktop with a visible draft from an empty window or TUI without an active survivor. In two windows, confirm a reported open session vetoes tab closure. Record stale or missing observations separately. Test archive, deletion and reopening independently.
- [ ] Leave a job running after a verified close. Check warning timing, counts, no automatic termination, clearing on applicable reopen or exit, and no stale warning on PID reuse.
- [ ] On Desktop, observe global and subtree history through a full 15-minute window. Switch ranges, filters and selections; check peaks, gaps, partial metrics and units. In the TUI, verify `1`/`2`, `Tab`, navigation, language toggle, refresh and confirmation/cancellation keys.
- [ ] Disable and uninstall only the test copy; verify controls disappear, jobs continue and other plugins remain configured.

## Visual inspection

- [ ] Capture English and Chinese Desktop and TUI views. Check small windows, high DPI, long names, deep trees and access to preview, cancel and confirm. Verify Desktop scrolling, pagination and chart labels, and TUI list navigation. Repeat with OpenCode Quota enabled; both plugins' controls must remain reachable.

## After manual publication only

- [ ] From the public release, download both assets anonymously. Match tag, commit, filenames, sizes and recomputed ZIP SHA-256 against the reviewed artifact and public `SHA256SUMS`. Repeat the isolated install smoke test from that download. Record separately from local or Actions verification.
