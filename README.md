# Still Running?

[简体中文](README.zh-CN.md) · OpenCode Desktop and TUI · [v0.1.2](https://github.com/TacLoky/opencode-still-running/releases/tag/v0.1.2) · 2026-12-24 · MIT

See background processes across conversations in one place. Still Running? shows the process trees, CPU, memory and listening ports observable by the current local OpenCode service. You can see a process even when its conversation is unknown.

**The conversation is closed. Why is it still running?** A dev server, watcher or other child process started by OpenCode can keep using CPU, holding memory or occupying a port after you leave a conversation. A warning helps you investigate. You decide whether to stop a verified tree. No extra web service, no automatic cleanup.

This is a spontaneous Vibe Coding project, made entirely with the help of neon/6.3a/opus5.5.

## What's new in v0.1.2

- Five categories distinguish protected processes, shared MCP/LSP services, unlinked processes, running jobs and leftovers. Leftovers distinguish closed sessions from completed jobs. Unlinked and shared trees require a high-risk preview and explicit confirmation. Core hosts and OS processes are protected. Nothing is stopped automatically.
- `execute.after` uses a cached snapshot without waiting for process collection. The service deduplicates events across plugin locations and limits how long it waits for Windows collector responses.
- Native `shell.created` events supply `metadata.sessionID` and optional `callID`. Safe service names identify MCP/LSP processes without exposing full commands. The plugin reads optional owner hints from `Symbol.for("opencode.processOwners.v1")`.
- The centered `x-large` Desktop table (880×680) shows the spawning conversation in **Session** (“唤起对话”). Contrast draws attention to leftovers and high resource use. A subagent task description can stand in for a missing title. The GUI requests only `capabilities = ["server-rpc"]`.

Choose **Tree**, **Top CPU** or **Top RSS** on the Desktop toolbar. The two rankings include children of collapsed processes and use each process’s own current usage. Press `s` in the TUI to cycle through the same views.

## Install v0.1.2

1. [Download the ZIP and SHA256SUMS](https://github.com/TacLoky/opencode-still-running/releases/tag/v0.1.2). Verify the ZIP's SHA-256 against `SHA256SUMS`, then extract to a new directory.
2. In your global OpenCode `opencode.json` or `opencode.jsonc`, append the folder URI to the existing `plugins` array. Example only: replace the drive and directory. Keep other settings. Do not register the manifest or a second copy.

```json
{ "plugins": ["file:///X:/Plugins/opencode-still-running"] }
```

3. Save and connect to the local service. In Desktop or the TUI, use `/stillrunning` (alias `/procscope`) for all background processes or `/orphans` for leftovers from closed sessions and completed jobs. On upgrade, replace the old entry rather than adding another. To disable, remove only this entry and save. Once unloaded, remove the extracted folder to uninstall. Disabling monitoring does not stop jobs.

## Desktop

Expand the sidebar and choose **Manage** under Still Running? The badge counts processes, not trees. Scroll or page through the manager, expand branches and switch between **All**, **Leftovers**, **Unlinked** and **Shared**. Select a process for its PID, age, listening ports and owner. The UI follows the host locale; use **English** or **中文** for a temporary override.

**History is Desktop-only.** **Global history** covers the whole snapshot regardless of the list filter. **Tree history** in process details covers the selection and its descendants at each sample. Choose 1, 5 (default) or 15 minutes. CPU and GPU use percentages, RSS and VRAM use MiB, and reads and writes use MiB/s. Each row scales independently. Each cell shows a time bucket's peak; the number at right is the maximum for the window. `·` means missing, not zero. “No data” means no observations for that metric. Sums include only available values and may be partial.

Each row has 30 cells, or 12 in narrow layouts. The service keeps history in memory, at most one frame per second, not a guaranteed one-second sampling rate. A recent start or restart, large process counts or collection gaps can leave less than 15 minutes available.

For an eligible process, **Stop…** or **Force stop…** opens a preview. Check the session and PID order before choosing **Cancel** or **Confirm stop**.

## Terminal UI

The same package supplies the server and `./tui` entries. The host needs compatible Solid and OpenTUI peers. Click the sidebar heading to collapse it or the summary to open the cross-conversation list. The summary separates process, tree, unlinked and shared counts. Leftovers count processes. Unlinked jobs appear in **All processes**, not a separate tab. The initial language comes from the terminal environment.

- `1` shows leftovers, `2` shows all processes, `Tab` switches views. Select with `↑`/`↓` or `k`/`j` to inspect a subtree and any available log tail. Refresh with `r`, switch languages with `l`, close with `Esc` or `q`.
- `Enter` or `x` previews a normal stop; `f` previews a forced stop. At the confirmation prompt, `y` or `Enter` executes; `n`, `Esc` or `q` cancels.

## Interpreting warnings and stopping jobs

- Archive and delete events are direct evidence. Switching focus, renaming a tab or briefly seeing an empty list is not. Desktop checks repeated tab observations against open sessions for single and bulk closes. Closing the last session needs a visible draft tab as evidence. The TUI needs a surviving active tab; losing the last tab alone is insufficient.
- Another reporting window that still lists the session blocks tab-based closure. Missing, stale or conflicting window reports can delay or prevent detection. Reopening a session can clear a tab-based warning. “Running” does not mean the session is open; “Unlinked” means its owner is unknown.
- Desktop waits for delayed inventories to agree. Older reports from the same window are ignored. Beyond 128 reporting clients in one engine lifetime, tab-only warnings are withdrawn and disabled; archive and deletion still count.
- Update the server and UI together. A missing start time, reused PID or changed parent anywhere in the previewed subtree prevents confirmation, even when every PID still appears in the list.
- A warning does not mean a job is disposable. Closed session means an attributed process survived a tab close, archive or deletion. Orphaned job means it survived tool or shell completion beyond the confirmation delay. Running does not prove the tab is open. Attributed trees require strong single-session evidence. Unlinked jobs and Shared services (MCP/LSP) require a high-risk preview and manual confirmation; stopping shared services can disrupt other sessions. Core hosts, OS processes and mixed-owner trees remain protected. Check the preview's PIDs before manually confirming. Normal stop allows about one second per process by default before possible escalation. Force skips the grace period and can lose work. Previews are single-use and expire after 30 seconds by default. Preview again if identities or the tree change. Refresh after a partial failure.

This is not a system-wide task manager. It follows descendants of the current local service, previously seen survivors and, on Windows, recognized same-user PTY jobs. Other instances, remote work, custom PTY layouts, permissions, short jobs and detachment before sampling can leave gaps.

## Validation and compatibility

Local checks cover the OpenCode 2.6.6 GUI SDK, simulated Desktop host, three test locales and reproducible ZIP builds. They do not replace a visual review in Desktop.

Desktop uses experimental GUI contract 1.22. Internal `procscope` IDs remain for compatibility. Native TUI visual review and a full 15-minute live soak were not separately recorded. Hosted CI on Linux, macOS and Windows and public download checks are part of publication, not local validation.

## Build from source

Use Bun 1.5.0 at the repository root:

```sh
bun install --frozen-lockfile
bun run build
bun run release:zip
```

Load the built `packages/opencode` directory with the workspace intact, or extract the standalone ZIP from `dist/release`. Choose one. See [security](SECURITY.md) and [contributing](CONTRIBUTING.md). MIT.
