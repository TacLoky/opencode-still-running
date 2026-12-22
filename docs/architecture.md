# Native plugin architecture

Still Running? ships one package. Desktop loads `./gui-experimental` (contract
1.22) and the server entry; the TUI has a separate `./tui` entry. The `procscope`
runtime name, RPC namespace and internal workspace names are compatibility IDs,
not packages users need to install. Desktop samples across conversations and
uses closure evidence described in the [user guide](../README.md). The tab
heuristics and modal keymap below refer to the terminal interface.

`opencode-still-running` provides the server hooks and OpenTUI entrypoint. `@procscope/protocol` supplies strict, dependency-free Standard Schema v1 validators. `@procscope/collector` samples the OS and GPU and enforces termination guardrails. `@procscope/core` attributes process trees, tracks sessions and retains bounded metrics and log tails in memory.

The server tags shell environments and prefers exact OS identities and run tokens over timing. A shell event timestamp is only a hint: the collector must resolve the actual start time. Ambiguous launches do not get a guessed tool ID. Previously observed descendants retain their owner after detaching. Process identity is PID plus start time, not PID alone.

The TUI synchronizes titles and open session families on mount, tab changes, lifecycle notifications and adaptive ticks. A missing previously observed tab or live owner is closed only when tabs are enabled. Only a tab closure is reversible by tab appearance. Archived, deleted and interrupted sessions remain closed until explicitly reopened. Closed processes become suspected after 1 second and confirmed after 3 seconds by default, evaluated at sampling time. The sidebar reports tree roots and deduplicates notifications by identity and closure epoch.

The dialog owns a modal keymap and abortable requests. The selected identity is retained across refreshes. A preview is bound to the reviewed session, PID, start time, force mode and candidates. Execution rechecks live identities and blocks unsafe descendants. See `SECURITY.md`.
