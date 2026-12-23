# Still Running? — Changelog

## 0.1.1 — 2026-12-23

- Desktop and TUI now open the cross-conversation view with `/stillrunning` or `/procscope`. `/orphans` opens leftovers. The TUI includes unlinked jobs and counts processes separately from trees.
- Added English and Chinese controls, scrollable Desktop content and Desktop history for the whole service or a selected subtree over 1, 5 or 15 minutes.
- Added corroborated bulk-tab removal and Desktop last-session detection when a draft remains. Other reporting windows can veto a tab-based closure.
- Tightened reviewed-tree checks during termination. No automatic cleanup.
- Fixed Windows PTY discovery to honor an isolated XDG cache instead of inspecting the default daemon.
- Isolated staging now rejects existing output directories and destinations inside the live packages tree, including linked paths.
- Added [release checks](docs/acceptance-0.1.1.md), checksum verification and a manual `main` validation path. No automatic publishing.

## 0.1.0 — First public release

- Native OpenCode Desktop sidebar and cross-conversation process trees with CPU, memory, age and listening ports.
- Closed-conversation warnings, read-only handling for uncertain ownership and confirmation against a reviewed tree. No automatic cleanup.
- Offline Desktop ZIP and optional terminal interface.
