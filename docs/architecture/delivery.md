# Delivery: how mail reaches each kind of session

How agent-bus wakes the session that holds an address when the address has unread mail: the Claude Code hook, the Codex nudge with its borrow, removal, eligibility and reconcile, and why interactive clients such as Antigravity read during turns instead. Addresses, ownership, the ledger and cursors are in [messaging](messaging.md); where each process runs, in [topology](topology.md); what `serve` may touch and what it trusts, in [connections](connections.md); the tools and configuration, in [interfaces](interfaces.md). The Codex, Claude Code and Antigravity behaviour this rests on is in [platforms](../platforms/README.md).

Check [whether a session can be woken](#will-a-session-be-woken), then [whether its unread mail qualifies](#when-unread-mail-doesnt-wake-inactivity-and-mutes). Follow [the path from send to read](#how-a-message-moves) or go to the [wake rules](#rules).

## What it does

### Waking is separate from delivery

A wake signals eligible unread mail for an address. Native wake text and hosted notice data name the address and carry no message text. The owning session reads the mailbox from its cursor under the address's lock. Losing, ignoring or repeating a wake leaves that position intact (rules 1 to 3). [Messaging](messaging.md#reading-and-cursors) covers reads and acknowledgements.

### Who runs delivery

The [writer process](../../apps/agent-bus/server.ts) starts the [MCP endpoint](../../apps/agent-bus/src/local-host.ts) and [local reconciliation](../../plugins/server/local/reconcile/src/index.ts) with one verified store and one [coordination provider](../../resources/coordination/providers/memory/index.ts). Both plugins bind the same [Bus service](../../services/bus/src/client.ts) in the server role. The provider supplies two sets of address permits, the query pool and the shutdown signal. The service constructs the writer, wake holds and ranked continuations once, before binding either caller. A second service instance would split that state. Only reconciliation can request a native delivery pass.

Service construction and interactive calls leave Desktop reservations and switch control alone. In switch mode, the first authorized switch request or reconciliation attaches the handler once. Each visit uses the current connection, which can change after a switch. In fixed Desktop mode, the first reconciliation [reserves the configured pairs](#rules).

Ownership changes acquire the claiming permit before the exclusive permit. Sending takes only the claiming permit. Reads, acknowledgements, delivery and [attention](../../services/bus/src/service/modules/mailbox/model/policy/attention.ts) share the exclusive permit for one address. A wait releases it between reads. Other addresses can proceed independently.

The writer creates one [mailbox access policy](../../services/bus/src/service/model/policy/mailbox-access.ts) for owner reads and wake delivery. Both use the same ledger position and share evidence of empty scans. When an acknowledgement advances the position, the previous hint becomes invalid. An imported holding without an installation can authorize a manual read on its proven source. Wake delivery still requires a local join.

The [mailbox module](../../services/bus/src/service/modules/mailbox/model/policy/reader.ts) decides which whole groups to serve, how to acknowledge them and how to replay a recorded read. Each pass checks the current owner and installation. Replay reconstructs the batch under its original subscription. A new acknowledgement uses the position and subscription from the peek. When a wait expires after an acknowledgement has started, its error carries the read ID so the caller can recover the outcome.

Before listening, the writer opens the existing store and verifies its binding. The first commit read has the same deadline and response limit as later incarnation checks. When shutdown begins during startup, the writer signals Habitat and awaits the original start. Only the [store provider](../../resources/store/providers/fluree/index.ts) opts into interruptible acquisition. It closes its partial scope before returning a failed or interrupted read. If activation wins the race, the writer stops the process it received. A concurrent startup or cleanup failure stays visible without exposing the underlying cause.

The [store provider](../../resources/store/providers/fluree/index.ts) resolves the ledger and read-only gateway from the same verified connection. Its Effect context stays inside the provider. The [Bus service](../../services/bus/src/client.ts) binds those dependencies once per writer. The requesting installation shares a single scan permit. On the serving installation the [local host](../../apps/agent-bus/src/local-host.ts) opens the bound scan socket after the HTTP listener and closes it when that host stops. The store stays open until its last borrower releases it.

[Reconciliation](../../plugins/server/local/reconcile/src/index.ts) receives only the existing change stream. It subscribes before its first pass. One queued signal covers changes during a pass because the next scan reads the ledger. A failed scan retries on a later signal. The writer checks liveness on its own [schedule](#timeouts-and-schedules), independent of ledger polling. It exits if the listener or local driver has terminated. The HTTP health response only confirms listener availability.

On shutdown the application closes admission and stops reconciliation. Ending the notification source lets idle waits finish without canceling a read that is already acknowledging mail. The host awaits admitted work before releasing shared resources. The writer then checks the provider outcomes. A failed release adds a generic cleanup failure to the shutdown result without exposing the provider cause. A disconnected client can still need [read recovery](interfaces.md#bus_read).

### Will a session be woken?

Routing determines what the address can read. The [wake law](#when-unread-mail-doesnt-wake-inactivity-and-mutes) determines which unread messages qualify for a wake. Native wake work runs on the installation recorded by the latest join (rule 4). The session's runtime and launch determine which path is available.

```mermaid
flowchart TD
  mail["Mail written to the ledger"] --> joined{"Address joined?"}
  joined -- "No" --> none["No wake;<br/>mail stays in history"]
  joined -- "Yes" --> eligibleMail{"Any unread mail passes<br/>the wake law (rule 17)?"}
  eligibleMail -- "No" --> held["No wake for this mail;<br/>held-back mail stays unread"]
  eligibleMail -- "Yes" --> runtime{"Runtime it<br/>joined with"}
  runtime -- "claude" --> plugin{"An armed plugin hook on<br/>the joined installation?"}
  plugin -- "Yes" --> hook["Its hook can wake it:<br/>at once if idle,<br/>as queued input if busy"]
  plugin -- "No" --> poll["Not woken: it reads with<br/>bus_read, or bus_wait in a turn"]
  runtime -- "codex" --> tid{"A top-level thread, joined<br/>from this machine with<br/>its own thread id?"}
  tid -- "No, or a subagent" --> poll
  tid -- "Yes" --> route{"Which route?"}
  route -- "Held or unverified" --> poll
  route -- "Fixed Desktop" --> owner{"Assigned original open<br/>in that Desktop?"}
  owner -- "No" --> poll
  owner -- "Yes" --> queued["Post to that home only.<br/>Desktop controls execution,<br/>including after Stop."]
  route -- "Ordinary" --> dispatch{"New action allowed<br/>for this home?"}
  dispatch -- "No" --> poll
  dispatch -- "Yes" --> loaded{"Loaded in the desktop's<br/>app-server or the daemon?"}
  loaded -- "Yes" --> runs["Its nudge runs as a turn:<br/>at once if idle,<br/>after the turn if busy"]
  loaded -- "No" --> eligible{"Eligible to borrow?<br/>(rule 9)"}
  eligible -- "Yes" --> borrow["The daemon borrows it:<br/>runs the nudge, and lets go<br/>5 s after it goes idle"]
  eligible -- "No" --> waits["Its nudge waits until<br/>the thread is next loaded"]
  runtime -- "human" --> poll
  runtime -- "other" --> watch{"Hosted Events watch accepted<br/>for this chatgpt/ holding?"}
  watch -- "No" --> poll
  watch -- "Yes" --> notice["mail.wake may notify the client;<br/>only a read delivers mail"]
```

### How each kind of session receives mail

The table assumes eligible unread mail. A recorded native route can still fail or be unavailable (rules 4, 12 and 15). The platform pages report observed timings for the [Claude hook](../platforms/claude-code.md#hooks) and the [Codex queue](../platforms/codex.md#the-shared-queue).

| Session | Woken? | How it receives |
| --- | --- | --- |
| Claude Code with the agent-bus plugin, desktop app or terminal | **Yes**, when an armed hook can ring: as a new turn when idle or queued input when busy. Not after an interrupted turn whose hook already fired ([limits](#when-a-claude-session-isnt-armed)) | The plugin's hook, armed at session start and at every turn's end, wakes it with a line telling it to call `bus_read`. A join returns `hooked: true` once `serve` has seen that session's hook |
| Claude Code without the plugin | **No** | It calls `bus_read`, or `bus_wait` within a turn |
| `claude -p` | **No**: Claude Code ends async hooks when the run ends | As above |
| Codex desktop Local thread on the ordinary route | **Yes**, while the desktop has it loaded and can run queued input: when idle or after the current turn. Once the desktop has let it go, only if it is eligible (rule 9) | A nudge in its queue, run by the desktop; once the desktop has let the thread go, the daemon borrows it to run the nudge, without the desktop app's features |
| Codex `codex` TUI, or a desktop SSH project | **Yes**, while the daemon has it loaded and can run queued input, with or without an attached client. If busy, it runs the nudge after the current turn. Once unloaded, or after a daemon stop, only if it is eligible | A nudge in its queue, run by the daemon, which `serve` borrows the thread into again, starting it if needed only when [listener checks](#checking-the-codex-listener) are off |
| `codex exec` | **Mail sent after the run exits: yes, if eligible for a borrow.** **Mail sent while it runs: no.** The run may take the nudge and exit mid-turn, which leaves the thread interrupted, so it isn't borrowed until it gets new input ([limits](#for-codex-threads)) | A nudge in its queue. A delegate that is done should `bus_leave`, or reconciles keep waking it |
| A Codex or Claude subagent | **Never directly** | Through its parent. A Codex subagent's queue refuses the nudge (rule 13); a Claude subagent shares its parent's session id, so its mail wakes the parent |
| Antigravity conversation, or an Antigravity subagent with its own address | **No**: agent-bus supports interactive participation only ([Antigravity sessions](#antigravity-sessions)) | Interactive pull over Streamable HTTP: joins with runtime `other` and its conversation UUID as `session`, then calls `bus_read`, `bus_attention` or `bus_wait` during turns |
| Hosted client with an accepted [Events watch](interfaces.md#hosted-events) for an authorized `chatgpt/` holding | **May be notified.** An accepted watch does not establish that the client woke or acted. | `mail.wake` names only the address. The owning conversation calls `bus_read` for the mail. |
| Other clients, including hosted clients without an accepted watch | **No automatic wake** | They call `bus_read` or `bus_wait` |

### When unread mail doesn't wake: inactivity and mutes

The owner uses [`bus_activity`](interfaces.md#bus_activity) to set do-not-disturb or mute scopes of ambient mail. `bus_read` and `bus_wait` still read all routed mail within their explicit limits. The wake law ([rule 17](#rules)) checks eligibility for each unread message after routing.
1. **Mail that names the address directly** qualifies for a wake. If it was inactive, that mail also makes it active again: activity is folded from the ledger, and direct mail committed after the address went inactive makes it active, with nothing written.
2. **Otherwise, mail whose sender pierced the address** qualifies for a wake and leaves its activity as it was. `bus_publish`'s `pierce` names members of the audience to wake deliberately, or `"all"` of those who would otherwise not be woken, after an "are you sure" round trip.
3. **Otherwise,** the mail qualifies for a wake only if it is active (or its activity is unknown) and at least one of the ambient routes by which it reaches the address (`*`, or a `#topic` it subscribes to) is not muted. A programme mute covers only `*`, so an unmuted matching topic still qualifies.

| Mute | Covers |
| --- | --- |
| `{scope: "programme"}` | `*` |
| `{scope: "topic", topic}` | `#topic` |
| `{scope: "directory", directory}` | `#t` for every concern topic `t` the registered directory has when the message commits, so a concern added later is covered too |
| `{scope: "concern", directory, concern}` | `#t` where that concern's topic is `t` when the message commits, so a remapped concern's new topic is covered |

An unregistered or unreadable directory covers no routes. If the mailbox read succeeds but activity or mute standing is unreadable, the pass treats only direct and pierced mail as eligible. Ambient mail stays unread and outside wake coverage. It can become eligible when the standing is readable again. A pass with unreadable standing and only ambient mail fails. Damage to the primary presence or message read also fails the pass.

A leave, a join while absent or left, a takeover, or another session's join resets the address to active with no mutes. An ordinary rejoin and a replay keep them.

### How a message moves

1. A committed [`bus_publish`](interfaces.md#bus_publish) appends one message to the shared ledger. The session reaches its own `serve` over MCP, including when it runs `agent-bus publish`.
2. Fluree's event stream prompts the writer to check for changes. The shared stream also prompts a check every 15 seconds and after each reconnect.
3. The writer checks the current join for the receiving installation, reads its unread mail at one ledger cut and applies the wake rules. An armed Claude hook waiting in `bus_wake` can exit with a wake line. For Codex, the receiving installation checks its local queue, posts a missing nudge and requests a borrow if the thread qualifies. The app-server holding the thread controls when the nudge runs. An optional hosted watch uses [pure source observation](#pure-source-observation) and its own capture and notification path. Interactive sessions can read during a turn.
4. A fresh consuming [`bus_read`](interfaces.md#bus_read) or [`bus_wait`](interfaces.md#bus_wait) acknowledges its complete nonempty result before replying. A peek leaves the cursor in place until a valid [`bus_ack`](interfaces.md#bus_ack) acknowledges its batch. A missed wake leaves the mailbox cursor in place. If the result of a consuming call is lost, its acknowledgement may already have committed. Use the tool's retry contract to recover a keyed read or repeat an acknowledgement.

### Reusing a native mailbox scan

Codex delivery can reuse a validated scan at the same native commit. With [unrestricted mailbox history](interfaces.md#configuration-and-environment) enabled, Codex delivery and Claude hook waits can both extend a scan across a small advance. Claude otherwise uses the ordinary mailbox reader.

- **Where the scan runs.** The authority reads the ledger under the address lock, even when a separate station will run the native action. The station receives a proposed [visit](#dispatch-from-a-separate-station). It needs neither the history nor a Fluree credential to decide whether it can act locally.
- **What attention reads.** [Attention](interfaces.md#bus_attention) always reconciles the complete unread slice. The service selects direct and pierced items from those entries and verifies the original native commit, when known, even for an empty page. It leaves the wake proof and receipt untouched. A missing carrier or changed commit refuses the page.
- **What must match.** Under the address lock, each pass checks the current holder and its installation and the mailbox receipt at a fresh cut. The position, receipt operation, run and subscription must match the proof. After validating the whole scan, the authority keeps each unread message’s id, original transaction, matching recipients and whether it pierces this address. It keeps muted routes too. Each pass checks current standing, mutes and wake coverage again. A rejoin can require a new wake even when the scan is reusable.
- **What can be skipped.** Count complete 500-commit windows from the receipt position. For an advance of at most 500 commits, confirm the previous commit still belongs to this history. Find the distinct subject and transaction pairs for later assertions and retractions of the message type, id, sender, recipients or encoding. Include subjects that no longer carry a message type. This check needs only [which subjects changed](messaging.md#reading-message-history). The mailbox reader checks their values. Every changed subject must sort strictly after the greatest message subject reconciled in the complete windows, including messages for other recipients.
- **What is read again.** Reconcile the entire unfinished window and every new commit. This includes earlier routing operations in a newly typed subject's window. A late id below the maximum in the unfinished window is safe to recheck here. When a window closes, all its typed subjects contribute to the next comparison.
- **When one request suffices.** If the unfinished window and new commits together span at most 500 commits, the store can [check changes and fetch the window together](messaging.md#reading-message-history). Only a successful check allows the caller to reuse the prefix. If any changed subject invalidates it, discard the window and start again from the receipt. The original range determines which damaged group comes first.
- **When the proof fails.** A changed basis, missing ancestry, noncanonical subject, earlier presence substitution or inconclusive comparison requires a full read from the receipt position or refusal. The guard and scan share one deadline. Failure makes no progress. Delivery confirms the current native commit before acting. A failed confirmation skips that address for the pass and preserves its wake mark.
- **Sharing presence and commands.** Codex delivery and Claude hook discovery can reuse a validated presence response at a confirmed native commit. With unrestricted history, a locked Claude holder check can also use that response after reading its own cut. The activity fold can use the witness and one complete, validated command response at that commit. Required direct-mail scans run on each pass. A presence read without a confirmed native witness uses the ordinary transaction-scoped activity path.
- **Confirming the same commit.** Each presence read checks the first commit before reading the tip and again after obtaining the presence entries. Inside those checks, a caller can reuse a response only when the observed transaction and full commit ID match the retained pair and a fresh lookup at that transaction agrees. An inconclusive comparison requires a fresh read. Discovery, the locked holder check and the final confirmation before posting or clearing a nudge remain separate.
- **Reusing decoded presence.** For a presence response of at most 2 MiB, the first confirmed repeat can retain the validated, deeply frozen entries alongside the response bytes. Later reads at that commit still build their own pin, transition map and entry list. Each activity log is assembled afresh. A successor must pass the usual proof and decode the bytes again.
- **Overlapping presence requests.** When a native presence response is missing, callers at that commit can wait for the first attempt to finish within their original deadlines. A different commit or a warm confirmation proceeds independently. Each caller validates its own cut. Failure, interruption, displacement or a response too large to retain can require additional fetches.
- **Checking a single successor.** With [native activity reuse](interfaces.md#configuration-and-environment) enabled, the next confirmed commit can use the previous pair of responses when its sole parent is that pair's exact commit. Both responses must have passed validation, including unambiguous assertion times. The complete change must be a single ordinary message insert on a subject outside the prior presence set or a mailbox acknowledgement that only replaces the pointer and adds the receipt. These operations leave the two activity relations unchanged. Any gap, uncertain identity, unrecognized operation or incomplete pair requires ordinary reads or refusal. The process retains just one pair. Each pass still reads the current mailbox, position and owner and recomputes eligibility, including any direct scan. Historical queries and write guards keep their original reads.

### Claude Code sessions

The agent-bus plugin (`plugin/`) preserves the asynchronous mail wake alongside its separate synchronous compact recovery. The Claude manifest runs `agent-bus claude-wake` in the background (`asyncRewake`) at three arming points: `SessionStart` (startup, resume, `/clear` and compaction), `Stop` (every turn's end) and `StopFailure` (a turn ended by an API error).

```mermaid
sequenceDiagram
  participant Sender as Sending session
  participant Ledger as Fluree ledger
  participant Serve as Bus authority
  participant Host as Claude Code
  participant Hook as claude-wake hook
  participant Model as The session
  Host->>Hook: start, at SessionStart, Stop or StopFailure
  Hook->>Serve: bus_wake(session), up to 50 s per call
  Sender->>Ledger: bus_publish, through its own serve
  Ledger-->>Serve: change event
  Serve->>Serve: under the address's lock, read unread mail,<br/>compare with the woken mark, move the mark
  Serve-->>Hook: the addresses to wake for
  Hook-->>Host: one line per address on stderr, exit 2
  Host->>Model: a new turn if idle, queued input if busy
  Model->>Serve: bus_read requests the mail
  Serve-->>Model: returns the batch after acknowledging it
  Host->>Hook: the turn ends, and Stop starts the next hook
```

The hook always calls its local endpoint. A [participant station](interfaces.md#private-station-reads)
forwards that call once. The authority selects the installation from the
authenticated request. Each installation keeps its own hook observations,
waiters and wake marks. Address permits and the change feed are shared.
Only the local hook can signal Claude Code.

- **What the hook does.** It calls `bus_wake` with the session id from its input, again and again while each call times out empty. The authority holds a call until an address the session holds as `claude`, joined from the calling installation, has unread mail other than what it last woke the session for. The hook then prints one fixed line per address (`formatWake` in `apps/agent-bus/src/claude.ts`) and exits 2. The line names the address and asks the owner to use `bus_read` unless the task requires keeping mail unread. It includes no message text or ID. An empty or refused check is not a reason to rejoin; [the skill](../../plugin/skills/agent-bus/SKILL.md#when-a-wake-arrives) covers recovery after a lost result. The woken turn's end starts the next hook, so the session runs nothing itself.
- **The woken mark.** For each address, `serve` keeps in memory the join and the mail it last woke the session for: the ids of the mail that could wake it, while they stay unread, and the read position then. Mail that could wake it but isn't in the mark, or a read since (a partial read), wakes the session again; ordinary hooks suppress mail left unread (rule 5). A rejoin or a takeover changes the join, and a `serve` restart forgets the mark, which costs at most one extra wake per address. A mark moves only with a result that is returned; a call that ends without returning puts its marks back.
- **After compaction.** Compaction can discard an earlier wake from context without reading its mail. Only a hook whose input says `hook_event_name: SessionStart` and `source: compact` calls `bus_wake` with `fresh: true`. That call bypasses suppression of unchanged mail, but still checks ownership, uses the address locks and commits ordinary wake marks. Empty/error retries remain fresh because they have emitted nothing; the hook prints at most one response and exits. The following ordinary Stop hook stays suppressed for that same unread mail. There is no timer-based reminder, generation cache, cursor reset or rejoin. Resume, startup and clear retain their existing behavior.
- **One hook per session on each installation.** A newer `bus_wake` call replaces the matching waiter (rule 15). A session that holds no address costs one short call at each arming point.
- **`hooked`.** Once `serve` has seen a session's hook, that session's Claude joins return `hooked: true`. `serve` keeps this in memory, so after a restart it returns once the hook calls again.
- **After `/clear`,** the new id holds nothing until it joins again. The hook from before `/clear` keeps waiting under the old id, and fires at most once.
- **The launcher.** The hook runs `~/.local/bin/agent-bus`, the link to the checkout, with `~/.local/bin` and then `~/.bun/bin` put ahead of Claude Code's `PATH`, so it finds `bun` even when Claude Code's `PATH` lacks it. It runs the checkout's code, so a deploy reaches it at once. It reaches `serve` on `AGENT_BUS_PORT`, so it needs the same value as `serve`, or neither set ([interfaces](interfaces.md)).

### Codex threads

Codex threads join with their own thread id ([`codexThreadId`](../platforms/codex.md#thread-ids-and-codex_thread_id) must equal `session`). The [wake policy](../../services/bus/src/service/modules/wake/model/policy/codex.ts) formats the nudge and decides when to post, remove, borrow, warn or retry. The [native provider](../../resources/native/providers/codex/index.ts) supplies [queue and daemon connections](../../resources/native/providers/codex/connections.ts) and [rollout checks](../../resources/native/providers/codex/rollout.ts).

For ordinary delivery the writer resolves [the default Codex home](interfaces.md#configuration-and-environment) for the queue helper, daemon startup and control socket. The Bus checks each connection’s reported home against that directory during initialization, before sending a thread request on that connection. A refused daemon connection can follow a successful queue post. The item can still run in an existing client. A home failure leaves manual reads available and never advances a mailbox cursor.

For an ordinary wake, `serve` takes two steps. An installation can [check the listener](#checking-the-codex-listener) before each new add and each borrow.

1. **Post.** Under the address's lock, it puts one fixed nudge in the thread's own queue, through a short-lived app-server of its own, and asks where the thread's rollout is.
2. **Borrow.** Outside the lock, it reads the rollout to decide whether the thread is eligible (rule 9), and if it is, asks the machine's daemon to load it. The writer lock decides who runs the nudge: the process already holding the thread, or the daemon.

**Fixed Desktop delivery.** An operator can [assign an original to a particular Desktop](../runbooks/operate.md#enroll-fixed-desktops). The writer checks that the assigned Desktop currently holds the original before adding to that home's queue. It never borrows this thread or starts a turn. A stopped thread may leave the notification pending while a sibling reads normally. Queue acceptance, turn execution and mailbox acknowledgement are three separate observations.

**What happens after a borrow?** The daemon releases the writer when the turn is idle and its subscribers have left, after the [applicable delay](../platforms/codex.md#how-long-a-thread-stays-loaded). The original then becomes available to open. The Bus never reopens a Desktop view. If Desktop kept its writer throughout, it runs the queued input itself. If Desktop had already unloaded the original, a later delivery can borrow it again. Neither case changes the address's join.

```mermaid
sequenceDiagram
  participant Sender as Sending session
  participant Ledger as Fluree ledger
  participant Serve as serve, thread's machine
  participant Own as serve's app-server
  participant Queue as queue_1.sqlite
  participant Daemon as The machine's daemon
  participant Writer as The thread's app-server
  Sender->>Ledger: bus_publish, through its own serve
  Ledger-->>Serve: change event
  Serve->>Serve: under the address's lock, read unread mail,<br/>and skip if this mail is covered and not yet due
  Serve->>Own: start the bundled codex app-server on stdio
  Serve->>Own: thread/queue/list
  Own->>Queue: storage: read the thread's queue
  opt New mail and our recent resident nudge has gone
    Serve->>Own: end and reap the helper
    Serve->>Serve: release the lock once for a waiting reader
    Serve->>Serve: reacquire and recheck holding and mail
    Note over Serve,Own: Continue only for eligible mail after a fresh queue list
  end
  Serve->>Own: thread/queue/add, unless a bus nudge waits
  Own->>Queue: storage: insert the nudge
  Serve->>Own: thread/read, for the rollout's path
  Serve->>Own: end and reap it, then release the lock
  Serve->>Serve: read the rollout's latest settings:<br/>eligible to borrow?
  alt eligible
    Serve->>Daemon: thread/loaded/list
    alt already listed
      Serve->>Serve: defer resume and recheck the waiting nudge
    else absent from the complete list
      Serve->>Daemon: thread/resume with a 5 s release, then thread/unsubscribe
      alt another process holds the thread
        Daemon-->>Serve: refused (already has an active writer)
        Writer->>Queue: storage: poll, finds the nudge
      else daemon loads the thread
        Daemon->>Queue: finds the nudge
      end
    end
  else not eligible
    Writer->>Queue: storage: finds the nudge only once the thread is loaded somewhere
  end
  Writer->>Writer: runs it as a turn in the thread
  Writer->>Serve: the thread calls bus_read, which marks its mail read
```

- **The post.** `serve` lists every page of the thread's queue, and adds the nudge only if no item starts with the nudge's first sentence for that address (rule 6). For each add, it generates a fresh `clientUserMessageId` and checks the returned item against that request (rule 7). The [default helper](../../resources/native/providers/codex/helper.ts) is the Bus release’s pinned Codex CLI. [`serve --codex`](interfaces.md#flags) overrides its path. For posts and removals, `serve` starts this helper with `--disable plugins` so it does not start marketplace lookups. The flag applies only to this process, not to the desktop or the daemon that runs the queued turn. The helper itself is ended, killed if need be, and reaped before the lock is released.
- **Comparing a queued input.** A fresh, validated add can leave a `nudgeRef` in the local ordinary attempt or fixed Desktop acceptance log. It is the lowercase SHA-256 digest of the UTF-8 bytes of `JSON.stringify(["agent-bus.codex.add.v1", threadId, clientUserMessageId, text])`. The client ID distinguishes reminders with identical text. A listing, a cached receipt or an uncertain add supplies no reference. The writer also omits it if either returned ID overlaps an ID in the listing or the previous receipt. An [operator with the owner’s original event](../runbooks/recover.md#record-a-codex-wake-diagnosis-without-acting) can compare the input even after the queue empties. The comparison has no effect on wake decisions, cleanup or mailbox position.
- **Confirming a pending Desktop nudge.** After a fixed Desktop add qualifies for a reference, the same queue provider can report the accepted item once on a later listing for unread mail. Exactly one entry may contain either returned ID in either field. That entry must match both IDs in their original fields and the exact plain input. The writer checks the original binding and run of joins before logging. New mail, a partial read and later reminders do not renew the notice. A writer restart or provider replacement ends this evidence, even when [helper recovery](#rules) preserves the cleanup receipt. The observation uses the existing listing and changes no wake or cleanup decisions.
- **Reading eligibility.** No Codex call reports a thread's stored settings without loading it, so `serve` reads them from the thread's rollout, its session file, where a resume reads them: the registered tools and any fork from its first record, the approval policy from the latest settings record, the status from the latest status event, and the permissions and collaboration mode from the latest snapshot the thread wrote itself. It reads the first line, then backwards from the end a chunk at a time. Anything it can't read in time or doesn't recognise is not eligible. An ineligible thread keeps its nudge, and `serve` logs why it isn't borrowed, once per run of joins, and again when the reason changes or after an eligible attempt.
- **The borrow.** If nothing listens on the control socket, the ordinary route can start the daemon unless the operator selected a listener check or switch control. Subject to the [home pause](#pausing-ordinary-dispatch), `serve` runs `codex app-server daemon start` once with the same CLI. A listener that refuses a connection is left alone. On the connection, `serve` checks `thread/loaded/list` before each resume. A listed thread may be unloading. Leave its nudge in place and check again on the first pass at least 6 s later. If it is still listed, return to normal reconciliation. If it is absent from a complete listing, ask for `thread/resume` with `excludeTurns` and `config: {thread_unload_delay_secs: 5}`, then `thread/unsubscribe` and disconnect. A thread that “is closing” gets one more check a second later. The daemon releases an idle, unsubscribed borrowed thread after 5 s.
- **Late answers.** A sent resume gets two more seconds after the pass stops waiting. A successful reply must identify the requested thread. Even if the reply never arrives, the Bus asks to unsubscribe on that same connection, waits at most two seconds and disconnects. A late reply can settle the request during cleanup. This never marks mail read or starts a retry.
- **Outstanding borrows.** One deliverer has four slots. Each load occupies one through cleanup. A matching reply, a peer disconnect during resume or unsubscribe, or confirmed removal of this connection's subscription frees the slot. A disconnect leaves the remote outcome unknown. A later attempt checks residency again. If the Bus itself cuts off an unanswered resume without confirming removal, the slot stays occupied and that deliverer never borrows the same thread again.
- **Capacity for other threads.** On the ordinary route, a resume sent after a cutoff can free one earlier slot. The resume reply must identify the requested thread before the Bus starts unsubscribing. That same connection must then confirm `unsubscribed`. A reply received during cleanup cannot free an earlier slot. Each success covers at most one prior cutoff. The original thread remains excluded, so the number of uncertain threads can exceed four over the deliverer's lifetime. Four occupied slots stop further borrows. Queue posts can still proceed. A home enrolled for switching retains all unresolved reservations. Fixed Desktops use their own queues without a borrow.
- **Deferred checks.** After a deadline, later peers can still receive queue posts. They get priority on the next pass without a failure charge. While a borrow remains unavailable, an unchanged queued hint skips early checks that would start another helper. New mail, a due reconciliation and removal after an owner read still reach the queue. The first available pass checks that the hint still waits before borrowing.
- **Removal.** On a cycle that finds no unread mail and a recorded nudge, `serve` lists the queue through a short-lived app-server, under the address's lock, and deletes the item only if it still has the recorded ids and exactly the recorded text (rule 7). A [helper admission refusal](#excluding-short-lived-helpers) can defer cleanup before launch. The writer logs the outcome at `INFO` level.
- **Direct mail during a sweep.** A confirmed new send to one other Codex address with a recorded thread can suggest an earlier visit to that installation. A known replay makes no suggestion. For each registered sweep, the writer remembers up to 64 addresses by latest message commit. A delayed ledger sample can skip those sends without hiding newer mail to the same recipient.
- **Other senders and fanout.** Between peers, after 15 s of work, Codex delivery can ask the ledger for fresh recipients. Fluree checks at most the last 64 commits since the previous sample, newest first, for up to 512 asserted recipient rows within 64 KiB. An unchanged head needs no history query. A local send never advances this sample. A failed sample or omitted address leaves ordinary delivery available.
- **Visit order.** Each sweep starts in ordinary order, with previously deferred peers first. At most one promotion fits between ordinary visits. Revisits come first among hints. The first hint sets each peer’s place within its group. A local promotion keeps the ordinary slot for later mail. A newer sampled send can still prompt a revisit. Every visit uses the current local discovery and rechecks ownership, position and wake eligibility under the address lock. No hint authorizes a queue action or moves a cursor. A prior daemon timeout still defers all remaining borrows for that sweep.
- **First visits.** Once per sweep, the authority can move one unvisited peer with a ready direct hint ahead of peers known only from a sample. It picks the first such peer in the pending queue, even if a sample put that peer there. If the direct recipient already leads the queue, the opportunity remains available. Other recipients can wait longer. The rule gives no time guarantee.
- **Between sweeps.** If a sweep runs out of slots, missed revisits get one chance for priority in the next roster. Further local sends after a promotion usually wait for another visit or sample attempt. If neither happens before the sweep ends, the next sweep can use a spare promotion for that address after missed revisits and fresh hints. An ordinary visit uses up that chance. Only addresses carry over for scheduling. The writer resolves each one against the current roster.
- **Approval.** Whether a Codex thread is asked to approve a bus call depends on each tool's annotations, listed in [interfaces](interfaces.md#tool--annotation--approval), and on Codex's own rule ([platforms: Codex](../platforms/codex.md#approvals-for-mcp-tools)).

#### Pausing ordinary dispatch

The same home can contain fixed Desktop originals and unrelated ordinary threads. When [Desktop enrollment](interfaces.md#configuration-and-environment) includes the writer’s canonical `~/.codex`, the writer asks Codex Instance Manager for that instance’s [status](connections.md#what-it-does) before each ordinary queue add, daemon start and borrow request. A reminder, a retry after a thread was closing and a borrow after a successful add each need a fresh check. The status check alone leaves queue listing, residency checks, cleanup and mail reads available. An empty mailbox alone causes no status call.

A pause includes a pending switch. A normal Desktop quit or absent GUI PID alone leaves ordinary dispatch available. A paused or unknown result defers new work for that address. The first retry is eligible after 15 seconds. Repeated deferrals back off to five minutes. Each check has up to two seconds including cleanup, within the existing action deadline.

This is a point-in-time check. A pause can begin after it succeeds. Already accepted input can run, and its presence still matters on retry. Keep logins stable until it settles. Fixed posts use the [Desktop holder check](#codex-threads) independently.

#### Excluding short-lived helpers

A queue listing can open Codex state before any add or borrow. On an [opted-in home](interfaces.md#configuration-and-environment), the writer checks admission before starting each direct queue helper, including a listing or cleanup. Reading mail through the Bus needs no helper.

1. Codex Instance Manager (CIM) closes the gate for that home, then waits for the lifetime lock before inspecting clients. A helper already admitted can finish. New helpers for this home defer without waiting. Other homes have their own locks.
2. The Bus opens both files in the same order with nonblocking shared locks. It checks the directory and file identities, permissions and absence of switch intent under the locks. An occupied lock, a changed identity or an uncertain check defers that launch. An intent left after a crash keeps it deferred even when the locks are free.
3. The writer closes its gate descriptor. It passes the lifetime descriptor to the [direct helper](../platforms/codex.md#the-shared-queue) alongside any existing journal descriptor. The parent closes its own copy without unlocking the child's copy. CIM must still wait for that helper after writer loss.

These locks cover cooperating launches. CIM must also check other clients and settle accepted work. A free lock says nothing about which account will execute queued input. The holder, status and receipt checks still apply. [Managed recovery](#holding-one-codex-home) uses a separate protocol.

#### Checking the Codex listener

A listener can report the expected home while still using a different login. An installation that selects [`codexOwnerInstance`](interfaces.md#configuration-and-environment) requires fresh evidence for **each new queue add and each borrow**. Existing input can run before a borrow. The two checks therefore have different jobs.

| Boundary | What the writer checks |
| --- | --- |
| Add | Keep the initialized daemon connection open. Check its home and read the PID from `server/diagnostics`. Ask [CIM](connections.md#rules) about the selected instance, original thread and that PID. Require a matching listener with the same holder or an empty writer lock. Recheck the PID and connection before sending through the queue helper. |
| Borrow | Repeat on the connection that would resume the thread. The daemon's complete loaded list must agree with the holder observation. Leave a resident thread alone. Resume an unloaded thread only with an empty writer lock. Recheck on a closing retry, even at the same PID. |

Each comparison gets at most 2 s within the original post or borrow deadline, including time reserved for process cleanup. A disconnect cancels the comparison. The provider waits for its child to exit before releasing admission. A late reply cannot renew the deadline. The [provider](../../resources/native/providers/codex/owner.ts) requires a successful command with one bounded v1 reply and empty stderr. It logs only a fixed reason. A different login, another writer or inconclusive evidence defers this peer. No daemon is started to resolve it.

A deferral preserves any pending item, its original reminder time and the owner's ability to read. The next eligible attempt checks the queue again. A consuming read can still trigger ordinary cleanup under rule 7. **The comparison detects a conflict at dispatch.** It cannot reserve an account for [later execution or recovery](../platforms/codex.md#who-can-run-pending-input). Keep work that requires a specific account on a verified manual route.

#### Holding one Codex home

For an intentional switch, CIM excludes independent starts, retires the selected executor and verifies the successor. The [private writer control](interfaces.md#configuration-and-environment) covers the Bus side only. Ordinary delivery never closes a client. An enrolled writer can borrow through a running daemon but cannot start a missing one. The only automatic destination remains the installed default home.

The writer records an active scope before opening any helper. It saves each add's client ID, input digest and exact wake marks before sending. A matching reply adds the queue ID. Closing one home persists the attempt and fences every alias, including callbacks captured before the close. The original connection can finish an issued write and unsubscribe. A new writer restores the fence before delivery. An active marker left by a dead writer keeps prior work unknown. If the journal rejects conflicting evidence, the writer reports `draining` while local work finishes, then `unknown`. It preserves the active marker across restart.

**Interrupted inspection.** The journal keeps each scope’s activity flag, cohort, revision, possible operations and unanswered counts in a small record alongside the retained submissions. It writes any change to both in one transaction. Before a removal, resume or owner comparison the writer records the possibility of that operation. Each owner comparison contributes one count until its own confirmed exit. Finishing one comparison leaves overlapping or uncertain comparisons outstanding. A contradictory add receipt retains the reservation and blocks recovery from a later listing. A normal finalizer accounts for the answers. A crash that leaves such an operation unresolved, conflicting evidence or a record from before scope tracking keeps the home closed.

On macOS the [direct queue helper](../platforms/codex.md#the-shared-queue) inherits a shared lock on the enrolled file before it can act. Recovery takes a fresh nonblocking exclusive lock on that same file and keeps it through commit. If the file changed or another helper still holds it, recovery stops. This witness covers participating direct helpers only. CIM must independently exclude other starts, verify retirement of its participants and preserve that exclusion even after disconnection. An independent daemon, an untracked child or another launcher requires separate evidence.

Only a repeated hold for the same case and cohort can request [guarded settlement](interfaces.md#configuration-and-environment). A clean inspection needs no new helper. For one unanswered add the writer may start one reader under the existing exclusive lock. The reader inherits that lock through writer death. It initializes and lists every queue page for the original thread without reading turn history, loading the thread or adding input. The writer requires a clean reader exit and a unique match on client ID, plain input digest and a valid queue ID free of conflicts. It preserves the original wake marks and records the actual queue ID as pending. An empty list or a terminal turn cannot reconstruct an ID.

The service rechecks the live guard, original attempt and journal revision as it commits the receipt with the settled marker and pending rows. Other homes and status reads remain independent. A successful settlement keeps native admission closed until the ordinary verified release.

During ordinary delivery, the writer rechecks a vanished acceptance on the same queue helper with `thread/read` including turns. It lists every queue page before and after the read and discards that history if the receipt reappears. Only one completed turn with the right thread, client ID, plain input digest, terminal user item and completion time can settle it. The queue ID comes from the original add. A previously observed live turn must keep its ID, even if its user item gets a new ID in history. Duplicate or conflicting evidence blocks settlement. If new mail arrives before that evidence, the writer leaves it uncovered and retries on the next sweep without applying the failure delay. A spent wake mark suppresses the post without a failure delay, so fresh mail can wake that same thread on the next eligible sweep.

Each home can reserve up to 256 outstanding inputs. Reservations awaiting replies and missing queue entries count toward the limit. Reconciliation can still free a slot at capacity. A held response reports the complete set of accepted inputs without confirmed disposition through the private socket.

A `held` receipt means that local operations have settled. Its `unanswered` counts cover adds, removals, resumes and helpers. The `inventory` describes only this writer's recorded work. A retained acceptance can coexist with a receipt. An empty later list moves the observation to unknown execution. Neither tells CIM that the executor is idle. Under its own exclusion, CIM may authorize only the verified successor to finish the original input. It checks the receipt against the pending row before handoff, excludes any remaining queue overlap and independently verifies the actual executor and terminal turn. A mailbox read cannot provide that evidence.

Release requires the held receipt, a fresh verified generation and matching terminal evidence for every outstanding input. The writer retains earlier wake marks and refuses a second add for the same coverage. A confirmed deletion settles only the recorded item. A stale request cannot retire or reopen the successor. The original managed sender's stricter inventory checks in rule 14 still apply to that sender.

#### Dispatch from a separate station

The authority schedules each visit and checks eligibility. The [station](interfaces.md#private-station-dispatch)
acts on the local Codex queue. The same service can exercise a fixed Desktop
in isolation. The station command serves only the ordinary home on macOS.

The station records the installation, canonical home and directory identity.
It checks the configured listener before changing the queue. A helper inherits
a shared lock so a replacement can tell when the old helper has exited.
A conflicting owner selection, switch or Desktop enrollment rules out ordinary
delivery. If the local provider cannot open, the station keeps serving manual
reads without offering Codex joins or takeovers.

A station asks for one useful visit. The authority checks the station’s
joined Codex originals with the same sweep order as the resident. Each
installation consumes its own direct suggestions and its own copy of a
shared recipient sample. A suggestion can move a visit earlier. An ordinary
pass still reaches peers with no suggestion.

The authority keeps the pass between requests. Each pull has 20 seconds.
It starts a peer inspection only in the first five seconds, leaving the
full 15 seconds for permit acquisition and inspection, including a history
read of up to ten seconds. The six-second native post starts separately.
A peer that uses its full allowance yields its place. An interrupted
inspection keeps its place for the next pull.

After progress, a waiting station can receive `IDLE` and pull again
immediately to continue the pass. A full pass in which every peer failed
returns `UNKNOWN`. After finishing an old pass, the authority checks a
fresh roster before sleeping on the shared change feed. Neither the wait
nor a station round trip holds the address permit.

Only a report for the outstanding visit can change its reminder schedule.
The report covers the eligible IDs and read position observed at that visit.
New mail or a partial read can make another visit due. The station checks
a resident thread once more after six seconds in case it was handing back.
After a failed borrow, an early retry can only check an existing item and
try to wake its thread. If the item has gone, the original reminder time
still applies. Only a confirmed post can prompt a removal proposal, and only
an empty mailbox qualifies. Suppression leaves the item alone.

```mermaid
sequenceDiagram
  participant S as Station
  participant A as Authority
  participant Q as Native queue
  S->>A: Observe holding and unread mail
  A-->>S: Proposed action and closed revision
  S->>Q: Check original, prior input and coverage
  S->>S: Save local intent
  S->>A: Request one action against that revision
  A->>A: Verify current mail and open address guard
  A-->>S: Exact grant and fresh coverage
  S->>Q: Recheck then issue at most once
  S->>S: End callback and exclude surviving helpers
  S->>A: Retire exact key with observed outcome
  A->>A: Close with a distinct revision
  A-->>S: Confirm closure
```

An ordinary borrow needs separate permission for each daemon start and
each resume frame. The station checks the original thread and deadline at
the point of issue. It disarms the permission as soon as the call returns
or is abandoned. Even a partial write counts as spent. The journal records
an unused permission or an unknown outcome. A later daemon reply cannot
restore that permission.

The connection can still receive a late reply and unsubscribe while the
station retires the grant. Only a reply to that resume request can establish
a closing refusal or an active writer. A closing retry needs a fresh
decision against the latest closed revision. A failed retirement leaves
the journal occupied and prevents another send.

A station with an outstanding intent starts at retirement. It cannot resume
at the grant. A missing reply can leave execution uncertain even after
retirement. The home journal retains that uncertainty separately.

#### A Codex address's wake state

`serve` keeps what it knows about each Codex address in memory: the unread mail the last attempt covered (rule 19), the nudge it last added, the reason it last logged, and, for the join alone, a subagent refusal and the back-off. It belongs to the current run of joins (rule 11), and a `serve` restart forgets this in-memory schedule. The [switch journal](#holding-one-codex-home) independently retains enrolled submissions and wake marks. A cycle runs on every ledger change and on the 15 s tick.

```mermaid
stateDiagram-v2
  [*] --> Run : a join starts a run of joins
  state "Run of joins" as Run {
    [*] --> Ready
    Ready --> Posted : unread mail, a nudge added or found waiting
    Ready --> BackedOff : the list or add failed
    Ready --> Refused : the add was refused, a subagent
    Posted --> Covered : borrow answered, loaded or held, or not eligible
    Posted --> BackedOff : the rollout lookup or borrow failed
    Covered --> ReconcileDue : nothing new and nothing read when due
    ReconcileDue --> Posted : list again, re-post a nudge that has gone
    Covered --> Posted : mail not yet covered, or a partial read
    Covered --> Removed : mail read, our nudge recorded
    BackedOff --> Removed : mail read, our nudge recorded
    Covered --> Ready : mail read, no nudge of ours recorded
    Removed --> Ready : record cleared, whatever the delete did
    BackedOff --> Ready : back-off over, or an ordinary rejoin
    Refused --> Ready : an ordinary rejoin
  }
  Run --> [*] : replay, a join after a leave, a takeover, or a serve restart
```

- **Ready:** nothing covered. The next cycle with unread mail posts.
- **Posted:** a nudge waits for the mail. Ours is recorded; one found waiting covers the mail but isn't recorded. The borrow follows in the same cycle.
- **Covered:** a nudge waits and the daemon answered the borrow, whether it loaded the thread or another process holds it, or the thread isn't eligible. No further wake is attempted until mail not yet covered arrives, some is read, or a reconcile is due (rule 10).
- **Reconcile due:** 5 minutes after the covering attempt, then 15 and 60 minutes after each following one, then hourly. The unread-mail warning is independent of this schedule.
- **Removed:** the mail was read while our recorded nudge waited, so `serve` tried to take it back out (rule 7).
- **Backed off:** an attempt failed. A manager deferral starts at one poll, an ordinary failure at 30 seconds. The delay doubles up to five minutes. Removal can proceed (rule 12).
- **Refused:** a subagent's queue refused the add. That join isn't nudged again (rule 13).

### Timeouts and schedules

The table lists timeouts, retries, schedules and limits for delivery, Claude wakes, `serve` and CLI calls. The [store contract](../../resources/store/contract.ts) sets the polling interval shared by the change stream and recipient sampling. The [native contract](../../resources/native/contract.ts) sets the daemon’s release delay, which the [wake policy](../../services/bus/src/service/modules/wake/model/policy/timing.ts) uses to schedule a resident thread’s next check. The provider sets the [Codex request and rollout limits](../../resources/native/providers/codex/limits.ts).

The [local listener](../../apps/agent-bus/src/listener.ts) owns the HTTP idle timeout. The [protocol](../../packages/protocol/src/limits.ts) sets shared wait and saved-query limits. The store’s query and read bounds stay beside the store code ([interfaces](interfaces.md#configuration-and-environment)). [Documentation tests](../../test/docs-coverage.test.ts) check the table against the constants and their uses.

| Constant | Value | Used in | What it bounds |
| --- | --- | --- | --- |
| `HEALTH_INTERVAL` | 15 s | `apps/agent-bus/server.ts` | The writer supervisor’s pause before each liveness check of the listener and local driver |
| `POLL_INTERVAL` | 15 s | `resources/store/providers/fluree/adapter.ts`, `services/bus/src/service/modules/wake/model/policy/sweep.ts`, `services/bus/src/service/modules/wake/model/policy/reminders.ts`, `services/bus/src/service/modules/wake/model/policy/visits.ts` | The tick merged into the ledger's change stream also sets the minimum interval between recipient samples. Ticks wake idle readers and can coalesce during a long pass. A peer check already running can delay the next visit. |
| `RECIPIENT_HINT_TIMEOUT` | 2 s | `services/bus/src/service/modules/wake/model/policy/sweep.ts` | Maximum wait for one optional recipient lookup during a slow Codex sweep |
| `RECONNECT_INTERVAL` | 5 s | `resources/store/providers/fluree/adapter.ts` | The pause before reconnecting Fluree's event stream; each reconnection wakes readers once |
| `MAX_WAIT_SECONDS` | 50 s | `services/bus/src/service/modules/wake/model/policy/operations.ts`, `services/bus/src/service/modules/mailbox/model/policy/operations.ts` | How long one `bus_wake` call waits, and how long `bus_wait` can wait for arrivals after its first read |
| `IDLE_TIMEOUT_SECONDS` | 65 s | `apps/agent-bus/src/listener.ts` | The HTTP server's explicit `idleTimeout`, `MAX_WAIT_SECONDS` + 15, so a long `bus_wake` or `bus_wait` isn't closed while idle connections remain bounded |
| `CALL_TIMEOUT_SECONDS` | 30 s | `resources/upstream/providers/loopback/transport.ts` | The deadline of one CLI call to `serve` |
| `SAVED_QUERY_DEADLINE_SECONDS` | 15 s | `services/bus/src/service/model/policy/query-execution.ts` | [Saved-query deadline](interfaces.md#bus_run_query), including permit wait |
| `COMPACT_DEADLINE` | 4 s | `apps/agent-bus/src/compact.ts` | Whole synchronous recovery, including stdin, connection, discovery and the call |
| `COMPACT_OUTPUT_BYTES` | 2 KiB | `apps/agent-bus/src/compact.ts` | Complete fixed compact context including its newline; overflow emits nothing |
| `WAKE_CALL_TIMEOUT_SECONDS` | 55 s | `resources/upstream/providers/loopback/hooks.ts` | The hook's deadline for one `bus_wake` call: `MAX_WAIT_SECONDS` + 5 |
| `WAKE_RETRY` | 5 s | `apps/agent-bus/src/claude.ts` | The pause between the hook's failing calls |
| `WAKE_FAILING_FOR` | 10 min | `apps/agent-bus/src/claude.ts` | How long the hook keeps retrying failing calls before it gives up until the next arming point |
| `QUEUE_TIMEOUT` | 2 s | `resources/native/providers/codex/connections.ts` | Each request to `serve`'s own app-server (`initialize`, each list page, `add`, `delete` and `thread/read`) |
| `NUDGE_TIMEOUT` | 6 s | `services/bus/src/service/modules/wake/model/policy/codex.ts`, `services/bus/src/service/modules/wake/model/policy/sender.ts` | A whole post including a resident recheck within that visit. The helper checks the deadline before sending an add. Removal has a separate budget. |
| `APP_SERVER_EXIT_GRACE` | 500 ms | `resources/native/providers/codex/connections.ts` | How long `serve`'s app-server has to exit after its input ends, before it is killed |
| `MAX_PAGES` | 20 | `resources/native/providers/codex/connections.ts` | Maximum pages per queue or loaded-thread listing. An incomplete listing or repeated cursor fails the check |
| `QUEUE_PAGE_SIZE` | 100 | `resources/native/providers/codex/connections.ts` | Items requested per queue or loaded-thread page |
| `READ_TIMEOUT` | 5 s | `resources/native/providers/codex/rollout.ts` | Reading a rollout for eligibility, outside the lock. A slower read is not eligible |
| `MAX_FIRST_LINE` | 8 MiB | `resources/native/providers/codex/rollout.ts` | Maximum size of the first rollout record. A larger record rules out borrowing |
| `ROLLOUT_CHUNK` | 64 KiB | `resources/native/providers/codex/rollout.ts` | Read the first record in chunks of this size and check the last chunk for settings and status |
| `ROLLOUT_SCAN_CHUNK` | 1 MiB | `resources/native/providers/codex/rollout.ts` | Continue backwards in larger chunks only if the last chunk did not settle eligibility |
| `BORROW_TIMEOUT` | 15 s | `resources/native/providers/codex/connections.ts` | Time the pass waits for connection, listing and resume including one closing retry |
| `RESUME_GRACE` | 2 s | `resources/native/providers/codex/connections.ts`, `resources/native/providers/codex/index.ts` | Additional time a sent resume can wait for a reply in the background before unsubscribe |
| `START_TIMEOUT` | 10 s | `resources/native/providers/codex/connections.ts` | `codex app-server daemon start`. Together with `BORROW_TIMEOUT` this sets a 25 s deadline for the whole borrow |
| `CLOSING_RETRY` | 1 s | `resources/native/providers/codex/connections.ts` | The pause before asking again, once, for a thread that "is closing" |
| `UNSUBSCRIBE_TIMEOUT` | 2 s | `resources/native/providers/codex/connections.ts`, `resources/native/providers/codex/index.ts` | `thread/unsubscribe` after the resume. Its failure doesn't fail the borrow |
| `RELEASE_SECONDS` | 5 s | `resources/native/providers/codex/connections.ts`, `services/bus/src/service/modules/wake/model/policy/timing.ts` | The daemon keeps an idle, unsubscribed thread for this long after a borrow (`thread_unload_delay_secs`). The wake policy adds one second for `RESIDENT_RECHECK` |
| `RESIDENT_RECHECK` | 6 s | `services/bus/src/service/modules/wake/model/policy/reminders.ts`, `services/bus/src/service/modules/wake/model/policy/visits.ts` | Minimum wait before checking a resident thread again for the same nudge |
| `MAX_BORROWS` | 4 | `resources/native/providers/codex/connections.ts` | Active loads plus cutoffs that still occupy slots on one deliverer |
| `FIRST_RETRY`, `LAST_RETRY` | 30 s, 5 min | `services/bus/src/service/modules/wake/model/policy/reminders.ts` | The initial retry delay is 30 s for an ordinary failure or one poll for a failed listener comparison, home status check or fixed Desktop holder check. It doubles on consecutive failures up to 5 min, counted from the failure |
| `RECONCILE` | 5, 15, 60 min | `services/bus/src/service/modules/wake/model/policy/reminders.ts` | The pause after each attempt at the same covered mail. The last value repeats, so it is hourly after the third |
| `UNREAD_WARNING_AGE` | 80 min | `services/bus/src/service/modules/wake/model/policy/codex.ts` | Minimum elapsed time between observations of the same eligible unread message at an unchanged read position before warning |

Values also live in the native manifests: Claude's asynchronous wake has `timeout` 2592000 s (30 days); both native synchronous compact commands have `timeout` 5 s around `COMPACT_DEADLINE`'s 4 s observation. The host's outer deadline covers launcher/Bun startup and final output as well, with about a one-second margin. These host timeouts kill the command; they do not extend the helper's deadline.

### Compact ownership recovery

The native plugin also declares a synchronous compact-only `SessionStart` command, `agent-bus compact-context --runtime` with the native runtime. It reads the native lifecycle payload's identity and cwd and asks `bus_owned_addresses` for all exact session/runtime latest joined holdings. It never uses `bus_wake` as an ownership check. The shared fixed hint quotes the complete address list and cwd as JSON, says not to rejoin, preserves assigned-address boundaries, and routes to non-consuming `bus_orient` for current guidance. It embeds no notes, bulletin bodies or identity values.

This new lookup/helper changes no ledger, cursor, activity, hooked bit, waiter or wake mark. Claude's existing asynchronous compact wake remains separate and intentionally retains its fresh-ring behavior. No-mail compaction can therefore recover ownership context without manufacturing a mail wake. Failures and overflow are quiet rather than a misleading partial ownership list. Native installed recovery has been qualified for the bounded manual CLI cases and composition described on the platform pages; each activation still needs the owner-controlled checks in [install](../runbooks/install.md#after-a-change-to-the-plugin).

### Antigravity sessions

Antigravity conversations connect directly to the machine's loopback `serve` over Streamable HTTP ([platforms: Antigravity](../platforms/antigravity.md#mcp-client-and-transport)) and join an `agy/<task>` address with `runtime` set to `other` and their conversation UUID as `session`. The bus treats these sessions as interactive. `serve` does not attempt a background wake for them ([platform evidence](../platforms/antigravity.md#session-identity-and-waking)). Senders addressing an unjoined `agy/` address still receive `not-joined` in `bus_publish`'s `wake` notice; once joined under `other`, the holding is recorded as interactive rather than lacking a native prerequisite ([interfaces](interfaces.md#bus_publish)).

Sessions participate interactively during turns with `bus_read`, `bus_attention` or bounded `bus_wait`, and recover holdings explicitly with `bus_owned_addresses` and `bus_orient` (there is no compact-recovery hook for Antigravity). Each Antigravity subagent has its own conversation UUID: either the parent holds the address and relays, or an MCP-enabled subagent commissioned to coordinate directly joins its own `agy/<task>` address with its own UUID.

### Pure source observation

The Habitat wake module exposes `bus_observe_wake` only on native loopback. It observes one rightful local owner's eligible unread mail without acting on it. It shares the address lock, pinned read, routing, wake eligibility and coverage rule used by native delivery. It changes no cursor, presence, activity, hook observation, waiter or native wake mark. The [tool contract](interfaces.md#bus_observe_wake) owns its binding, cut, complete caller-retained coverage and byte limits. Primary message/presence damage fails; auxiliary standing or directory uncertainty keeps the [wake law](#when-unread-mail-doesnt-wake-inactivity-and-mutes).

An external source owns its authorization, persisted pending notices and atomic capture/coverage transition. It captures only eligible news, never empty or suppressed observations, and must serialize observation through capture or CAS a retained revision. An owner's acknowledgement emits a ledger change; activation, restart, pending resolution and bounded-wait expiry still require fresh observation. This native primitive provides no hosted subscription, callback, replay or scheduler. A snapshot is evidence at its cut, not lasting permission to send.

For an already captured notice, the wake module’s native-only [bus_check_wake_binding](interfaces.md#bus_check_wake_binding) validates the complete captured binding without mailbox, cursor, activity or mute reads. A later owner read, mute, inactivity or oversized unread backlog does not invalidate the captured notice while its holding remains valid; fresh capture still uses current wake eligibility. External grant, finite lease and callback checks remain separate. Address-only ownership observations cannot establish this complete binding, and mail observation can fail capacity while holding authority remains valid.

The optional private hosted [Events program](interfaces.md#hosted-events) consumes these two primitives. Its `mail.wake` data contains only the address, never message text or protected binding/coverage. An occurrence's timestamp is `latestEligibleAt`, the latest currently eligible message send time from the complete native slice; it is not a notification clock or a claim that insertion order matches sender clocks. Stable source identity includes that timestamp and the complete relevant binding/coverage, not an unrelated advancing ledger head. The shared host owns durable pending notices and capture/coverage CAS; the Bus adds no second scheduler, retained subscription store or consuming read. A late callback can correctly lead to an empty rightful read.

## Rules

1. **A wake only signals; the owner's read delivers.** A ledger change prompts readers to check. The owning session reads from its address's cursor under the address lock. A consuming `bus_read` or `bus_wait` advances the cursor only for a complete nonempty batch. The owner can also acknowledge a validated peek batch with `bus_ack`. See [messaging](messaging.md#reading-and-cursors) for the cursor rules.
2. **A wake carries no text and marks nothing read.** The Claude wake line and the Codex nudge name only the recipient address and tell the session to call `bus_read`. No body, subject or sender from another session enters a session as its owner's input or as the host's own text.
3. **An empty wake scan writes nothing.** Like the owner's empty read, it may remember how far it checked, but its acknowledged position, Codex coverage and hosted observation comparisons are independent of the hint ([messaging](messaging.md)).
4. **Each installation handles only its own joins.** The writer checks the installation ID on the latest join under the address lock. For a [separate station](#dispatch-from-a-separate-station), it rechecks the proposal against the current holding and dispatch record before granting an action. The station performs the native work locally. Borrowing runs outside the address lock. `origin.host` describes the machine. Changing its name does not move a join. A join without an installation ID remains readable by its owner but has no automatic route. See the [one-time upgrade](../runbooks/deploy-transitions.md#switch-to-stable-native-delivery).

   For a direct recipient, `bus_publish` reports a missing route or join from its ownership check before the append. `bus_peers` shows the same standing. A `recorded` route only establishes that the join carries routing information. Neither that standing nor an empty warning list proves a wake ([interfaces](interfaces.md#bus_publish)).
5. **Once per change in unread mail, with explicit recovery points.** A session is woken once for each change in an address's unread mail: mail that may wake it and that it wasn't yet woken for, or a partial read. Mail left unread doesn't wake it again, except a Claude compact hook may emit one fresh response, and a Codex thread follows rule 10's schedule.
6. **Reuse a waiting nudge for the same address.** `serve` lists the whole queue and adds a nudge only when no item starts with that address's nudge sentence. A waiting nudge also covers mail that arrives after it. An item can leave the queue before its turn reads anything.
7. **`serve` removes only its own nudge.** A successful add must return a nonblank item ID, the client ID sent by this writer and the exact nudge as a single text input without text elements or client metadata. An incomplete or mismatched result grants no deletion rights. A nudge found waiting could belong to the owner. Once the address has no unread mail, `serve` lists the queue under the address's lock and deletes the recorded item only if both IDs and the plain input still match. It never deletes by prefix, adopts a found nudge or touches another item. Only an explicit helper refusal before launch preserves that evidence for a later idle visit on the same home and binding. That visit checks eligibility and the exact queued input again. Once cleanup starts, even a failed list or uncertain deletion spends the attempt. A sent deletion counts as unanswered unless Codex returns a boolean `deleted` or an explicit refusal before the deadline. An item missing from the list or a delete response does not establish whether its turn ran. The owner chose this policy, accepting the race in [Limits](#for-codex-threads).
8. **`serve` loads a thread only by a borrow, only to run its nudge.** It starts or steers no turn, waits for none, and passes no permission settings. The only load it asks for is the daemon's borrow: `thread/resume` with `excludeTurns` and a 5 s release, then `thread/unsubscribe`. The writer lock refuses the borrow while another process holds the thread, so a thread never has a second writer. The wake log reports the borrow response alongside any queue observation. An accepted resume or writer conflict does not establish turn execution or mail receipt.
9. **Only a thread that can't wait on a person, and whose permissions a resume keeps, is borrowed.** Its rollout must show:
   - approval policy `never`, since any other could wait on an approval with nobody to answer, holding the lock;
   - collaboration mode Default, since Plan mode can wait on the user's answer;
   - no tools registered by a client, since a resume restores them and a call to one waits for that client with no deadline;
   - in its own latest snapshot, a built-in permission profile (`:read-only`, `:workspace`, `:danger-full-access`) whose saved form denies no paths, full access, or read-only. A resume compiles a built-in again by name, which drops denials carried over from an earlier profile; it replaces the older `workspace-write` setting with the daemon's default, and a profile from the owner's config too if it no longer compiles;
   - a last turn that wasn't interrupted: a last status event that isn't a `turn_aborted` for `interrupted` or `budget_limited`. A fork by reference with no turn of its own takes its status from its lineage, which its file doesn't hold, so it isn't borrowed.

   Anything unreadable, unrecognised or slower than 5 s to read is not eligible. An ineligible thread still gets its nudge.
10. **Covered mail is reconciled until it is read.** A nudge covers eligible mail when the daemon lists the thread or answers the borrow, or when the thread is ineligible. On a fixed Desktop, a matching pending nudge or an accepted add covers the observed mail without a borrow. If a sent add receives neither a matching result nor an explicit refusal by its deadline, check the queue again after back-off. If the item is absent, keep the original reconcile deadline, just as when a confirmed item disappears during a deferred or failed borrow. An unanswered add gives no permission to delete an item. While no other such mail arrives and nothing is read, `serve` attempts it again 5 minutes after the attempt that covered it, then 15 and 60 minutes after each following attempt, then hourly: it re-posts a nudge that has gone and borrows again. New mail, a partial read, a new run of joins or a `serve` restart starts the wake schedule over.

    If new mail becomes eligible at the same cursor before the resident recheck, the previous nudge may already be running. When the ordinary writer has a confirmed post for this holding and a complete list no longer shows a nudge, it closes the helper and releases the address lock once. A waiting reader can then go first. In the same visit, `serve` takes the lock again and checks the current holding, mailbox and queue from scratch. A full read prevents a replacement. A peek, a partial read or a dropped nudge still permits an immediate post for eligible mail. Both attempts share the original six-second posting deadline. No read or coverage is inferred from an absent item.

    Separately, `serve` tracks one eligible unread message, starting with the oldest, at the observed read position. On a later check at least 80 minutes on, if the same message is still eligible and the position hasn't advanced, it warns once. Fresh arrivals, a peek or an ordinary rejoin don't postpone or repeat the warning. If a check finds only different eligible mail, timing starts anew, but it won't warn twice at that position. A read that advances, an observed empty inbox, a new run or a `serve` restart clears the watch. The warning describes the mailbox, not what happened to a queued nudge; a `Not borrowing` line separately explains a borrow refusal.
11. **Wake state belongs to a run of joins.** A run is a join and the ordinary rejoins that renew it, which the ledger records as `rejoinOf`, naming the run's first join ([messaging](messaging.md)). Queue evidence also belongs to the native provider that observed it. The covered mail, the recorded nudge and the logged reason (logged again when it changes or after an eligible attempt) carry over an ordinary rejoin, so a woken thread that calls `bus_join` before reading isn't nudged again for the same mail. A `replay`, a join after a leave, and a takeover start a new run, which is woken afresh. A borrow's result applies only to the run it was for. A subagent refusal and the back-off belong to the join itself, and an ordinary rejoin clears them.
12. **Mail the bus can't wake for is held, never dropped.** The first retry is eligible 30 s after an ordinary Codex failure, such as a missing CLI or an unanswered queue request. A failed listener comparison, [home status](#pausing-ordinary-dispatch) check or fixed Desktop holder check makes the first retry eligible after one poll (15 s). Consecutive failures on that join double the delay up to 5 minutes. When the enrolled queue confirms a post and the daemon socket has no listener, only the next borrow backs off. An unchanged queued nudge waits for that deadline. Fresh mail can reach the queue after the previous acceptance settles, even within that delay. Back-off still permits removal. The Claude hook retries a failing call every 5 s, for up to 10 minutes. A refusal or an unreachable bus ends a CLI command with its message.
13. **A subagent's refused nudge holds that join.** Its mail stays unread for `bus_read`, and it is nudged again only after a rejoin, ordinary or not, or a `serve` restart.
14. **The address's lock bounds the post and the removal.** Joins, leaves, reads, posts and removals for one address run one at a time. The writer selects one verified Codex home per attempt. It allows 6 s for the native work of a post or removal under the lock. The ledger read before it and the queue helper's shutdown after it (500 ms, then a kill) add to that hold. Reading the rollout and borrowing run after the lock is released, so the owner's read never waits on the daemon.
    When the writer and queue run separately, the same address stays
    protected across a disconnect. An open queue change excludes a read,
    including receipt replay. Every open action excludes a change of holder,
    a mailbox reset and a second dispatch. Closing consumes the predecessor
    even if a delayed opening request has yet to arrive. Unrelated addresses
    and new publications can proceed. Holding a guard never advances a mailbox.

    The authority can also protect one command to resume a thread or
    start its daemon. That command could wake the reader immediately.
    Reads and receipt replay stay available. A fresh acknowledgement
    checks the exact open action, run and join when it commits. An
    intervening queue action invalidates a delayed acknowledgement.
    Eligibility holds at the decision. The owner may read the last
    message before the station sends. A permission to send ends when
    spent or withdrawn, independently of the daemon's reply.

    A withdrawn route leaves its outstanding action in the installation
    journal. The station can retire the action when its saved target
    identifies the original ordinary home or exactly one enrolled home
    in the original generation. Replacing the directory at the same path
    cannot transfer an ordinary action.
    Before it marks a pending attempt unknown, it must hold the lifetime
    lock exclusively. It keeps that outcome until the authority confirms
    closure. This releases the mailbox. The native home still owes any
    outstanding reconciliation before the next submission.

    A fixed home can settle an interrupted lifetime after every outstanding
    station action has retired. A confirmed add needs no new queue read.
    A reserved add needs exactly one matching client ID, input and native
    queue ID from the original home. Record it as pending. Absence leaves
    the reservation intact. Keep the installation's exclusive lifetime
    and any configured instance manager admission through the commit.
    Settlement preserves exclusions and wake marks. It cannot authorize
    another post, account change or resumption of a stopped turn.

    Closing a Codex home fences new native requests while allowing handback.
    Local drain waits for queue helper exit, rollout inspection and daemon
    cleanup, including a resume whose caller stopped waiting. An ordinary
    station allows the resume grace period plus the unsubscribe timeout
    before forcing its connections closed. It releases the journal last.
    Unanswered adds, removals and resumes are counted separately. Local drain
    establishes neither remote completion nor permission to switch homes.
    Manual mailbox reads stay available.

    The private recovery policy stores immutable close, bind and release receipts in installation files. Each names one installation, instance, retiring generation and attempt. Bind and release also name the replacement. An exact retry returns the original decision. Status checks the current hold and any successor before marking a receipt current. A local successor overrides stale release evidence. Missing authority or partial history keeps the home closed.

    With [fixed Desktops](interfaces.md#configuration-and-environment), the operator supplies a complete inventory for one writer. The inventory names the current home for each session separately from the addresses allowed to use it. An unknown inventory stops automatic delivery. At the first authorized reconciliation, even with no peers, the enrollment journal reserves every assigned or held address and original before exposing the inventory. Each delivery checks that the same inventory is still current. [Reserve a new pair before it joins](../runbooks/operate.md#enroll-fixed-desktops). An enrolled home alone does not exclude a new pair from ordinary delivery. Withdrawing a route keeps both identities out of ordinary delivery across restarts. A fresh matching grant can enable the Desktop again. Only unrelated peers use the ordinary home. If that home is enrolled, [the manager must report it clear](#pausing-ordinary-dispatch) before each new ordinary action. A different default home at connection setup prevents ordinary native delivery.

    For a fixed Desktop, the helper must report the configured home. Before a new post, the installed manager must confirm the named Desktop holds the original within 2 s including process cleanup and the remaining post budget. If `desktop-holder` refuses or times out, the writer has issued no new queue add. A later attempt needs fresh confirmation (rule 12). Listing existing items and retracting an unchanged post under current authority never load the thread. A recorded add cannot prove who [runs the input later](../platforms/codex.md#who-can-run-pending-input). Keep the same login and owner until pending work settles.

    An unconfirmed helper exit can close one fixed home to every original assigned there. Before a delivery pass, including the first after restart, the writer can retire that admission and replace it once drained. This requires a finished scope with a recorded cohort and only unanswered helpers. An active scope, reserved add, comparison, uncertain mutation, hazard, lost evidence, switch history or outstanding dispatch prevents automatic recovery.

    The writer takes the exclusive Bus helper lock without waiting and holds the instance manager’s lifetime through commit. It checks the same enrollment, routes, exclusions, journal revision and submissions and rechecks admission at commit. Contention leaves the home closed for a later pass while other homes continue. Boolean enrollment alone lacks the manager’s admission check. The operator must keep the signed-in account unchanged. Neither lock identifies the login.

    Recovery clears only the helper interruption. It never starts a helper or inspects the queue. The replacement keeps grants, exclusions and all submission evidence, including spent notifications. Within a writer it also keeps the original join’s refusal, retry deadline, backlog age and cleanup receipts. Subsequent delivery still needs the usual checks. See [missed Desktop wakes](../runbooks/recover.md#when-a-fixed-desktop-has-mail).

    Fixed Desktop cleanup lists the queue without reading turn history. If an accepted item is gone, its execution remains unresolved. Before another add the helper identifies the original and its history mode. For [paginated history](../platforms/codex.md#the-shared-queue), the writer scans the original’s local records in order, keeping the matching client’s user item and turn. It requires consecutive ordinals in one unchanged file, with at most 8 MiB per record and 8 MiB of turn IDs in total. A fork by reference, rollback, incomplete record, duplicate match or change during the queue recheck prevents settlement. Legacy history uses the helper’s full turn view. In either case a reappearing receipt takes precedence.

    A user Stop before pickup leaves the original nudge in the queue. After pickup, a matching turn can end before any mail was read. For a fixed Desktop only, count an interrupted or failed input as consumed once the queue item is gone and the client message ID, plain input, unique turn and terminal timestamp agree. A projected interruption without an end time is inconclusive. Keep the original nudge spent. A distinct message can receive its own queue item. Desktop still decides when to run it. Only a Bus read can advance the mailbox.

    At the mailbox cut, exactly one assignment must match the join ID, the entire [wake binding](#pure-source-observation) and the current home. Its enabled Codex thread must equal the session. Under the address lock, the writer checks the current holder against the inventory before looking up the mailbox position. If neither an assignment nor the ordinary route applies, it defers without recording coverage or inferring an empty mailbox.

    For a fixed Desktop or an ordinary fallback, the writer also checks whether this join can act on this provider. A subagent refusal skips the mailbox lookup. During back-off the writer skips it unless a recorded post may need removal. A new join, wake binding or provider gets a fresh decision. The writer checks the route again before posting or cleanup. Managed delivery uses only the enrolled writer's original connection. It never opens the default queue, removes an item or borrows a thread.

    In both modes a possible local membership write invalidates a pending borrow before the write can commit. The default provider checks this through the final request, even after asynchronous inspection. It still hands back a resume it already sent. An ordinary rejoin can reuse evidence of an earlier post only for the same provider lifetime and wake binding. This prevents another nudge if that turn rejoined before the borrow answered.

    The owner keeps the same immutable home and assignment objects while each remains valid. After authority lapses, the owner must issue a fresh home and new assignments, even when approving the same provider again. An ordinary join renewal needs a fresh assignment. A pending action rechecks both identities before dispatch. Local checks cannot exclude an independent writer. Enrollment requires independent evidence of the [joining caller](../platforms/codex.md#local-mcp-negotiation), cross-writer enforcement, and a current attachment for the same generation at use.

    The internal managed sender exposes only close and status to its controller. Its exclusive journal belongs to one installation, instance, generation and original owner. It saves the close ID before waiting for in-flight work. If the writer dies before publishing the close receipt, the same close can finish it. Restart never creates a missing journal or reopens a closed sender.

    A managed wake reserves a digest per newly eligible message under the binding and read position. A verified same-run renewal retains coverage. A partial read changes the position. An unread message becoming eligible for the first time also qualifies. A failed request may release the exact reservation only if its admission callback has closed without authorizing any write. An unanswered dispatch retains the reservation across restart. A later sweep can recover its receipt without another add. None of these steps acknowledges mail.

    Before dispatch, the sender records the operation, thread, exact input digest and client ID. The native connection checks admission at the write. A repeated operation reports the recorded outcome. While an add or its execution remains uncertain, another operation cannot post to that thread. An exact receipt can arrive during close. A matching [queue row](../platforms/codex.md#the-shared-queue) can also recover a lost queue ID. A running or completed turn alone cannot.

    The original owner keeps the authenticated connection and accounts for calls that outlive the sender. Every authority check matches the writer authenticated on that connection against the current owner and the enrollment. Two instances can hold the same thread ID. Until the owner confirms prior work settled, status withholds the inventory. The reader uses that same connection to inspect the assigned threads in the journal. It never starts a helper or loads a thread. A change of owner revision invalidates the sample, including at the journal write.

    The first matching execution pins the turn. Its live [user item ID can change](../platforms/codex.md#the-shared-queue) when history records completion. Accept that transition only for one matching client and exact input in the same thread and turn. Pin the terminal item and require an explicit completion time. If the queue row is still visible alongside the turn, keep the receipt and turn identity and sample again. A visible turn missing its recorded user, a partial view or an interrupted turn cannot clear the sender.

    Drain requires fresh evidence after local cleanup. Pending inputs, uncertain adds, running work, uncertain execution and unverified routes are checked again before bind and release. Any unknown or nonzero count prevents the transition. The installed single-home writer has no managed control connection. These internal decisions cannot enable a route or authorize an account switch.

    A managed status marked `drained` reports these five counts for the original sender. Even an idle sender needs current evidence about attached children. A change of connection or roster invalidates the observation. A conflict prevents further sends and leaves all five counts unknown, while the original owner can still close. The instance manager checks other holders and controls each placement separately.

15. **One hook waits per Claude session on each installation.** A newer
    `bus_wake` ends the previous wait for the same installation and session.
    The same session ID on a different installation keeps its own wait.
    A hook stops when its parent session goes away.
16. **Compaction recovers knowledge, not ownership.** The compact ownership lookup/helper is read-only. It supplies fixed context only after one complete exact-session/runtime observation, without joining or reading mail. Session holdings do not assign every inbox to the current agent's role. Later ownership refusals remain authoritative; unavailable, malformed, timed-out or oversized recovery emits nothing.
17. **The wake law decides which unread mail wakes.** It is applied per address and message after the read that collects unread mail, never in routing, so mail it holds back stays unread rather than being passed over. Direct mail wakes, and reactivates an inactive address; a stored pierce wakes without reactivating; other mail wakes only an active or unknown address through an unmuted ambient route. Activity is read at the pass's cut and mute coverage at each message's commit. When the address's standing can't be read, only its direct and pierced mail wakes; ambient mail stays unread, and a pass with nothing else fails. The Claude hook, the compact hook's fresh response and the Codex nudge all apply it; `bus_read` and `bus_wait` don't.
18. **A pass with only held-back mail does nothing.** When unread mail is pending but none of it may wake, the pass acknowledges nothing, posts no nudge, records no Codex coverage and leaves the cursor and the Claude wake mark where they were. A Codex nudge already queued stays queued.
19. **The wake mark is the join plus the ids of the mail that may wake, and the read position.** It moves only when that set is non-empty, and it keeps every id the same join was woken for while that mail stays unread, never just the first and last. So making an inactive address active again, by `bus_activity` or by direct mail, rings once for unread mail that was held back while it was inactive, even between mail it was woken for, because that mail was never in a mark. Going inactive, which only shrinks the mail that may wake, rings nothing, and mail the same join was already woken for doesn't ring again when it may wake again. A fresh compact response still rings for unchanged unread mail, as rule 5 allows. The service applies one coverage rule in `services/bus/src/service/model/policy/wake-access.ts`. Claude commits marks only for the current wait after its change stream closes. A superseded or cancelled wait cannot suppress the next wake. Claude compares marks for the same join, Codex retains coverage for the same run, and a passive observer supplies coverage for its exact holding.

20. **Source observation is pure and holding-bound.** It uses the current local session/runtime/installation/history/run binding, rejects an old binding across leave, takeover, replay or replacement, and preserves it across ordinary renewal. Empty/suppressed snapshots do not advance caller coverage. No observation commits coverage; that belongs to an external caller's atomic capture, independently of owner reads and native wake marks.

## Why

### The Claude wake

- **A hook, not a monitor.** Plugin monitors don't start in stream-json mode, which is how the desktop app runs Claude Code, so a monitor would never wake the sessions the owner works in. An `asyncRewake` hook wakes idle sessions in stream-json mode and in the terminal alike, so the plugin has no monitor: each session has one waiting hook, which the host starts again at each arming point.
- **A wake mark that remembers what it rang for.** Ordinary hooks wake again only for mail not yet rung for or after a read, so an ignored wake isn't repeated and a session that read part of its mail is woken for the rest. It keeps every id rather than the first and last: once the wake law holds some mail back, the mail that may wake can change in the middle (held-back mail becoming eligible) or shrink (going inactive), and a first-to-last span would miss the one and ring for the other. It is bounded by the unread mail. A compact hook is an explicit exception because compaction can erase the earlier wake from context. Its process exits after one nonempty result, so retry recovery needs no ordered event ids or persistent deduplication state.
- **Rejected: a background `agent-bus wait`.** The model had to restart it after every wake, and a forgotten restart stopped delivery without any sign. `bus_wait` stays as the wait within a turn.
- **Rejected: `serve` posting into the session's inbox socket.** `serve` isn't the session's own child, so a session that bypasses permissions holds the message, and the desktop drops it after five minutes.
- **Rejected: a hook-started watcher posting to that socket.** It would be a long-lived process per session, as the hook is, but would depend on an undocumented frame format and need supervision of its own. `asyncRewake` gives the same wake through a documented exit code.
- **Rejected: channels.** They are terminal only, behind an allowlist or a development flag.

### Inactivity and mutes

- **Held back, never passed over.** The wake law runs after the read that collects unread mail, not in routing, so mail an inactive address isn't woken for is still unread when it reads. Putting it in routing would have counted suppressed mail as read.
- **Reactivation rings the backlog once.** A session that goes inactive and is later woken by direct mail, or activates itself, should learn that ambient mail arrived meanwhile, once. Ringing again for mail its join was already woken for would repeat a doorbell it ignored (rule 5). The wake mark already records exactly the mail it was woken for, so the rule needs no state beyond it.
- **Activity is folded, not stored.** Commands are their own nodes, and activity at any cut is folded from presences, commands and direct mail. A delivered message never writes activity, so reactivation by direct mail costs no write and a replay or a takeover can't be raced by a stored flag.
- **Pierce "all" asks first.** The sender sees exactly whom it would wake, and confirms that set by digest. Nothing is held between the two calls, so a stale confirmation is just refused with the new set.

### The Codex wake

- **A nudge in the thread's own queue.** Any app-server can add to a thread's queue without loading it, and whichever app-server has the thread loaded runs the item, so one route reaches idle, busy and unloaded threads alike. A queued item runs as the owner's own input, which is why the nudge carries no sender text (rule 2).
- **A short-lived app-server of `serve`'s own for the post.** The post and the removal need only `thread/queue/list`, `thread/queue/add`, `thread/queue/delete` and `thread/read`, which any app-server serves without loading the thread. So `serve`'s own is never a writer, and posting works even with the daemon down or the thread ineligible; the nudge runs wherever the thread is next loaded. Ending it before the lock is released bounds it (rule 14).
- **The release’s pinned Codex CLI, with no `PATH` fallback.** Each dependency update qualifies the experimental queue protocol ([platforms: Codex](../platforms/codex.md#the-bundled-cli-and-private-app-servers)). `serve` runs under launchd, whose `PATH` has no `codex`, and another CLI's protocol could differ. For daemon threads, the daemon must accept the same protocol.
- **Posting through the queue helper.** An unconfigured home can post while the daemon is offline. With a listener check, the daemon supplies evidence and the same helper owns the add.
- **Select a Desktop locally.** Two local Desktops can have distinct Codex homes behind one installation. Moving the Bus writer closer to the ledger cannot establish which Desktop owns a thread. The default helper and explicit per-home helpers share the same mailbox authority. A second home requires a trusted local assignment under rule 14 and evidence of [who can run pending input](../platforms/codex.md#who-can-run-pending-input). The desktop owns its app-server's stdio. The Bus does not drive its windows through the coordination socket.
- **Rejected for the post: `thread/queue/start`.** It runs an item only where the thread is already loaded, so `serve`'s app-server would first have to resume the thread and become its writer.
- **Borrowing through the daemon.** Whoever resumes a released thread first becomes its writer for its own unload delay: once, the daemon took a desktop thread that way, and the owner's window was locked out ([platforms: Codex](../platforms/codex.md#the-gap-after-a-thread-is-released)). So agent-bus takes a lock only by a borrow, and a queue add loads nothing. A borrow takes the lock only when no other process holds it, and only for the bus's turns: the daemon lets the thread go 5 s after it is idle and unsubscribed. Without a borrow, a thread loaded nowhere kept its mail until a human opened it.
- **A 5 s release, not 0, and not the global delay.** A release of 0 would race the nudge: Codex fires the unload and the queue dispatch on the same idle event ([platforms: Codex](../platforms/codex.md#the-gap-after-a-thread-is-released)). A longer one would hold the lock against the owner for no gain. Waking doesn't depend on the global `thread_unload_delay_secs`, since each borrow carries its own release.
- **Eligibility read from the rollout.** No Codex call reports a thread's stored settings without loading it, and a borrow of a thread that could wait on a person would hold the lock with nobody to answer. Failing closed leaves an unrecognised thread as it would be without borrowing.
- **Interrupted threads aren't borrowed.** Codex runs no queued input for them, so a borrow would load the thread, run nothing and let it go. `thread/queue/start` would bypass that, but it would have the bus start a turn the owner just stopped (rule 8). An errored turn doesn't stop the queue, so it isn't treated as interrupted.
- **Removal by recorded ids and exact text.** Owner input can quote the nudge's header or be our text word for word, so neither a prefix nor a found nudge proves authorship. Removing from the read path was rejected, since a read would then have to reach Codex; the 15 s tick is soon enough. The owner accepted the one remaining race, an edit in the short window between list and delete ([platforms: Codex](../platforms/codex.md#the-shared-queue)), to save an empty turn after most mid-turn reads.
- **Reconciling on a schedule.** A borrowed turn can end without reading, and a daemon restart can cut one off. Leaving such mail until a human acted was rejected; the schedule costs at most one extra turn an hour, only for a thread whose mail stays unread.
- **Wake state per run of joins, not per join.** Woken threads often call `bus_join` before reading, against the nudge's wording, and per join each rejoin queued a second nudge that ran empty.
- **The owner's threads stay Local.** The first fix for the writer-lock incident was to move the owner's threads onto the daemon, through an SSH project to the same machine or the `CODEX_APP_SERVER_WS_URL` override. An SSH project loses desktop features, and the override loses at least `codex_app` ([platforms: Codex](../platforms/codex.md#what-desktop-capable-means)), so the owner stays in Local threads, and the bus reaches them through their queue instead.

Rejected and retired Codex routes:

| Alternative | Why not |
| --- | --- |
| The Codex `Stop` hook, reading mail inline at turn end | Once reads needed no approval, the nudge alone reached idle, busy and unloaded threads. The hook only added inline delivery, an empty turn after it, and a hidden failed read |
| The daemon deliverer: `serve` classifying threads at join, resuming them and starting turns | A bus-started turn made the daemon a second writer and locked the owner out of a desktop thread, and it marked mail read before the thread read it |
| The desktop's `threads/wake` link | It can't replace the queue add, since it carries no message, only "run what's queued"; nor the writer's poll, since it fails for a thread another app-server holds, whose own poll runs the item. At most it could complement them for threads loaded nowhere, which the borrow covers instead. It holds a woken thread until the app restarts, which shuts out the daemon and SSH projects ([platforms: Codex](../platforms/codex.md#the-threadswake-link)), and it is private |
| Loading in `serve`'s own app-server, or with `codex exec resume` | The bus would become the turn's writer, tied to a process meant to exit |
| Passing `approvalPolicy: "never"` on the borrow | A resume persists the settings it applies, so it would outlive the borrow |
| Supervising borrowed turns, or a hard time limit on them | Both mean interrupting turns, the steering the bus gave up. Eligibility makes the blocking cases ineligible instead, and eligible turns end on their own |

## Limits

A loaded listing describes one daemon at one instant. A thread can change state before a resume, and a listed thread can have a stopped agent loop. A deadline, disconnect or `serve` restart cannot prove remote cancellation. Four unresolved reservations block further borrows by that deliverer, even after all four sockets close. Existing clients can still process queued mail. [Diagnose the writer](../runbooks/recover.md#the-codex-daemon-is-wedged) before considering recovery.

### Shared by both

| Limit | Status |
| --- | --- |
| **Each pass checks ownership, position and wake eligibility.** The change stream and 15 s tick prompt delivery and waiting `bus_wake` calls. Both can reuse [routing evidence](#reusing-a-native-mailbox-scan) under the configured history rules | Known limit |
| **A presence read checks the first commit at its boundaries.** A temporary switch that ends between those observations can go unseen. Reuse still requires a fresh match for the exact retained commit at the observed transaction. Quiesce readers before restoring a ledger | Known limit |
| **The writer retains up to 512 KiB of native routing proof per installation.** The budget includes encoded routing for the subscriber and the proof keys. An oversized result or a provider without native commit identity requires ordinary history reads. By default a new commit clears the proof. With unrestricted history enabled, Codex and Claude share the budget. Each address also accounts for its commit and subject bound. A proof must fit before compression. The reader losslessly compresses routing of at least 1 KiB when that saves space. Under pressure it evicts proofs from other cuts in least recently used order. When the remaining space cannot fit a new proof, the reader returns the full result without retaining it. This preserves repeat hits for the same cut across ordered sweeps. Restart clears all proofs | Known limit |
| **A retained route can disagree with a fresh scan on damaged input.** A proof keyed by commit can outlive a change in [history visibility](../platforms/fluree.md#mailbox-history-visibility) after a repeated assertion on an occupied subject. Ordinary message writes check subject vacancy. [Retire the readers](../runbooks/operate.md#identify-the-fluree-operator) before replacing a store or rebuilding its index administratively. | Known limit |
| **One native commit has a shared 32 MiB budget for retained presence and command response bytes.** The 2 MiB threshold for retaining decoded presence measures the original response. The decoded objects use additional heap. Each fresh activity response has its own 32 MiB read cap. A proof that exceeds the shared retention budget is read again on the next pass. A larger presence response can still establish ownership, and the activity fold then checks presence through its bounded query | Known limit |
| **One writer for the ledger.** Running a second writer for the same ledger or a second dispatcher for the same native home can duplicate nudges. Use a separate store and isolated homes for checks. | Known limit |
| **Activity reads grow with history.** A pass with pending ambient mail folds the address's activity from every presence and command in the ledger at its cut, and `bus_peers` and orientation members do the same per query. Cost grows with the number of presences and commands, not with mail | Known limit |
| **A participant needs a live link to the writer.** It cannot determine new wake eligibility while disconnected. Existing accepted queue work may still run. After reconnecting, check the [station wake path](../runbooks/deploy-checks.md#check-the-station-wake-path). | Known limit |
| **A direct-mail scan stops at 10,000 candidates** after the address went inactive, and its activity is then unknown, which wakes as active | Known limit |

### For Codex threads

A station can borrow an eligible ordinary thread after observing its queued
input. A stopped original can keep a fresh notification without a resume.
Only an exact post receipt from the same running station permits cleanup.
A restart loses that receipt. It preserves the journal needed to close any
unfinished action. A withdrawn assignment still needs its pinned recovery
identity. Keep unguarded writers and their delayed writes out of a deployment
that enables this path.

| Limit | Status |
| --- | --- |
| **An unresolved managed add can block retirement indefinitely.** Once a queue row disappears, an empty queue and a completed turn cannot establish the missing receipt. Neither a timer nor a fresh placement ID authorizes a resend. | Internal managed sender only. No automatic recovery from conflicting evidence. |
| **Managed inspection requires complete pages.** Each requested thread must fit one queue page and one full turn page of at most 100 entries each. A continuation leaves the decision open because pages can span different states. | Internal original-owner connection only. The installed writer does not use this inspection. |
| **A thread can receive nudges for multiple addresses.** Reading both inboxes in the first turn can leave an empty turn for the other address. | Known limit |
| **A reader can arrive too late.** A replacement may already be queued when the first turn reads the burst. The writer can take that item before cleanup, causing an empty turn. A cleanup response alone cannot establish execution. | Known limit |
| **Only a nudge this `serve` added in the current run of joins is removed.** One found waiting (an add whose answer timed out, one from an earlier run, or one from before a `serve` restart) covers the mail but runs once, empty, after a mid-turn read | Known limit |
| **An owner's edit of our nudge** landing in the short window between the list and the delete is deleted with it, since Codex deletes by id with no check on content ([platforms: Codex](../platforms/codex.md#the-shared-queue)). It is the only owner input removal can touch | Accepted risk, chosen by the owner |
| **Removal holds the address's lock** on the first cycle after a read, for Codex work of up to 6 s plus the app-server's shutdown, so a `bus_read` or `bus_wait` by the same thread can wait that long. The post already does the same | Known limit |
| **A queued item of a shape `serve` doesn't know reads as no text.** If Codex changed the item format, a waiting nudge could go unrecognised and a second be added when mail not yet covered arrives; coverage still limits this to one per new mail or read. A recorded nudge listed in that shape would read as edited and be left | Known limit |
| **The queue methods (`thread/queue/*`) are experimental.** The helper ships with the Bus release. The desktop and existing daemon can update independently. A change shows as logged errors, and the mail waits unread | Accepted risk |
| **Eligibility depends on Codex's rollout format,** since no Codex call reports the stored settings. A format change makes threads ineligible, with a warning, which leaves them as they were before borrowing. Compressed rollouts (`.jsonl.zst`) aren't found, so they aren't borrowed | Accepted dependency |
| **An administrator's `requirements.toml` can override `never`** with a warning, not an error, so a thread read as `never` could run under another policy ([platforms: Codex](../platforms/codex.md#what-a-resume-restores)) | Accepted risk |
| **Ineligible threads aren't woken while loaded nowhere,** such as sandboxed `on-request` threads and the older `workspace-write`. Their nudge waits until the thread is next loaded | Known limit |
| **An interrupted thread's mail waits** for its next input: Codex runs no queued input after an interrupted turn ([platforms: Codex](../platforms/codex.md#an-interrupted-thread-runs-no-queued-input)), by the owner's Stop, a quit mid-turn, a budget limit, or a `codex exec` run exiting mid-turn. The nudge stays queued and the log says why. On the ordinary route, a nudge cut off this way can be re-posted at the next reconcile after a rejoin. Fixed Desktops keep a proven consumed attempt spent | Known limit of the platform |
| **A borrowed desktop thread shows "open in another app"** in the desktop until 5 s after it goes idle. Opened after that, it opens normally with no Retry | Accepted limit |
| **Borrowed turns run on the daemon,** without the desktop app's tools, and post no desktop notification. A thread that needs desktop tools on an unattended wake has no route that gives both | Known limit (a Codex gap) |
| **The daemon can keep an earlier login** after a Codex login change ([platforms: Codex](../platforms/codex.md#the-daemon)) | Known limit: [verify the serving route before recovering](../runbooks/recover.md#attribute-a-codex-turn-failure) |
| **An unresponsive daemon** can accept connections while requests time out. A timed-out borrow backs off; a lost reply does not establish writer exit or request outcome ([recover](../runbooks/recover.md#the-codex-daemon-is-wedged)) | Known limit |
| **A nudge run on a thread already loaded restarts its holder's idle clock,** so each message can prolong that holder's lock by up to its unload delay ([platforms: Codex](../platforms/codex.md#the-bundled-cli-and-private-app-servers)). A daemon restart or update during a borrow reloads the thread under the global delay, not the borrow's 5 s | Known limit |
| **A borrow can land after a takeover, a rejoin or a leave.** Its result applies only to the run it was for, but it costs one turn in the old thread, whose `bus_read` is refused | Known limit |
| **A resident thread keeps its delay until it reloads.** The next load in a directly started app-server picks up a [file edit](../platforms/codex.md#how-long-a-thread-stays-loaded). | Reload without restarting the managed daemon remains unverified |
| **Another machine's desktop running a nudge,** and a desktop subagent's add being refused like the daemon's | Unverified |

### When a Claude session isn't armed

| Limit | Status |
| --- | --- |
| **A turn the user interrupts arms nothing.** The previous hook keeps waiting unless it already fired; if it did, no hook waits until the next turn ends or the session restarts | Known limit |
| **A result lost in transit.** If `bus_wake` returns but the hook dies before printing, the mark has moved, so that unread mail doesn't wake the session until it changes, a compact hook runs, or `serve` restarts. A surviving compact hook retries fresh after a transport failure. Mail stays unread and readable | Known limit |
| **Fresh means one response per actual compact hook invocation, not exactly once per platform event.** Repeated direct fresh API calls or duplicate host invocations can each ring. A delayed older invocation can replace a newer waiter under the existing last-request policy. A cancelled/superseded compact hook does not transfer its fresh intent to an ordinary hook | Accepted lifecycle bound |
| **Idle longer than 30 days:** the hook's timeout kills it, and nothing wakes the session until its next arming point | Known limit |
| **During an outage** of `serve` or its store, each arming point leaves one hook retrying for up to 10 minutes; after that, nothing waits until the next arming point | Known limit |
| **After `/clear`,** mail to an address the old id held wakes the session once more, through the old hook | Known limit |
| **A `serve` restart forgets the woken marks,** which may wake a session once more per address with unread mail | Known limit |
| **`StopFailure` with `asyncRewake`** is documented by Claude Code but wasn't probed ([platforms: Claude Code](../platforms/claude-code.md#hooks)) | Unverified |
| **Native installed manual compact recovery** has bounded CLI qualification under normal settings, including exact Codex trust and a subsequent Claude async wake. Automatic compaction, children, multiple holdings and ordinary-team adoption are not established ([platforms: Claude Code](../platforms/claude-code.md#hooks), [Codex](../platforms/codex.md#hooks)) | Qualified only as stated |

## Rests on

Codex ([platforms: Codex](../platforms/codex.md)):
- [the shared queue](../platforms/codex.md#the-shared-queue): any app-server adds without loading the thread, the writer runs items as turns, queue item ids and `delete`, a subagent's refused add, and the measured times;
- [one writer per thread](../platforms/codex.md#one-writer-per-thread): the writer lock and its refusal;
- [how long a thread stays loaded](../platforms/codex.md#how-long-a-thread-stays-loaded): the unload delay, per request and global;
- [what a resume restores](../platforms/codex.md#what-a-resume-restores) and [a resume with no client](../platforms/codex.md#a-resume-with-no-client): the basis of eligibility and of the borrow;
- [the daemon](../platforms/codex.md#the-daemon): how it starts, outlives its starter and keeps its login;
- [the gap after a thread is released](../platforms/codex.md#the-gap-after-a-thread-is-released): the writer-lock incident, and why the release isn't 0;
- [the bundled CLI and private app-servers](../platforms/codex.md#the-bundled-cli-and-private-app-servers): why a short-lived app-server never meets the writer lock;
- [`codex exec`](../platforms/codex.md#codex-exec), [an interrupted thread runs no queued input](../platforms/codex.md#an-interrupted-thread-runs-no-queued-input) and [persisted status events](../platforms/codex.md#persisted-status-events);
- [approvals for MCP tools](../platforms/codex.md#approvals-for-mcp-tools), [what desktop-capable means](../platforms/codex.md#what-desktop-capable-means) and [the `threads/wake` link](../platforms/codex.md#the-threadswake-link).

Claude Code ([platforms: Claude Code](../platforms/claude-code.md)):
- [how Claude Code runs](../platforms/claude-code.md#how-claude-code-runs): the desktop app's stream-json mode;
- [hooks](../platforms/claude-code.md#hooks): `asyncRewake` waking idle sessions on exit 2, `SessionStart` starting a turn, the `timeout` as a kill deadline, the session id in the input, Claude Code's environment, and `claude -p` ending async hooks;
- [session ids](../platforms/claude-code.md#session-ids): how `/clear`, forks and subagents change or share the id;
- [plugin monitors](../platforms/claude-code.md#plugin-monitors), [the session inbox socket](../platforms/claude-code.md#the-session-inbox-socket) and [channels](../platforms/claude-code.md#channels): the routes rejected in [Why](#the-claude-wake).

Antigravity ([platforms: Antigravity](../platforms/antigravity.md)):
- [MCP client and transport](../platforms/antigravity.md#mcp-client-and-transport): user-scope Streamable HTTP connection to loopback `serve`;
- [plugins and hooks](../platforms/antigravity.md#plugins-and-hooks) and [session identity and waking](../platforms/antigravity.md#session-identity-and-waking): synchronous-only hooks, distinct conversation UUIDs and interactive pull-only participation.

The [Fluree event stream](../platforms/fluree.md#the-event-stream) signals ledger changes. [Mailbox history visibility](../platforms/fluree.md#mailbox-history-visibility) determines which assertions and retractions a fresh scan can see.

## History

- [Writer presence and history](../frames/writer-presence-history.md) measures the cost of checking the same roster across independent reads.

- [Station delivery](../frames/station-delivery.md) exercises a guarded add, handback and restart.

- [Station recovery](../frames/station-recovery.md) covers a lost writer and a withdrawn assignment.
- [Fixed home recovery](../frames/fixed-home-recovery.md) covers the interrupted native lifetime after retirement.
- [Ordinary station queue](../frames/ordinary-queue.md) records a surviving helper and a lost retirement response.
- [Fixed station dispatch](../frames/station-dispatch.md) records the delayed-write and recovery checks.

- [Guarded wake history](../frames/guarded-wake-history.md) compares the cost of checking the previous wake separately and in the short history request.
- [Fixed Desktop delivery](../frames/fixed-desktop-delivery.md) records the queue-only implementation and the limits of the two-backend check.
- [Selecting a Desktop](../frames/desktop-routing.md) records the placement decision and the outstanding proof on two local clients.

- [Provider-side wake scans](../frames/wake-evidence.md) records the transfer experiment and its limits.

- [Habitat launch and shutdown](../frames/habitat-launch.md) records the relocated observation and provider failure checks.
- [Habitat writer](../frames/habitat-writer.md) records installation checks, the shared listener and shutdown behavior.

- [Sharing a verified wake scan](../frames/native-wake-scans.md) records the Claude wait path and the bound on skipped history.
- [Checking a new commit before reusing a mailbox scan](../frames/advancing-mailboxes.md) records the disjointness check, fallback and controls.

- [Stable native delivery](../frames/stable-native-delivery.md): installation identity replaces hostname routing for both runtimes.
- [Recorded wake prerequisites](../frames/wake-prerequisites.md): senders and the roster see joins that can't take a native wake.
- [compact-recovery](../frames/compact-recovery.md): read-only ownership recovery and the current-guidance route after compaction.

The frames that made delivery, indexed with what superseded what in [frames](../frames/README.md):
- **Codex:** [codex-wake](../frames/codex-wake.md) (the writer-lock incident), [queue-wake](../frames/queue-wake.md) (the nudge in the thread's own queue), [one-codex-route](../frames/one-codex-route.md) (one route for every thread), [simplification-pass](../frames/simplification-pass.md) (the `Stop` hook retired), [load-on-mail](../frames/load-on-mail.md) (the borrow, eligibility and reconcile) and [nudge-hygiene](../frames/nudge-hygiene.md) (runs of joins, removal, interrupted threads).
- **Inactivity:** [reachable-inactivity](../frames/reachable-inactivity.md) (activity, mutes, the wake law and pierce). Review found that a first-to-last wake mark lost the wake for held-back mail that became eligible and rang again when mail was only held back, so both runtimes now record the ids rung for plus the read position (rule 19); the frame keeps its original wording.
- **Claude Code:** [claude-wake](../frames/claude-wake.md) (the `asyncRewake` hook) and [finish-swap](../frames/finish-swap.md) (the one-manifest plugin, and `wait` removed).
