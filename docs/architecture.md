# Native plugin architecture

Still Running? ships one package. Desktop loads `./gui-experimental` (contract
1.22) and the server entry; the TUI has a separate `./tui` entry. The `procscope`
runtime name, RPC namespace and internal workspace names are compatibility IDs,
not packages users need to install. See the [OpenCode wire contract](opencode-protocol.md).

## Visibility comes before attribution

The server samples processes observable from the current local OpenCode service.
Desktop shows those trees across conversations, including unassociated jobs.
Resource usage and listening ports help identify a job; they do not establish
ownership. This is neither a machine-wide inventory nor a view of other services.
In v0.1.1 both clients flatten the snapshot into process rows, hiding host
wrappers and counting visible top-level rows as trees. Desktop also supports
folding, paging and an unlinked-only filter. The TUI has all and leftover views.
Both count leftovers by process, independent of the later confirmation alert.
For verification status see the [acceptance checklist](acceptance-0.1.1.md).

`opencode-still-running` provides the server hooks and OpenTUI entrypoint. `@procscope/protocol` supplies strict, dependency-free Standard Schema v1 validators. `@procscope/collector` samples the OS and GPU and enforces termination guardrails. `@procscope/core` attributes process trees, tracks sessions and retains bounded metrics and log tails in memory.

The server tags shell environments and prefers exact OS identities and run tokens over timing. A shell event timestamp is only a hint: the collector must resolve the actual start time. Ambiguous launches do not get a guessed tool ID. Previously observed descendants retain their owner after detaching. Process identity is PID plus start time, not PID alone.

## History

The server keeps numeric frames in memory. The default timer waits 1.5 seconds
after a sample with an attributed process and 5 seconds otherwise. Other
requests can trigger samples. At most one frame survives per wall-clock second;
an initial empty frame may be replaced by a live one. A backward clock jump
to an earlier second clears retained frames. The store evicts whole frames at
901 frames or 180,000 entries (including global aggregates), whichever bound
would be exceeded first.

Each point sums observed values over the subtree **at that sample**, keyed by
PID and start time. Global history sums the sampled forest, not just visible
rows or the current filter. Missing contributors are skipped, not estimated.
Desktop renders 30 time buckets (12 in narrow layouts) per metric, taking
the peak in each and scaling to the largest observed value in the window.
The TUI does not render history.

## Closure and termination are separate decisions

Archive and delete events are direct evidence. Clients send explicit removals;
the server does not infer them by subtracting open IDs.

- Desktop needs a tab change and a stable follow-up observation. Surviving
  session tabs must retain their identities and agree with the open and routed
  local sessions. One or more sessions can disappear. A visible draft can
  corroborate the last session closing; an empty window cannot. Inventory
  lag and read errors retain the last trusted baseline and pending event.
  Normal polling resumes the comparison after the inventories agree.
- The TUI requires two matching observations of a reduced tab set with a
  surviving active session. Disabled tabs and a missing last tab are not proof.
- The server checks each client's prior inventory and vetoes a removal if any
  recorded window still reports that ID. Reports are not a complete window
  registry: an unseen client cannot veto a close, and a stale report may suppress
  it. A returning ID reverses only a tab-based closure, not archive or deletion.
  Per-instance sequence numbers fence delayed updates and acknowledgements.
  The reporting window replaces its own prior vote before the veto check.
  Beyond 128 observers the engine withdraws and disables tab-only warnings
  rather than dropping a potentially active window.

The default suspicion and confirmation thresholds are 1 and 3 seconds after
closure, evaluated at sampling time. A surviving job may still be intentional.
Warnings do not authorize termination. Unassociated, weakly attributed,
protected and mixed-owner trees are read-only.

Eligibility requires the same owner throughout the subtree, confidence of at
least 0.95 and `pid-lineage`, `inherited-detached` or `env-token` evidence.
The preview binds session, PID, start time, force mode, candidate identities
and parent links. The terminator returns identities from the exact sample
it checked. The server compares them with the attributed tree before issuing
a token. Both UIs match the entire unfiltered subtree against that plan,
not just its PIDs or count. Execution requires manual confirmation, rechecks the live
tree and works children first. An unsafe change can halt an operation after
some children have exited. See the [security policy](../SECURITY.md).
