# Still Running?

[简体中文](README.zh-CN.md) · OpenCode Desktop · v0.1.0

**The conversation is closed. Why is it still running?** A dev server, watcher or other child process started by OpenCode can keep using CPU, holding memory or occupying a port after you leave a conversation. Still Running? shows what is running across local conversations and lets you decide what to stop. It adds no web service and never cleans up automatically.

This is a spontaneous Vibe Coding project, made entirely with the help of neon/6.3a/opus5.5.

## Install on Desktop

1. Download `opencode-still-running-v0.1.0.zip` from Releases, not the GitHub source archive. Optionally compare its SHA-256 with `SHA256SUMS`. Extract once to a permanent location. The folder containing `package.json` is the plugin; no npm install or build is needed.
2. In your global OpenCode `opencode.json` or `opencode.jsonc`, append the folder URI to the existing `plugins` array. Example only: replace the drive and directory. Keep other settings. Do not register the manifest or a second copy.

```json
{ "plugins": ["file:///X:/Plugins/opencode-still-running"] }
```

3. Save. Expand the sidebar and click **OpenCode后台 → 管理** at bottom left, or use `/procscope` from Home or a local project. To disable, remove only this entry and save. Once unloaded, remove the extracted folder to uninstall. Disabling monitoring does not stop jobs.

## What you can see and control

- **全部后台** groups processes into trees across conversations. Expand a branch or select a row for PID, CPU, resident memory, age, listening ports and owner when known. **未关联** includes jobs without a known conversation.
- The sidebar warns about processes left behind by closed conversations. Use `/orphans` to inspect **已关闭残留**. A warning is a reason to check, not proof that a job is disposable.
- Only reliably attributed trees are eligible for termination. Unknown, weak, protected or mixed-owner trees are read-only. Review the exact PIDs before confirming; cancel if unsure. Normal termination can escalate; force can lose unsaved work. A changed tree or process identity requires a new preview.

## Scope and limits

Tested on Windows with OpenCode Desktop 2.6.6 (experimental GUI contract 1.22, Chinese UI). Linux and macOS collectors have not received equivalent Desktop validation. This is not a system-wide task manager. It follows descendants of the local OpenCode service, previously seen survivors and, on Windows, recognized same-user PTY jobs. Other runtimes, remote work and custom PTY layouts may not be visible.

Permissions, short jobs and detachment before sampling can leave gaps. Archive/delete or a corroborated tab closure can mark a conversation closed. Closing the last tab or several tabs together, multiple windows and incomplete ownership data can prevent detection. Losing focus alone does not mean a job is abandoned.

The optional terminal UI uses the server and `./tui` entries together (typed against OpenCode 2.4.2). Its sidebar counts trees, not individual processes. `/orphans` and its alias `/procscope` open the attributed-tree view. It is not the Desktop global view and requires compatible host Solid/OpenTUI peers.

## Build from source

Use Bun 1.5.0 at the repository root:

```sh
bun install --frozen-lockfile
bun run build
bun run release:zip
```

Load the built `packages/opencode` directory with the workspace intact, or extract the standalone ZIP from `dist/release`. Choose one. See [security](SECURITY.md) and [contributing](CONTRIBUTING.md). MIT.
