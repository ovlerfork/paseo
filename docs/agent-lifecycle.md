# Agent lifecycle

Cross-cutting invariants for agent state, recovery, residency, parentage, settlement, archive, and queue tracks. For agent record storage see [data-model.md](data-model.md#daemon-database); for history sync see [timeline-sync.md](timeline-sync.md#owned-history).

## Recovery, residency, and cancellation

- **Restart recovery:** Off by default (`agents.resumeOnStartup`). Selects `running`-only candidates before anything repairs persisted status. Continuation is best-effort (a crash between saving intent and dispatching can lose or repeat a turn). Disabling recovery consumes pending intent; re-enabling does not revive old work.
- **Idle runtime cleanup:** `closed` means resumable without a live runtime, not archived or deleted. The idle period is 10 minutes for an agent of the built-in `claude` provider with a `parentAgentId` and one hour for every other agent. Reload closes the old runtime before resuming because an idle provider can hold an exclusive writer lock; close failure retains the runtime and blocks replacement.
- **Provider veto rules:** Optional `canStopRuntime()` can only veto collection (errors and timeouts keep ownership); returning `true` cannot override daemon blockers. A fresh idle period starts once protected work ends, with no deadline overriding a veto.
- **Cancellation contract:** `AgentSession` interrupt is idempotent and resolves only when the prior foreground turn can no longer run. If interruption rejects or times out, keep the active turn; accepting new work after an ambiguous interrupt creates a split-brain session.
- **Process ownership on connect:** Provider `connect()` must dispose any process it spawned if initialization, resume, or hydration fails before registration with `AgentManager`.

## Unread background results

Two results of background work can stay in the Codex process without the agent knowing: the output of
a command that ended, and a sub-agent's reply that arrived after the parent's last model request. The
daemon sends the agent one message about them. For a command it gives the session id, exit code and
command line, without the output. For a sub-agent it contains the reply, up to 10,000 characters.
Unread results do not keep the session open.

`providers/codex/unread-results.ts` decides what is unread:

- **After a completed turn**, a result is unread as soon as it arrives.
- **During a turn**, it is looked up when that turn completes. Codex does not report what the agent
  received, so this reads the thread's rollout file, from where it ended when the turn that started the
  work began. Only a command that outlived the call that started it is looked at: a tool result showed
  its session id while it ran, or every call that ran when it started had returned at least half a
  second before it ended. The second case covers scripts that do not print the id. A script that has
  not finished counts as still running. A command counts as read if, once it had ended, a call named
  its session id or the file it wrote to, or a script called `write_stdin` with an id it held in a
  variable, or if the end of its output shows up in any tool result. A reply counts as received if the
  model produced anything after Codex recorded it.
- **After a stopped or failed turn**, a result waits for the end of the next turn and is looked up
  then. What arrived during the stopped or failed turn is dropped.

Commands stopped through Paseo are left out whatever their exit code, and so are commands that exited
with -1, 130, 137 or 143. Only work of the main thread counts. Commands and replies in a sub-agent's own
thread are not announced, and they do not keep the session open.

The message goes through the agent's queue as `unread-command-output`, so results that arrive within
its two-second quiet window share one turn. If another turn starts before the message is sent, the
message is withdrawn and its results are looked up at the end of that turn.

The agent has a pending wake-up until the message is queued, and then a queued message, so agents that
wait for it hear from it after the message's turn or the turn that took the message back. The reply
they get (`getLastAssistantMessage`) starts with the replies of the turns they have not heard about.
An agent that was already reported as finished when a result arrives is reported a second time, with
only the new reply. This is always so for a sub-agent's reply. It is also usual for a command that
outlives the turn, because Paseo lists such commands only a moment after the turn has ended.

Limits:

- Codex takes an ended command off its list up to 100 ms before it reports the end. If Paseo reads the
  list in between, an agent that waits for the command is told before the message is queued, and a second
  time after the message's turn.
- If another turn starts while the daemon is still looking for unread results, agents that wait get only
  that turn's reply, without the replies before it. This also happens when nothing turns out to be unread.
  The check usually takes some tens of milliseconds, and up to 10 seconds if Codex does not answer.
- Work started in a turn that only answers such a message does not lead to another message by itself,
  which prevents loops. It is looked at after the next other turn, and lost if the session closes first.
- Each result is announced once. If the agent does not read a command's output then, the output is lost
  when the session closes.
- If the rollout file is missing, has another format, or Codex does not say within 10 seconds where it
  is, nothing is sent about the results that had to be looked up, and the daemon logs why. Results that
  arrived after a completed turn are still announced.

## Relationships

- **Tab vs archive split:** Closing a root-agent tab archives globally. Closing a subagent tab is layout-only (clears that client's `paseo.open-agent-tab.<client-id>` label). Parent archive detaches instead of cascading any child in another workspace or with any `true` open-tab label.
- **Detach semantics:** Detach clears `paseo.parent-agent-id`, `paseo.parent-server-id`, and every open-tab label, and deletes parent-bound subscriptions (`boundToParent: true`) while preserving explicit peer subscriptions. Closing a still-open detached tab therefore archives it immediately.
- **Workspace ancestry:** `parentWorkspaceId` is informational only; archiving a parent workspace preserves its children's records and parentage.
- **Setup ownership:** Setup belongs to the workspace, never the chat timeline. Output is read from per-command snapshots, never concatenated into timeline rows.
- **Subscription settlement:** Durable edges live in `paseo.db` ([data-model.md](data-model.md#agent-subscriptions)). `finished` emits only when a target settles to `idle` with `waitingOn === 0` (no active turn, pending permission, provider background work, active watch, queued prompts, or reachable awaited work). Reachability is cycle-safe so mutual watches cannot inflate `waitingOn`. Heartbeats (`countsAsRunning: false`) do not hold settlement.
- **Loop and noise controls:** A turn triggered solely by an `agent-notification` from subscriber `S` does not emit `finished` back to `S`. Direct reporting via `send_agent_prompt` with no further non-reporting tool calls skips the redundant `finished` notice while keeping the subscription. Errors, permissions, and active closures are never suppressed. Permission requests are checkpoints, not the end of the subscription.
- **Delivery and queue invariants:** Messages persist with a receipt before provider dispatch (cap 100 per recipient). One ordered queue per recipient prevents overtaking. Direct human `steer` or `interrupt` runs immediately without sweeping queued rows. Stop holds admitted messages until reopened by a direct non-command prompt, a new message, or Send now. Out-of-band slash commands run alone without ending the turn.
- **Provider switches and compatibility:** `agent.provider.switch.request` sends no prompt. A pending permission always blocks the switch. A running turn blocks it unless the caller requests an interrupt, which waits for target availability (not a Stop, does not hold the queue). A queued `send_agent_message_request` with `providerSwitch` (`activeTurnBehavior: "queue"`) splits the queue around the switch. Shutdown sends nothing new (waits only for in-flight dispatches). Hosts without `agentActiveTurnBehaviors` read an agent sender's `steer` as `queue`. Hosts without `nonAgentMessageQueue` refuse non-agent `queue` before sending.
- **Provider-managed children:** Providers own their native runtime; Paseo records a row only for tracking and archive cascade. Do not treat provider thread IDs as Paseo agent IDs.

## Background visibility

`background` (`agent.background || workspace.background`) is fixed at creation and controls discovery only. Background agents remain ordinary durable agents for history, hooks, parentage, notifications, archive, and recovery.

- **Capability gating:** Sources without `background_agents` receive workspace-only visibility on inclusive reads (older apps auto-open a tab per root agent and would spam tabs per helper run).
- **Canonical collections:** Sequenced directories keep complete collections; filtered reads must never replace them. Inclusive and default observations use separate cursor scopes.

### Private daemon helpers

Branch-name and commit-message generators use disposable unpersisted runtimes excluded from public discovery and plugin hooks. Exact-ID results remain briefly after archive to cover completion before a waiter attaches.

## Archive

- **Shared archive lane:** One lane per workspace across all connections. Requests enqueue before their first `await` so arrival order wins (an undo sent right behind an archive cancels it).
- **Point of no return:** Deleting the worktree directory is irreversible on undo; later undo recreates the worktree through workspace recovery.
- **Projectless folder order:** On restore or undo of a projectless workspace, recreate `$PASEO_HOME/workspaces/<workspaceId>` **before** unarchiving the record. The reconciler immediately re-archives an active managed workspace whose folder is missing.
- **Archive heads invariant:** `archive.agent` and `workspace.archive` heads rebuild only on row-affecting mutations. Streaming agent writes must never read or rebuild heads.
- **History resume purpose:** Catch-up may use a runtime-only `history` resume that releases the provider process after replay and never loads or unarchives a native thread.

## Workspace activity

- **Per-workspace status:** Compute workspace status per `workspaceId`, never `cwd`. Root agents and cross-workspace subagents contribute normally; same-workspace descendants contribute only `running` to their nearest ancestor.
- **Provider child liveness:** Only the parent's live runtime makes a provider child `running`. Stored `running` status does not count toward workspace activity or keep the parent alive.
- **Attention and `updatedAt` trap:** Background resume must never forge `attention` or `updatedAt`. Persisted `updatedAt` is used to re-derive `statusEnteredAt` on the next daemon start.
- **Failed bucket:** Follows unread `error` attention, not lifecycle status. Every new failure raises `error` attention and replaces unread `finished` attention. Subagent track marks follow lifecycle status instead.

## The queue track

The queue track is the host-owned `agent.queue` synced collection for the open agent. Hidden panels release their subscription while retaining last rows.

- Direct sends leave queued rows in place.
- Send now promotes as `interrupt` only when send behavior is `interrupt`, and as `steer` otherwise.
- Edit withdraws the row before replacing the draft; if dispatch already started, the draft stays unchanged.
- Hosts without `server_info.features.agentMessageQueue` omit the queue track and send `queue` as `steer`.
