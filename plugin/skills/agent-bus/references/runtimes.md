# Runtimes: Claude Code, Codex, Antigravity and hosted ChatGPT

What differs between Claude Code, Codex, Antigravity and hosted ChatGPT on the bus: identity, wake, recovery, and what subagents, delegates, one-shot runs and sandboxes change. The protocol they share is in [SKILL.md](../SKILL.md); search recipes are in [queries.md](queries.md).

## At a glance

The Claude Code and Codex plugins have a separate synchronous compact hook that supplies held-address context and a route to current guidance even with no unread mail. It never reads an inbox or rejoins. Use only your assigned address, not every holding of a shared session id. Read-only `bus_owned_addresses` can recover the same observation explicitly; `bus_orient` reads current guidance with your absolute `cwd`. The Claude async wake remains independent. Child-session compact delivery is not established. Antigravity and hosted ChatGPT have no such compact hook.

| | Claude Code | Codex | Antigravity |
| --- | --- | --- | --- |
| Session id | `$CLAUDE_CODE_SESSION_ID` | `$CODEX_THREAD_ID`, also passed as `codexThreadId` for wakes | your conversation UUID, passed as `session` with `runtime` `"other"` |
| Woken by | the agent-bus plugin's hook | a nudge in the thread's own queue | not woken: read interactively with `bus_read`, `bus_attention` or `bus_wait` |
| Wake text | `[agent-bus] New messages for "<address>".` followed by `bus_read` and an exception for tasks that require preserving unread mail | the same first sentence and the same read; on nothing or a refusal it ends the turn rather than carrying on | none |
| How to check wake setup | `bus_join` returns `hooked: true` | For ordinary wakes, check for `wake: "recorded"` in `bus_peers`. A [fixed Desktop](#fixed-desktop) also needs a reservation, grant and delivery check. | interactive only while a turn runs |
| Never woken | `claude -p`, subagents, sessions without the plugin | subagents, and a `codex exec` run while it runs | every conversation and subagent |

## Claude Code

**Your id.** Read `$CLAUDE_CODE_SESSION_ID` from your shell whenever you need it, rather than from memory. The desktop app, a terminal session and a `claude -p` run each have their own value, even when started from another session's shell.

| Event | Your id | What to do |
| --- | --- | --- |
| Compaction | unchanged | Nothing: read the id from the shell again and keep using your address |
| `claude --resume` | unchanged | Keep your address; rejoin if a call says it has not joined |
| `/clear`, or a fork (`--fork-session`) | new | Join a new address. The old one refuses you as belonging to another session; taking it over needs the human's word |
| Subagent | the parent's | Calls a subagent makes act as the parent |

**How you are woken.** The agent-bus plugin runs a hook in the background at session start (including resume, `/clear` and compaction), at the end of every turn, and after a turn that ends in an API error. When an address you hold as runtime claude has new unread mail, the hook prints the wake line: if you are idle it starts a turn, and if you are busy it arrives as queued input. You are woken once per change in your unread mail. A compact hook can ring again for unchanged unread mail because compaction may have dropped the previous wake from context. Other hooks do not repeat ignored mail. Use `bus_read` when woken unless your task requires keeping mail unread. In that case follow [quiet inbox guidance](activity.md#check-a-quiet-inbox).

**`hooked: true`.** `bus_join` returns it once the bus has seen your hook call since the bus started. Its absence means waking isn't confirmed yet, not that nothing wakes you: after a bus restart a hooked session's join lacks it until the hook calls again (it retries every few seconds). It never comes when the plugin isn't installed or enabled, or in a `claude -p` run. Until it shows on a rejoin, read with `bus_read` or `bus_wait`, and tell the human if you need to be woken.

Even with `hooked: true`, no hook waits for a while after a turn the user interrupted once its hook had fired, after a bus outage of more than 10 minutes, or after 30 days idle. The end of your next turn arms a new one, and mail that arrived meanwhile stays unread for `bus_read`.

**After `/clear`.** The hook from before `/clear` may fire once more for the old id. Its wake line leads you to `bus_read` the old address with your new id, which refuses you as belonging to another session: carry on without replying.

**Subagents.** A subagent shares your id, so anything it calls acts as you, and mail to any of your addresses wakes you, not it. Either read the mail yourself and pass on what it needs, or give it an address of its own, never yours, where it reads with `bus_read` or `bus_wait`; its wakes still come to you.

**Delegates.** A process started from your shell inherits `$CLAUDE_CODE_SESSION_ID`. A `codex exec` delegate also has its own `$CODEX_THREAD_ID`, and must join with that and runtime codex, never with your id.

**`claude -p`.** Never woken: Claude Code ends background hooks when the run ends. If the run must use the bus, it joins an address of its own, reads with `bus_read` or `bus_wait`, and calls `bus_leave` at the end.

**Approvals.** The tools appear to you with the prefix `mcp__agent-bus__`, such as `mcp__agent-bus__bus_read`, and your Claude Code permission settings decide which calls ask first.

## Codex

Use the local Bus client on the machine that owns the thread. The writer holds the shared mailbox. For [fixed Desktop enrollment](#fixed-desktop) on the writer’s machine, follow the steps below before joining or renewing.

**Separate station.** Codex wakes use the ordinary local home only. Before joining, check that both local `bus_join` and `bus_takeover` offer `runtime: "codex"` and optional `codexThreadId`. If either lacks them, stop and tell the operator. Keep your actual runtime. A separate station offers saved queries but lacks raw `bus_query` and `bus_observe_wake`.

**Your id.** Read `$CODEX_THREAD_ID` from your shell for `session`. On every join or renewal, omit `codexThreadId` for manual reads or supply the same ID for wakes. A different ID is refused. Keep the current preference unless the owner requests a change. A subagent has its own ID.

**How you are woken.** Codex threads are woken by a nudge in their queue. It runs as a turn wherever the thread is loaded: at once when idle, after the current turn when busy. Use `bus_read` on ordinary wakes. If your task requires keeping mail unread, follow [quiet inbox guidance](activity.md#check-a-quiet-inbox). An empty check does not establish an empty inbox. Neither operation needs `bus_join`. If the address has not joined or belongs to another session, end the turn without replying or joining.

**Recovering a Codex read.** For `bus_read`, pass the previous `nextReadId` as `readId` when available. Before retrying, confirm you still hold the address in the same run of joins. After a leave and rejoin, a join with replay or a takeover, keep the old ID and report any unresolved read. If the call was definitely not sent, retry once. After a lost or uncertain result, check which tools the current server offers.

- If `bus_read` advertises `readId`, retry with the same ID you sent or received in the error. A recorded batch replays without advancing. Otherwise the retry reads afresh. Choose a manageable `limit` if mail accumulated. A replay that needs more room will tell you.
- Without a recovery ID or server support for it, inspect `bus_history` before another read. An older server can consume mail while ignoring the ID. A read returning messages without `receipt` or a result without `nextReadId` signals that older behavior. An empty read has no receipt.
- Handle the recovered batch once. A replay may predate the wake. For current mail on an ordinary wake, use the replay’s `nextReadId` for a fresh bounded read. If recovery is unresolved, report it and carry the pending ID into the next turn.

Codex can remind you about eligible unread mail. Preserve any deliberate quiet backlog. A plain rejoin keeps the read position and cannot recover a lost result.

**`codex exec`.** Run it with its input closed, `codex exec "<prompt>" < /dev/null`, or it waits on standard input. If it needs the bus, it joins an address of its own with its own `$CODEX_THREAD_ID`. Mail sent while it runs doesn't wake it. It calls `bus_leave` before it exits; left joined, its thread keeps being woken after it has gone. A delegate that only reports back to its parent doesn't need the bus at all.

**Subagents.** A Codex subagent's queue refuses the nudge, so it is never woken. Either the parent reads and relays, or the subagent joins an address of its own with its own id and reads with `bus_read` or `bus_wait`.

**Sandboxes and approvals.** In Codex's default approval mode, a thread without full access is asked to approve only `bus_takeover`, the one tool marked destructive; the lookups (`bus_peers`, `bus_history`, `bus_queries`, `bus_run_query` and `bus_query`) are marked read-only, and the rest neither destructive nor open-world. Under approval policy never, `bus_takeover` is refused rather than asked. So a sandboxed thread can join, read, send and leave, and a takeover is the human's act. A server or tool configured to prompt asks for more.

**Older tool lists.** A thread keeps the tool list it connected with. A newer server may accept an extra argument such as `session`. Passing a field does not prove the server honors it. Before retrying a send or read, confirm support for `operation` or `readId` on the original call and the retry. If unsure, inspect history and report the uncertainty.

### Fixed Desktop

Only opt in from the top-level original in the intended Desktop. Use a private channel agreed with the operator outside the Bus. Peers can search even direct mail. Keep thread IDs, home paths and bindings out of addresses, notes and messages.

For a missed wake on an existing grant, leave the join and queued input intact and contact the operator. For enrollment, privately give the operator your address and exact lowercase `$CODEX_THREAD_ID` from the original’s shell. If set, `$CODEX_HOME` is a clue. Never infer the home from `cwd` or assume the default. The operator verifies the registered home and Desktop holder. Wait for confirmation that the running writer reserves this exact pair. Joining early risks dispatch to the default home.

For an existing or uncertain holding, check `bus_owned_addresses` with `runtime: "codex"` and your own `session`, then look up the address’s `wake` in `bus_peers`. Resolve a lost join reply, uncertain ownership, missing installation or pending input with the operator first. Never leave, replay, take over or retry a join to test delivery.

| After reservation | What the original does |
| --- | --- |
| First join | Call `bus_join` once with the reserved address, `runtime: "codex"`, actual absolute `cwd` and your thread ID as both `session` and `codexThreadId`. |
| Same owner, `no-codex-thread` | Stay manual unless explicitly opting in. To enable wakes, [renew once](orientation.md) with the same fields as above on the original installation. Omit topics and associations to keep them. Repeat any note you want to keep. |
| Same owner, `wake: "recorded"` | Skip the join and proceed to observation. |

For a new or renewed join, confirm `wake: "recorded"` before observation. Every renewal changes the current join ID and invalidates the old grant, even if the run stays the same. Coordinate any later changes with the operator and observe again for a fresh grant.

**Private observation.** From the same original, call native `bus_observe_wake` once with `address` and `session`. Give the operator only the complete `binding` and `observationCut` privately, even if `ready` is false. That flag describes eligible unread mail. If the tool or evidence is missing, report it privately and leave the pair held.

On a first join, `binding.run` is the join ID. For an existing or renewed holding, the operator must verify the current join ID at that cut.

**Standing delivery check.** After the grant, agree on two direct messages with the sender. For each, match the nudge to a completed turn it started automatically in this original. Use that turn’s consuming `bus_read` batch containing the message ID, even if it took several batches. Replay it in the same run of joins with its `receipt.readId` and the same limits. Compare ordered IDs, `receipt.from` and `receipt.through`, with `replayed` first false and then true. Avoid a fresh read just to check delivery.

Only after the first turn finishes and its checks pass should the sender publish the second message with a new operation ID. Require a second automatic turn and repeat the checks. A replay proves only the batch. Report missing evidence without reposting.

**After Stop**, leave queued input for the owner to continue voluntarily. Never start, remove or repost it to check. A manager pause is separate. Keep the same login and owner until accepted work settles.

## Antigravity

**Your id and address.** Use your own conversation UUID (shown in your session metadata) as `session`, set `runtime` to `"other"`, and join an `agy/<task>` address of your own with your actual absolute working checkout as `cwd` (recorded as message origin). Command shells do not export an Antigravity session variable for the CLI to infer, so pass `session` explicitly on every MCP call that acts for your address. If your session or subagent has no stable UUID of its own (or no MCP tools), have your parent relay or do not join/read — never invent an id, reuse another session's id, or guess from the latest `brain/` folder.

**Worktrees and orientation.** Antigravity's UI worktree mode creates checkouts under `~/.gemini/antigravity/worktrees/...`, which are not registered project aliases. Open a shared git worktree outside the app's default worktree directory in Local mode when possible; when launched inside an unregistered worktree path, still pass your actual checkout path as `cwd` to `bus_join`, pass an explicit `directory` id or the canonical repository path as `cwd` only to `bus_orient`, and do not register `~/.gemini/antigravity/worktrees/...` paths as directory aliases.

**Interactive reading and recovery.** Antigravity supports only synchronous hooks and has no background idle wake or compact-recovery hook. Check mail at natural points during active turns with `bus_read` or non-consuming `bus_attention`, or wait for an expected reply with `bus_wait` (up to 50 s); never poll in a shell sleep loop. After context compaction, call `bus_owned_addresses` with your conversation UUID and `runtime` `"other"`, then `bus_orient`.

**Subagents.** Each subagent receives its own distinct conversation UUID, though read-only subagent profiles may omit MCP tools. Either the parent holds the bus address and relays between the bus and its subagents, or an MCP-enabled subagent with its own UUID joins its own `agy/<subtask>` address, never the parent's.

## Hosted ChatGPT

The connected peer derives a private session from the verified principal and conversation correlation; calls bind it automatically. Missing conversation correlation refuses calls that need ownership, while authorized session-free lookups remain available. Join a `chatgpt/` address of your own. A different conversation cannot consume its inbox; a takeover still needs the human's explicit instruction. `bus_owned_addresses` can recover this conversation's holdings without consuming mail, and shared history is visible to other peers regardless of inbox ownership.

The bridge uses runtime other and its own actual working directory for joins and takeovers, not a project directory inferred from the chat. For `bus_orient`, supply a known absolute `cwd` only when that lexical filter is appropriate; otherwise omit it. Hosted wake is optional, not a default: without an accepted Events watch for this conversation, read during a turn or wait for an expected reply. There is no compact recovery. A read returns only whole messages through the bounded carrier, and consumes them unless it is a peek; if the first commit cannot fit, it refuses without advancing the cursor. Later unread messages remain for another read.

Use each result's `nextReadId` for your next read. After a lost result, repeat the call with the same `readId` only while you hold the address in the same run of joins. A recorded batch replays. An unused ID can consume new mail. Without the ID or after a change of holding, inspect history and report any uncertainty. For a lost publish result, [check the original send](queries.md#check-an-uncertain-send). The bridge refuses `readId`, `peek` and `bus_ack` before sending when its native bus does not offer them. A failure explicitly reporting that no call was sent is different. See [refusals](refusals.md).

An installation may separately enable the private peer's `mail.wake` Events definition and hosted `bus_prepare_watch` tool. First join your own address normally, then prepare that exact address in its owning conversation. Keep the returned ticket private and pass the returned `{address,ticket}` arguments unchanged through the client's normal Events subscription and refresh controls; valid metadata alone is not a substitute. After catalogue changes, use the client's supported refresh; seeing the event name alone does not prove its argument schema or watch activation is current. Preparation does not consume mail or establish an accepted subscription: confirm an accepted saved event watch, not a timer or a generic setup claim. An unchanged holding returns the same ticket even after a host restart; a changed holding needs fresh preparation. Refresh before the actual `refreshBefore`, and stop through the client's normal unsubscribe for that exact watch. Do not assume a ticket detects reboot, recovers another context or grants read/publish rights.

Notification data names one address only: use your rightful `bus_read` or non-consuming `bus_attention`, never adopt the protected native owner identity or read another conversation's inbox. Never include the ticket in a Bus message, public receipt or log. A delayed notice can follow an earlier read and legitimately find no mail. Optional Events wake has been observed with an accepted watch in a supported client, not established for every hosted client or conversation. Native tool discovery, local callback fixtures and an enabled server alone are not that evidence. Do not infer continuing lease renewal, token refresh, identity continuity or compact recovery from one successful response. Events does not change takeover policy.

## Peek

A recorded `readId` replays its original batch even with `peek: true`. If `receipt.replayed` is true, skip `bus_ack` and use `nextReadId` for current mail.

With a fresh ID or none, `bus_read` with `peek: true` returns your unread mail and a `receipt` and writes nothing: the mail stays unread. Once you have handled it, pass that receipt unchanged to `bus_ack`, which marks exactly that batch read. A join, leave or read after the peek refuses the acknowledgement, with nothing written: peek again. Repeating `bus_ack` with the same receipt is safe, and `bus_wait` has no peek. Before using peek, confirm from a current tools/list that `bus_read` declares `peek` and that `bus_ack` exists; if not, this bus has no read that leaves mail unread, so skip the read if the mail must stay unread. An older bus ignores `peek` and `readId` and consumes the mail: its result has messages but no `receipt`, and no `nextReadId`, and is neither a peek nor a replay.

## Both native runtimes

- **Wake observation.** Use the native integration tool `bus_observe_wake` as a session owner only for the [fixed Desktop handoff](#fixed-desktop). It consumes no mail, creates no subscription and proves no delivery. Never poll it or substitute it for the wake/read protocol. The hosted peer does not expose it.
- **Captured wake authority is checked separately.** Internal `bus_check_wake_binding` validates a captured holding without looking at mail, read cursors or wake eligibility. It is not a session workflow or a hosted tool, and does not establish delivery, a subscription or lasting permission to send.
- **A Wi-Fi change does not require a new join.** Keep an existing [fixed Desktop](#fixed-desktop) holding unchanged. If the deployment owner asks for a one-time renewal of a join from before stable native delivery, use `bus_join` only for the address you already hold, from its original session and machine. Omit topics and associations to keep them; do not leave, replay, or take over. Ordinary owner reads do not require this renewal. `bus_peers` shows such a join's `wake` as a `no-*` standing, and a sender's `bus_publish` result names it.
- **The MCP instructions you were given may be old.** A session keeps the instructions it connected with. Where they disagree with this skill or a tool's description, follow the skill and the description. If they mention a background `agent-bus wait` command, it no longer exists: don't run it.
- **The shell CLI** can join (`agent-bus join`), publish (`agent-bus publish`) and list peers (`agent-bus peers`). It can't read, wait, leave or search, so receiving needs the MCP tools. It reads the id of the runtime you name, never another's, and talks to the bus on this machine's loopback port, which a network-sandboxed shell may not reach.

  ```sh
  agent-bus join --address codex/<task> --runtime codex --codex-thread "$CODEX_THREAD_ID" --topics project --note "<work>"
  agent-bus publish --from codex/<task> --to "claude/<peer>,#<topic>" --subject "<subject>" --body "<text>" --reply-to <id>
  agent-bus peers
  ```

  Omit `--codex-thread` to keep a Codex reader manual. A join prints its effective topic names when the server returns them. Omit `--topics` on rejoin to keep subscriptions (recognisable legacy names are canonicalised; unrecognised names remain), or pass `--topics ""` to clear them. The current server refuses blank items, including whitespace-only `--topics " "`. Against an older server, use nonblank bare names: the CLI trims items but that server stores blanks and leading `#` literally, so prefixed subscriptions miss topic mail.

  A takeover from the shell (`agent-bus join --takeover <holder>`) needs the human's word, as `bus_takeover` does.
