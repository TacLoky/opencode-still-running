# Security policy

Report suspected vulnerabilities privately to the maintainers through the
repository's private security reporting channel if available. Otherwise ask
for a private contact without posting details. Include versions, platform,
impact and a minimal synthetic reproducer. Never submit credentials or raw logs.

The plugin runs inside OpenCode. Keep process metadata and command lines local.

- No telemetry, remote log forwarding, or data exfiltration. Redact secrets at
  capture, bound retention, and treat terminal output as untrusted text.
- Default to preview. Bind a short-lived, single-use confirmation to a specific
  session and reviewed tree. Recheck PID and start time for each process before
  action. Reject changed trees, weak attribution, unrelated sessions, protected
  processes, the monitor itself and denied permissions. Never auto-kill or
  elevate privileges. Report partial failures explicitly.
