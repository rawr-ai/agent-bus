# Codex

How Codex runs threads: the facts agent-bus rests on. What agent-bus does with them, and why, is in [delivery](../architecture/delivery.md); what it may do to a thread is in [connections](../architecture/connections.md). Unless a statement names another version, these findings were made on Codex 0.164.0-alpha.11.1 and desktop 26.1021.31345. Each is marked with its basis, as [platforms](README.md#how-claims-are-marked) defines, and the [findings table](README.md#version-sensitive-findings) lists them with their versions.

## Local MCP negotiation

**Verified with local binaries on 2026-12-23.** Codex CLI 0.174.0 and 0.177.1
app-servers offered `2025-06-18` to a disposable HTTP writer. When the server
offered only `2026-07-28` and `2025-11-25`, both used November after
initialization. Each discovered 21 tools, read the empty roster, received a
tool error naming the timeout bound, joined a synthetic address, completed an
empty wait and left. Session DELETE returned 204. With June also available
both used June, and the same out-of-range wait returned JSON-RPC invalid
parameters. With July alone 0.177.1 received HTTP 400 on initialization and
listed no tools. These checks used ephemeral threads and a loopback relay
that recorded methods, protocol versions and status codes. The Desktop UI
and existing sessions were outside the comparison.

**Verified in disposable homes on 2026-12-27.** On both Codex 0.174.0 and
bundled 0.180.0-alpha.5.1, two signed-out Unix WebSocket app-servers each
loaded a copy of the same thread ID. A turn through a loopback model and a
direct `mcpServer/tool/call` control reached the stdio MCP child of the
selected writer. In all eight calls the OS parent distinguished the two
writers. Codex supplied the selected `_meta.threadId` even when the direct
call provided a different metadata value. The child lacked
`CODEX_THREAD_ID`. The calling client can select a thread in a direct RPC.
The writer and selected thread alone cannot identify who authorized a call.

**Read in both versions.** The launcher-supplied MCP socket is selected
only for a stdio app-server in the [stable](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/app-server/src/message_processor.rs#L428-L434)
and [bundled](https://github.com/openai/codex/blob/60f833706f78dd3b923817d27484e6c6b1d79684/codex-rs/app-server/src/message_processor.rs#L460-L465)
sources. A Unix WebSocket app-server can still launch a regular stdio MCP
child as in the experiment above.

## The app-servers on a machine

A Codex thread runs in an app-server: the process that holds its state, runs its turns and serves clients over JSON-RPC. A machine can run several at once, all sharing `~/.codex`.

| App-server | Started by | Clients reach it over | Runs |
| --- | --- | --- | --- |
| **The desktop app's own** | The ChatGPT desktop app, as a child process: the bundled CLI's `codex app-server`, with the desktop's `-c` overrides | stdio, from the app only | Local-project threads. The only app-server with the desktop's features |
| **The daemon** | `codex app-server daemon start`, from the first `codex` TUI or other client to need it; or, unmanaged, a desktop SSH project's connection to the SSH host; nothing starts it at boot ([below](#the-daemon)) | The control socket `~/.codex/app-server-control/app-server-control.sock` | `codex` TUI threads, threads started on the control socket, and desktop SSH-project threads arriving through `codex app-server proxy` |
| **`codex exec`'s** | Each `codex exec` run, in its own process | In-process | That run's thread, until the run exits |
| Others | A private `codex app-server` on stdio; the OpenAI tunnel client (on demand) | stdio | Whatever their client starts |

Verified live from the process lists on both machines, except the tunnel client's, which comes from the earlier [codex-wake](../frames/codex-wake.md) investigation and wasn't rechecked. `codex queue` is a client, not a server of its own: it adds through the running daemon, refuses `--no-daemon`, and starts an embedded server only when no daemon is running (read in `tui/src/session_queue_commands.rs`). The daemon may run a different version from the CLI: on the other machine it is 0.165.0 beside 0.164 CLIs, since the managed daemon updates itself ([below](#the-daemon)).

## The bundled CLI and private app-servers

- **The desktop app bundles a Codex CLI** at `/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`. It is what the desktop runs as its own app-server, so it is the same build as the app-server that reads the desktop's queue (verified live from the process lists on both machines; the versions are in the [installed versions](README.md#installed-versions)).
- **Queue access does not load the thread.** A `codex app-server` started on stdio for the purpose answered `thread/queue/list`, `add` and `delete` on a thread nobody had loaded, each in well under 0.1 s, and never loaded the thread (verified live, 0.164.0-alpha.11.1, [queue-wake](../frames/queue-wake.md#what-it-rests-on)). `thread/read` works the same way (verified live, [load-on-mail](../frames/load-on-mail.md#decisions)).
- **A producer can exit before the next process reads the queue.** Verified on disposable macOS app-servers, 2026-12-28. Stable 0.180.0 exchanged queued submissions in both directions with 0.174.0, the daemon binary 0.177.1 and the desktop CLI 0.180.0-alpha.5.1. The next process listed the same queue ID, client ID and plain text on the unloaded rollout, removed the item and saw an empty queue. The [hosted macOS check](https://github.com/rawr-ai/agent-bus/actions/runs/52244029959/attempts/2) also cold-started the packaged 0.180.0 daemon and checked its version. These checks do not run a model turn or open the desktop UI.
- **Queue access needs no plugin startup.** Verified on bundled Codex 0.171.0-alpha.13.2, 2026-11-28, in disposable homes with network denied, a synthetic rollout and a local Git marketplace. With plugins enabled in the config, stdio app-server startup called `git ls-remote` on the fixture. A deliberately slow Git stand-in was still running after the app-server exited. With `app-server --disable plugins` the same read, list, add and delete succeeded, the config stayed unchanged, no Git call was recorded and the helper's process group was empty at exit. This prevents that lookup; it does not clean up earlier processes or guarantee arbitrary descendants will exit.
- **So a short-lived app-server never meets the writer lock.** The lock is taken when an app-server loads a thread ([below](#one-writer-per-thread)), and list, add, delete and read don't load it. They therefore work while the desktop or the daemon holds the thread, and while nobody does (the lock is verified live; that these calls never take it is read in code and consistent with the runs above).
- **The queue methods are experimental,** and the CLI that makes the calls must speak the protocol of the app-server it reaches. On 2026-10-28 the other machine ran daemon 0.165.0 alongside bundled CLI 0.164.0-alpha.11.1. Queue posts and [resumes with no client](#a-resume-with-no-client) worked on that pair (verified live).
- **A queue is per machine.** `queue_1.sqlite` is in the `~/.codex` of the machine that stores the thread, so only a client of the same user and Codex home, on that machine, reaches it. For a desktop SSH project that machine is the SSH host ([below](#across-machines-ssh-projects)).
- **A launchd job has no `codex` on its `PATH`** (verified live), so a process that runs under launchd needs the CLI's path.
- **A queued item that runs on a thread already loaded restarts the holder's idle clock,** so it can prolong that hold by up to the holder's delay (verified live, the second edge case [below](#how-long-a-thread-stays-loaded)).

## What Codex keeps where

Read in the Codex source at tag `rust-v0.164.0-alpha.11.1`; the writer lock was also seen live.

| Shared through `~/.codex`, on disk | Per app-server, in memory |
| --- | --- |
| Rollouts (`sessions/…/rollout-*.jsonl`): each thread's history | Which threads are loaded |
| `state_5.sqlite`: the thread index the lists read | Subscribers (connected clients) |
| `queue_1.sqlite`: every thread's queued input | The rollout recorder, turn state and pending approvals |
| `thread-writer-locks/<id>.lock`: an `flock` held while a thread is loaded | |
| `config.toml`: settings, including `thread_unload_delay_secs` | |

So any app-server on the machine can list a thread, read its history or add to its queue, but only the one that has the thread loaded can run it.

## One writer per thread

A thread has one writer: the app-server holding its lock (verified live with two stdio app-servers, and read in `rollout/src/writer_lock.rs`; 0.165.0 has the same code).
- A second app-server's `thread/resume` is refused: "thread … already has an active writer" (JSON-RPC error -32600). Its `turn/start` returns "thread not found".
- It can still `thread/read` the thread from disk, including turns the writer ran.
- When the writer unloads the thread, the lock is released and another app-server can resume it and become the writer. The first gets no notifications of the second's turns, though its reads from disk show them.
- Two turns never run at once: the rollout is one clean sequence.
- After a crash, the lock file stays but nothing holds it, and another app-server can resume the thread at once. Each app-server's first acquisition sweeps such stale files (verified live).

- **A client can attach to a thread the daemon holds** with `codex resume --remote unix:// <thread id>`, with no restart (reported in [codex-wake](../frames/codex-wake.md#operations-the-owners-machines); not rechecked).

What a person sees (read in code): the TUI shows a read-only view, "This thread is open elsewhere". The desktop shows "This is open in another app", with **Retry** and **Fork chat**.

**Loaded threads are local to one app-server.** Verified live on macOS 2026-12-13. In a disposable Codex 0.174.0 home, `thread/loaded/list` omitted the synthetic thread before resume. After resume only the owning app-server listed it. On a managed 0.177.1 daemon, two listed threads still had writer locks after their agent loops logged exit. A listing alone cannot establish that a thread will run queued input. A complete negative listing does not reserve a thread for the next resume.

**Live status belongs to the answering app-server.** On macOS Codex 0.174.0, the owner reported `idle` while an independent reader reported `notLoaded` for the same disposable thread (verified live 2026-12-10). Neither a queue listing nor `notLoaded` on another server establishes that the writer can be restarted.

**A prepared thread can be idle before its first turn.** Verified live 2026-12-30 with two signed-out macOS Codex 0.180.0-alpha.5.1 app-servers sharing a disposable home. Resuming with compaction history persisted session metadata, the compaction item and settings. Both readers saw zero turns and the loopback model received no request. With `includeTurns: false`, the owner's `thread/read` returned `idle` before pickup, `active` with `activeFlags: []` during the queued input's single model request, then `idle` after `turn/completed`. The independent reader reported `notLoaded` both before and during execution.

**An `interrupted` response need not be a recorded interruption.** [`thread/read`](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/app-server/src/request_processors/thread_processor.rs#L3275-L3319) combines persisted data with the answering process's runtime state. When that process sees no active thread, it [projects `inProgress` turns as `interrupted`](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/app-server/src/request_processors/thread_lifecycle.rs#L1600-L1614). In a separate check on macOS Codex 0.174.0, 2026-12-10, `thread/read` with turns reported `notLoaded` in two network-denied disposable homes: `interrupted` for a synthetic rollout with only `task_started`, and `completed` when the same turn also had `task_complete`. No thread was resumed and neither rollout changed. This checks the stored-only view, not the behavior of a turn running on another app-server.

**Waiting flags.** On the owner, [`waitingOnApproval` and `waitingOnUserInput`](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/app-server/src/thread_status.rs#L432-L456) in `activeFlags` indicate what the runtime awaits. Neither establishes that the requested operation ran or completed. Both were read in code on Codex 0.174.0 and remain unexercised in the disposable checks.


## How long a thread stays loaded

**Which delay applies?** For an ordinary top-level thread, the idle timer starts at the later of the last retaining unsubscribe and the end of activity. The thread uses the delay chosen at load. The timer permits shutdown. Writer acquisition confirms release. A resume that finds a subscriber or an active turn can leave that configuration intact. An idle, unsubscribed thread may instead reload with the new overrides. Read in the [0.177.1 resume path](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/app-server/src/request_processors/thread_processor.rs#L4966-L5021) and [0.180.0 resume path](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_processor.rs#L5088-L5143). In 0.180.0 a [passive observer](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_lifecycle.rs#L75-L95) can allow idle eviction. [Inherited child subscriptions](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_lifecycle.rs#L381-L406) can take this path.

**Defaults and overrides.** The top-level `thread_unload_delay_secs` in `config.toml` is measured in whole seconds. The source default was [1,800 in 0.165.0](https://github.com/openai/codex/blob/rust-v0.165.0/codex-rs/core/src/config/mod.rs#L4101). It is 60 in [0.177.1](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/core/src/config/mod.rs#L4423-L4426), [0.180.0](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/config/mod.rs#L4492-L4495) and [0.180.0-alpha.5.1](https://github.com/openai/codex/blob/rust-v0.180.0-alpha.5.1/codex-rs/core/src/config/mod.rs#L4492-L4495). A per-load setting can override the file.

**Verified on disposable macOS app-servers, 2026-12-28.** A second process had to fail with an active writer and later acquire that same synthetic thread. The [handback qualification](../../scripts/fixtures/qualify-codex-handback.ts) exercised the [queue interoperability pairs](#the-bundled-cli-and-private-app-servers) on both machines. It covered a normal borrow and a successful resume whose reply the relay withheld. The original connection removed its subscription in each case. An independent connection received `notSubscribed` and could not release another subscriber’s writer. The [0.177.1 handler](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/app-server/src/request_processors/thread_processor.rs#L1229-L1259) and [0.180.0 handler](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_processor.rs#L1303-L1331) identify the calling connection. The lost-reply test uses a shorter timeout and grace than production. Its clock starts at the preceding cold borrow.

Three additional checks isolated the timer on empty threads without user sessions or turns.

- **Load.** On 0.177.1, the competing desktop CLI acquired an ordinary thread about 60 seconds after unsubscribe with the default and about 300 seconds after unsubscribe with a 300-second override. A thread the Bus found resident followed those same timings. A cold Bus borrow requested five seconds and took about five seconds to release under both configurations.
- **Second subscriber.** With the private home set to 300 seconds on 0.177.1 and 0.180.0, the first connection resumed a thread with a five-second override. A second connection resumed it without an override and retained it for over seven seconds after the first left. A competing writer acquired it about five seconds after the last unsubscribe.
- **File edit.** On those two binaries, changing the private home setting from three seconds to seven and reversing the comparison changed the next load without restarting the app-server. The thread already loaded kept its original delay in both directions. These were directly started app-servers. Managed daemon reload and desktop UI retention require their own evidence.

**Earlier checks.** The [load-on-mail experiment](../frames/load-on-mail.md#what-it-rests-on) distinguished an attached client from an idle thread that could reload (verified live on 0.164.0-alpha.11.1, matching rule read in 0.165.0). A zero delay permits immediate unload in those sources.

- **Per server.** On those builds, `-c` applied to a directly started app-server. The daemon start command dropped `-c`, and restart kept only boolean `features.*` overrides (read in `cli/src/main.rs` and `backend/pid.rs`).
- **No release on demand:** `thread/unsubscribe` still waits for the delay, and 0.164 has no `thread/close` or `thread/unload`.

**Disconnect and cleanup (read in Codex 0.177.1).** The app-server can [remove the outbound route before asynchronous cleanup](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/app-server/src/lib.rs#L1212-L1227). [Cleanup](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/app-server/src/message_processor.rs#L959-L995) drains requests and other resources before [removing subscriptions](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/app-server/src/thread_state.rs#L958-L982). The RPC drain timeout covers only that step. The [listener](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/app-server/src/request_processors/thread_lifecycle.rs#L588-L595) samples current subscribers when forwarding an event. A [drop for a disconnected connection](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/app-server/src/transport.rs#L219-L239) establishes that the route was absent at send time. The warning alone identifies neither the thread nor the client. Repeated drops during fresh activity can indicate unfinished cleanup. A closed socket alone cannot start the unload clock.

**The desktop's own hold.** The desktop app never unsubscribes a thread that any view shows. Once it is off screen, it unsubscribes it after 3 h inactive, or when it falls out of the 10 most recently used inactive threads; a running turn or a pending request keeps it (read in `app.asar`, `inactiveThreadUnsubscriber`). The server's delay then runs on top, so a desktop thread is held while on screen, and for up to about 3 h plus the delay after. Quitting the app frees its locks (verified live).

**Edge cases** (verified live, on a server with a 20 s delay):
- A turn running when the delay expires keeps the thread; it was released 20.1 s after the turn ended.
- A queued item that runs during the window extends the lock: added 3 s after the client left, it ran headless, and the lock went 20.1 s after its turn.
- A queued item on an unloaded thread waits, and runs within 0.2 s of the next resume.

**Who meets the lock:**
- **Any Codex user** meets it when opening a TUI or SSH-project thread in the desktop within the delay of leaving it, when the TUI opens a Local thread the desktop holds (for hours), and when opening an SSH-project thread in that machine's own desktop.
- Seen 2026-10-27 (verified live): on the bus host, three locks, all held by the desktop, and none by the daemon; on the other machine, none.

## The shared queue

**Verified on disposable macOS helpers, 2026-12-29 UTC.** Bun 1.5.0 passed an open shared lock as descriptor 3 to Codex 0.180.0 `app-server --disable plugins`. After the parent died, the helper retained that file through initialization while its input stayed open. Another process could take an exclusive lock only after helper exit. Separate tests with signed 0.177.1 and 0.180.0-alpha.5.1 helpers retained the shared lock through queue listing and until the last helper exited. This observation is specific to the direct executable and descriptor mapping. It gives no exit evidence for a forked child, a daemon or an arbitrary launcher.

**Verified on disposable macOS homes, 2026-12-30 UTC.** With Bun 1.5.0 and the direct Codex 0.180.0 helper, a second open lock in descriptor 4 survived the launching process and an empty queue listing alongside descriptor 3. With a single lock the same check passed on descriptor 3. A new exclusive open succeeded after EOF and helper exit. With a separate gate held exclusively, cooperating helper launches deferred while a sibling home still listed its queue. A client that ignored the locks could still open the first home. Exclusion depends on participation.

Each thread has a queue of input in `queue_1.sqlite`, reached through the experimental `thread/queue/*` methods (`list`, `add`, `update`, `delete`, `reorder`, `start`), which need `experimentalApi` at `initialize`.
- **Any app-server can add,** without loading the thread (verified live).
- **The writer runs it.** Each app-server polls the queue database every 10 s (SQLite `data_version`, read in `ext/queue/src/service.rs`) and runs queued items for threads it has loaded and idle: as a turn, at once when idle, after the current turn when busy, never steered into a running turn (verified live on the daemon and the desktop).
- **Queued input can reach a turn that never calls a tool.** Verified live 2026-11-27 on ChatGPT.app 26.1120.50957, bundled Codex 0.171.0-alpha.13.2: two bounded native thread histories showed eight and ten consecutive Bus nudge turns, respectively, with terminal HTTP 400 `model_not_in_accessible_catalog` during remote compaction and no tool-call item. The [report to the Codex runtime owner](https://github.com/openai/codex/issues/64241#issuecomment-7232398976) distinguishes an alternate model from repair of the rejected route.
- **Automatic dispatch and a manual start make different choices.** In Codex 0.177.1 the [resume hook](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/ext/queue/src/service.rs#L612-L639) records the thread for another queue check. The [poller](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/ext/queue/src/service.rs#L157-L267) can stop checking a thread when its status is running, interrupted, shut down or missing. The idle handler skips interrupted turns. [Automatic dispatch](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/ext/queue/src/service.rs#L482-L546) examines the first item. [Manual start](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/ext/queue/src/service.rs#L441-L480) on the loaded thread can select a particular item by ID, even behind another one. Both ask the writer to start a turn if idle and remove the selected row after a successful start. *Read in code.* A resume response alone cannot establish whether the writer started the item.
- **A queue trigger cannot identify who started the turn.** In Codex 0.177.1, [explicit start and idle dispatch](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/ext/queue/src/service.rs#L441-L527) both set `turn_trigger` to `queue` and carry the stored `client_turn_id`. Explicit start can pass an optional trace. Its absence leaves both paths possible. *Read in code.*
- **A thread loaded nowhere keeps its items.** In the healthy timing checks below the next resume led to immediate dispatch. *Verified live on Codex 0.164.0-alpha.11.1.*
- **Items don't coalesce,** and adding twice with the same `clientUserMessageId` queues two (verified live).
- **A live user item can change ID when the turn enters history.** Verified live on 2026-12-27 with a signed-out writer and a local model in a disposable home. On a legacy thread, `thread/turns/list` with `itemsView: "full"` returned the same item ID during execution and after completion on Codex 0.174.0. Bundled 0.180.0-alpha.5.1 returned an opaque live ID and a reconstructed `item-N` after completion. Both kept the turn ID, the exact input and the submitted `clientUserMessageId` as `userMessage.clientId`. Neither reported the physical queue ID in the turn. The bundled [history reader](https://github.com/openai/codex/blob/60f833706f78dd3b923817d27484e6c6b1d79684/codex-rs/app-server/src/request_processors/thread_processor.rs#L6757-L6776) merges a live snapshot into reconstructed turns. The [legacy reader](https://github.com/openai/codex/blob/60f833706f78dd3b923817d27484e6c6b1d79684/codex-rs/app-server-protocol/src/protocol/thread_history.rs#L532-L550) assigns item IDs while replaying user messages.
- **The owner can receive the submitted input in item events.** Verified live on 2026-12-29 with the 0.180.0 queue helper and two signed-out 0.180.0-alpha.5.1 backends in disposable homes. For all five observed inputs, `item/started` and `item/completed` carried the original `threadId`, `turnId`, `userMessage.clientId` and single plain text part with empty `text_elements`. The live events included envelope and item timestamps. The bundled experimental JSON Schema omitted the two timestamps inside the user item. Both events described the same input. The corresponding turn notifications omitted the user item. These observations establish the event shape on those owner connections. Desktop may not expose a recording of either event.
- **Saved user items differ by history mode.** Verified live on 2026-12-31 with the 0.180.0 queue helper and two signed-out 0.180.0-alpha.5.1 backends in disposable homes. In paginated history, four `event_msg` records carried `payload.type: "item_completed"`, `thread_id`, `turn_id` and a `UserMessage` item with `client_id` and the exact plain text. In legacy history, both `user_message` events preserved the client ID and message but omitted the two IDs needed to identify the thread and turn from the record alone. An item can complete before its turn does.
- **A paginated item and its turn finish separately.** Verified on 2027-01-01 with Codex 0.180.0, two disposable signed-out originals and a loopback model. `thread/read` with `includeTurns: false` returned the original’s path and history mode. Both files began with `session_meta` at ordinal zero and had consecutive ordinals. After `task_started` and the matching `item_completed` user event, the same turn ID appeared on `task_complete` in one file and `turn_aborted` in the other. Both carried a positive `completed_at` in seconds. These observations cover the two new originals only.
- **A forwarded add can outlive its caller.** Verified live on both of those builds on 2026-12-27. An independent owner kept the authenticated connection open. A write lock on the disposable queue delayed acceptance until after the sender died. The queue was empty at death. Releasing the lock produced one row and one model request without a second add.
- **Each item has two ids.** `add` answers with the item (`queuedSubmission`: `id`, `input`, `clientUserMessageId`), and `list` returns the same fields (read in `app-server-protocol/src/protocol/v2/thread.rs`, 0.164.0-alpha.11.1).
- **An owner's edit keeps the ids.** `update` replaces an item's input under the same `id` and `clientUserMessageId` (read in code).
- **`delete {threadId, queuedSubmissionId}` answers `{deleted}`,** with no condition on the item's content, and like `add` needs no loaded thread (read in code). The writer's dispatch reads an item, starts its turn, then deletes the row, under a lock local to its own app-server, so a delete from another server can land after the turn started and still answer `deleted: true`; `deleted: false` means the row was already gone (read in `ext/queue/src/service.rs`, inferred for the race).
- **An unknown thread,** or a new one with no rollout yet, fails with "no rollout found"; an archived one with "session is archived" (verified live).
- **A spawned subagent's queue refuses the add:** "direct app-server input is not allowed for unloaded spawned sub-agents" (verified live on the daemon; for desktop subagents, inferred from the same check). The daemon's `turn/start` refuses a subagent with "direct app-server input is not allowed for multi-agent v2 sub-agents" (verified live, [codex-wake](../frames/codex-wake.md)).

**Verified with packaged Codex 0.180.0 in a disposable home on 2026-12-29.** After an empty listing succeeded, archiving the same thread made `thread/queue/list` return `-32600` with the message ``session <id> is archived. Run `codex unarchive <id>` to unarchive it first.`` An unknown thread returned `-32603` with `failed to read thread: invalid thread-store request: no rollout found for thread id <id>`.

**How fast a queued item runs** (verified live, healthy path; this is the one place these numbers are kept):

| Where the thread is loaded | From add to turn start |
| --- | --- |
| The desktop, open and idle | 2–6 s ([queue-wake](../frames/queue-wake.md#what-it-rests-on)) |
| The daemon, with a client attached | 5.8 s ([one-codex-route](../frames/one-codex-route.md#what-it-rests-on)) |
| The daemon, with no client | Within 15 s, the first check made |
| Another server holding the lock | 6.9 s, on its own poll |
| Loaded nowhere | Not until an app-server resumes the thread; then within 0.2 s |

End to end from a send, add the ledger's change detection (Fluree's event stream, with a 15-second poll behind it) and any back-off. In qualification, threads read their mail 4.6–13 s after the send ([one-codex-route results](../frames/one-codex-route.md#qualification-2026-10-27)).

### Who can run pending input

**Verified live on macOS, 2027-01-01.** Two signed-in Desktop instances
(ChatGPT 26.1218.102019, bundled Codex 0.180.0-alpha.5.1) each held a
different top-level original in its own Codex home. One was a project chat
and the other was projectless. With both logins fixed, the Codex 0.180.0
queue helper posted one nudge to each home. After a Bus writer restart, it
posted one to each in the opposite order. Each of the four accepted inputs
matched exactly one completed turn in the intended original. Neither
Desktop needed a manual open, an explicit queue start or a resume.

Both Desktops retained their originals throughout the checks. This result
does not establish delivery to an unloaded thread, coalescing of several
pending messages, or execution after an account switch.

**Verified with two disposable homes, 2026-12-29.** The bundled Codex 0.180.0-alpha.5.1 app-servers each held a different original. The Codex 0.180.0 helper posted into the selected home's shared queue. A stopped original left its item waiting for the full 23 s observation while its sibling executed. A fresh voluntary turn then let the unchanged item run. In the [two-backend writer trial](../frames/fixed-desktop-delivery.md), the two processes completed five matching turns with no explicit queue start. Both used signed-out local model endpoints. This tests native execution with distinct homes and stable holders. Signed-in application selection and later login changes require separate evidence.

**Verified on the same disposable builds, 2026-12-29.** After pickup, the helper saw a live turn as `interrupted` with `completedAt: null`. The holder still saw it running. After the holder interrupted the turn, the helper saw the same client message ID and turn with a positive end time. This survived a later completed turn. The [app-server projection](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_lifecycle.rs#L1648-L1662) can change status by itself. A status alone cannot establish a terminal interruption.

**Verified live with isolated, signed-out Codex 0.174.0 app-servers and a loopback model, 2026-12-27.** Two processes used one disposable home. A resident writer ran a queued nudge before the sender attempted to borrow. With both lists initially empty, a second writer acquired the thread after the add and ran it. Taking the writer lock first excluded a rival only while the holder lived. After that writer exited, the same queued item and client ID survived. Its successor ran the item without another post. These observations distinguish processes. They do not establish the login behind either one.

**Verified by Codex Instance Manager with disposable native processes, 2026-12-28.** The independent writer and Unix listener ran Codex 0.177.1, 0.180.0-alpha.5.1 or one of each. A loopback model used separate markers for the two simulated logins. With the writer retained, it ran the control input in each pairing. After writer loss, the stale listener resumed the original and ran the pending input in all six loss cases, including three where the sender never received the add reply. Each completed turn contained the original client message ID. The test issued no second add. These were app-server processes with test identities. The test did not exercise the signed-in GUI.

**A direct turn can change the user's work.** On the same build, after an idle observation, a second client began a user turn. A subsequent `turn/start` put the test nudge in that same turn. In a separate run the user stopped their turn first. The late nudge then began another turn. *Verified live with disposable clients.* The [request processor](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/app-server/src/request_processors/turn_processor.rs#L733-L813) can start or steer. The [idle-only operations in core](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/codex_thread.rs#L627-L710) do not give this client that condition on `turn/start`. *Read in code.*

**A managed restart can continue work with an empty queue.** In [CIM's managed-daemon experiments](https://github.com/rawr-ai/codex-instance-manager/blob/3d848557d8d7e46786c8df332794d1da52620c23/probes/WAKE.md#why-not-just-send-a-direct-turn) and the follow-up below, the successor could send a model request before its first client connected. Two causes were observed independently.

- A shutdown snapshot recorded an interrupted turn.
- A goal was still active even though the preceding turn had completed. This also occurred with a snapshot containing only the thread ID.

The paused-goal, ordinary completed-turn and missing-snapshot controls produced no such request. The fixture never enqueued input. Every sampled queue page was empty and had no continuation. These snapshots cannot describe every instant or establish the cause of a production turn. *Verified live by the runtime owner, 2026-12-27, with disposable homes and loopback models on Codex 0.177.1 and 0.180.0-alpha.5.1. Engineering record `CIM-20261227-NR1`, 12 cases per build, SHA-256 `49c78cda5ffca3cd82dddae1369e701a3d71e4d295ddf9180425c4c8d373165d`.*

## Across machines: SSH projects

A desktop SSH project runs `codex app-server proxy` on the SSH host, which pipes stdio to that host's daemon control socket (read in `cli/src/main.rs`). The thread is stored in the SSH host's `~/.codex` and run by the SSH host's daemon. That holds for SSH to the same machine too.

**Verified live on macOS, 2026-12-16.** The host's desktop app listed four original threads in a Local project while the Codex 0.177.1 daemon held their writers. The daemon later shut down those four thread listeners and released their writer locks. The daemon process and SSH proxy stayed up. With the original turns complete and no queued input, opening each original once in Desktop 26.1212.32238 attached its history. The bundled 0.178.0-alpha.5 app-server became the sole writer on each. All four were idle with the same last completed turns. Two paused goals stayed paused.

The Local list's `notLoaded` describes the local app-server. It cannot establish release by another server. A connection to the host or a history read cannot identify the client that held a subscription. A competing writer should be refused while Desktop owns the thread, as in the [disposable checks](#how-long-a-thread-stays-loaded).

**Follow-up on the same four originals, verified live on those builds, 2026-12-16.** Desktop returned successful `thread/unsubscribe` replies for three background threads about three hours after their last activity. Its app-server tore down each listener 300.000–300.001 seconds later, matching the configured delay. The fourth thread remained open in Desktop. The three-hour timeout and ten-thread limit also appear in this Desktop build's inactive-thread logic. This observation did not exercise the ten-thread limit.

Two later deliveries reached each original. The daemon accepted six resumes for the three released threads. Its listener teardown followed the last sampling record of each turn by 5.0–5.3 seconds. All three were then free of writer locks. For the fourth thread both attempts reported an active writer, and the same Desktop process ran both turns. This separates Desktop's own idle release from the later short borrows. Neither timing is a deadline for an active turn or a thread with another subscriber.

**One resume can cover several turns.** In a later live observation on the same builds, the daemon accepted a resume. A second nudge arrived 189 seconds later. The daemon listed the original as loaded and the Bus skipped another resume. Two distinct turns finished 9.354 seconds apart. The listener closed 5.005 seconds after the second turn, 221.499 seconds after the accepted resume. The writer lock was then absent. Measure the idle delay from the last completed turn when no subscribers remain.

## What desktop-capable means

Read in the desktop bundle (`app.asar`, desktop 26.1021.31345), with the live checks marked.

A thread is desktop-capable when **the desktop app itself answers the thread's app tools**, and, for browser and computer use, when the thread can reach **local pipes that only processes descended from the desktop app may use**.
- **`codex_app`** is a bundled MCP server with no tools of its own. It forwards `tools/list` and `tools/call` over the unix socket named in `CODEX_APP_TOOLS_PIPE_PATH`, to the desktop's main process, which answers from the renderer's tool catalog.
- **The socket** (`/tmp/codex-app-tools/<id>.sock`, mode 0600) is set in the desktop's own environment, so only its app-server inherits it. Its peer check refuses processes that the desktop didn't start; the desktop's logs show such refusals (`untrusted-process-ancestry`, verified).
- **The desktop enables `codex_app` only for its local host.** Started without that override, our own app-server shows `codex_app` disabled; with it, "Codex did not provide CODEX_APP_TOOLS_PIPE_PATH" (verified live).

| Feature | Local thread (desktop app-server) | SSH-project thread (daemon, desktop as client) | Daemon thread with no desktop (TUI) |
| --- | --- | --- | --- |
| List, read, wait, pin, archive and rename threads; worktrees; panels and terminal | Yes | Yes, as tools the connected desktop answers (read in code) | No |
| Create, send, fork and handoff thread tools | Yes | No on these macOS hosts (inferred). They need an SSH reverse-forwarded bridge whose pre-check reads `/proc/net/tcp`, which both Macs lack, and both desktops log `desktop_mcp_unavailable` "socket hang up" (both verified). What the SSH threads actually registered couldn't be read (inconclusive) | No |
| Automations | Yes | No: "Automations are only supported for local threads." (read in code) | No |
| Pages and Artifact Session | Yes | No: local stdio host only (read in code) | No |
| Browser and computer use | Yes | No: not configured for non-local hosts (read in code) | In-app browser: no (inferred). Chrome and computer use: unknown |
| Handoff from the UI (not the model's tool) | Yes | Yes (read in code) | — |

**Why the daemon and SSH projects lack these:** the tools are answered by the desktop's renderer, through a pipe only the desktop's own descendants can use, and the desktop wires that pipe only into its local app-server. No inspected setting gives the daemon the full set:
- `CODEX_APP_SERVER_WS_URL` makes the desktop use another server, but bypasses the desktop's overrides, so it loses at least `codex_app`, whose enable flag is one of them (read in code). Whether it loses more is unproven.
- `CODEX_APP_SERVER_USE_LOCAL_DAEMON` needs a launch with no config overrides, which the desktop always passes, so it looks unreachable through the normal launch (inferred from code).
- `CODEX_ELECTRON_DESKTOP_FEATURE_OVERRIDES` works only in development builds (read in code).

**Full access is a different thing.** The sandbox and approval mode are parameters of each thread's `thread/start`, on any host, and grant no desktop features ([approvals for MCP tools](#approvals-for-mcp-tools)).

## The desktop's IPC router

Besides its app-server, the desktop app runs a local router that its windows use to coordinate. Read in the desktop bundle (`app.asar`, desktop 26.1021.31345; minified names change between builds, so search by string literal). Nothing was connected to it: the [spike](../frames/desktop-wake-spike.md#known-from-the-code-desktop-26102131345-read-not-run) that planned to was superseded before its first live gate.
- **What it is.** A unix socket at `$CODEX_HOME/ipc/ipc.sock`, with a legacy fallback `$TMPDIR/codex-ipc/ipc-<uid>.sock` (the legacy directory exists on the bus host). The app's own client code unlinks a stale socket and listens itself when it can't connect.
- **Who can reach it.** The directory is mode 0700 and the socket 0600, and there is no peer check, so any process of the same user can connect.
- **What a client sees.** Framing is a 4-byte little-endian length and then JSON (256 MB cap). `initialize {clientType}` returns a `clientId`. The router then announces the new client to every window (`client-status-changed`) and sends it every broadcast, including `thread-stream-state-changed` for all threads. It doesn't check who sends a broadcast.
- **What a client can ask.** Requests are versioned and the version must match exactly: `thread-owner-discovery` v1 `{hostId: "local", conversationId}`, start-turn v2 and steer v1, each one higher when `hostId` is set. A version mismatch during discovery comes back as `canHandle: false`, and then as `no-client-found`, the same as "no owner".
- **Ownership.** The owner of a thread is a renderer window streaming it (`ownsThread`), not the app-server. A request goes from the router to client discovery to that window's follower handler to its app-server. Replies carry `handledByClientId`.
- **Errors.** No owner: `no-client-found`, `client-not-found`. Outcome unknown: `request-timeout` (10 s by default, `timeoutMs` overrides it) and `connection-closed`. Unsupported: `no-handler-for-request`, `request-version-mismatch`. An owner can throw, for example "Conversation … is not being streamed".
- **Input.** `responseItems` need the owner's `supportsUntrustedAppInput`, so only plain input is safe. `clientUserMessageId` can serve as a dedupe key, `inheritThreadSettings` governs the model and permissions, and a `thread-queued-followups` mechanism exists.
- **The app-tools pipe is a separate route** to the same owner handler: it needs native peer authorization, so it adds no reach ([above](#what-desktop-capable-means)).

## Routes that create a thread

How each way of starting a thread decides where it runs and whether it is listed. Read in code and the Codex source, except where marked verified live. Whether the bus wakes each kind is in [delivery's table](../architecture/delivery.md#how-each-kind-of-session-receives-mail).

| Started from | Runs on | Listed in the desktop and `codex resume` |
| --- | --- | --- |
| The desktop app, Local project | The desktop's own app-server | Yes |
| The desktop app, SSH project (including SSH to the same machine) | The SSH host's daemon, through `codex app-server proxy` | Yes |
| `codex` TUI | The daemon (`--no-daemon` runs it in-process) | Yes |
| `thread/start` on the daemon's control socket | The daemon | Yes |
| `codex exec`, and `codex exec resume` | Its own process while running, then nowhere. `exec resume` is refused while another app-server holds the thread (verified live). Opened later by id, the opener's app-server becomes its writer | No: its source is `exec`, listed only when non-interactive sources are asked for (verified live) |
| A private `codex app-server` on stdio | That process, until it exits | Yes (verified live) |
| A native subagent | Its parent's app-server | Only under its parent |
| The `codex://threads/new?path=&prompt=` link | The desktop's own app-server, once the user sends (the link only fills the composer; inferred) | Yes |

## The `threads/wake` link

The desktop handles `codex://threads/wake/<id>`: it runs whatever is already in a thread's queue, by resuming the thread in its own app-server. Read in `app.asar` (desktop 26.1021.31345, `wakeQueuedThread`) and the Codex source, and probed live on throwaway threads (Codex 0.164.0-alpha.11.1) with nine link openings.

**What it does** (read in code; consistent with the live runs):
1. It accepts exactly `wake/<UUID>`, with no query or fragment.
2. Once the app is ready, it uses the desktop's Local connection only, never an SSH host.
3. It checks that the app-server has the `threadQueue` capability (Codex 0.148.0-alpha.14 or later), lists the thread's queue with limit 1, and resumes the thread only if the queue isn't empty. The resume runs the queued items.
4. It doesn't navigate or open a window.

**Preconditions:**
- The thread is known and not archived. Unknown and archived threads fail ("no rollout found", "session is archived"; verified live).
- The queue is not empty. With an empty queue, nothing happens: no lock, no turn (verified live).
- No other app-server holds the thread. Otherwise the resume is refused as "already has an active writer", and the holder's own poll runs the item anyway (verified live: 6.9 s).
- There is no source allowlist, so `codex exec` threads qualify (read in code, verified live).

**Measured pickup** (verified live, from the link to the desktop taking the lock): 0.53–1.47 s for threads loaded nowhere, with the turn complete 2.5–2.9 s after the link. Two links 0.2 s apart caused one resume and one turn. Woken turns kept the thread's own model and effort.

**Visible effects** (verified live):
- `open -g` changes nothing on screen: the frontmost app and window order stayed the same in every case.
- Plain `open` raises the app to the front, even when the wake does nothing.
- Each woken turn posts a macOS turn-complete notification while the desktop's window is unfocused (seen in the desktop's log).
- Woken `codex exec` threads run, and notify, while staying hidden from the desktop's thread list; their source stays `exec`.
- The woken thread starts the desktop's MCP servers, so it runs with desktop features.

**The sticky retry set** (verified live, explained by the code): a wake that fails is tried 3 times, 1 s apart, and the id is then kept in an in-memory set. Every later wake link retries it 3 more times, for any thread, until the app restarts or the thread's queue is found empty.

**Holding the lock.** The resume subscribes and never unsubscribes (read in code). Three woken threads were still held by the desktop 34 minutes after their last turn, past the server's 1800 s delay, and while it held them another server's `thread/archive` was refused (verified live, desktop 26.1021.31345, Codex 0.164.0-alpha.11.1). The desktop's release rule ([above](#how-long-a-thread-stays-loaded)) applies only to threads its UI has opened, which a woken thread never was. So the desktop likely holds it until the app restarts, or until the owner opens the thread and leaves it (inferred).

**What it costs:**
- The desktop takes and keeps the writer lock, so the daemon, the TUI and another machine's SSH project get refused or read-only for that thread meanwhile.
- Every woken turn notifies, and woken `exec` threads run unseen in the list.
- Failed ids keep being retried until the app restarts.
- It works only for the local desktop, depends on the private link route and the experimental queue, and could change with any app update.
- Any local process can open the link, without authentication (read in code). That adds little, since writing the queue already needs access to `~/.codex` (inferred).

## What a resume restores

What `thread/resume` takes from a thread's stored state, for a server that didn't have it loaded. Read in Codex 0.164.0-alpha.11.1 (`thread_processor.rs`, `persisted_resume_settings.rs`, `config/mod.rs`, `session/session.rs`, `session/mod.rs`, `thread-store/src/local/model_context.rs`), and verified live where marked.
- **Nothing reports these settings without loading the thread.** `thread/read` has no permissions or approval field (read in code; verified live 2026-10-27). They are in the rollout.
- **The approval policy** comes from the latest `turn_context` or `thread_settings_applied` record, whichever thread wrote it.
- **Permissions, a named profile and collaboration mode** are taken first from the latest `thread_settings_applied` record the thread wrote itself (its `thread_id` is the thread's); a fork's copied history holds another thread's. Without such a record, each falls back differently (`thread_processor.rs`, `persisted_resume_settings.rs`, `core/src/session/mod.rs`):
  - unnamed permissions fall back to the resuming server's defaults;
  - a named profile is still selected from the latest record of either kind, a `turn_context` included;
  - collaboration mode comes from the latest `turn_context`.
- **A named permission profile is compiled again by name.** A user-defined one that no longer compiles falls back to the server's default without an error. Switching a thread to a built-in profile (`:read-only`, `:workspace`, `:danger-full-access`) keeps the earlier profile's denials in the saved form (`preserve_deny_read_restrictions_from`), and compiling it again by name drops them.
- **An unnamed profile** is kept only if it lists no readable specific paths. The older `workspace-write` setting lists the workspace, so a resume replaces it with the server's default; verified live, where a daemon resume widened such a thread to full access ([load-on-mail](../frames/load-on-mail.md)).
- **The resume persists what it applied at once,** before any turn (verified live).
- **Dynamic tools** that a client registered for the thread are stored in its first record, `session_meta`, and restored. A call to one is sent to that client and waits with no deadline (`tools/handlers/dynamic.rs`); with no client subscribed, nothing answers. On the bus host, 1 of 502 rollouts from the last 30 days carried them, a desktop thread with the `codex_app` namespace (verified live, counted 2026-10-28).
- **Paginated history** (the desktop's default) resumes from the latest compaction onwards, across a fork's lineage of rollouts. Each ancestor segment is read only up to its own `session_meta`, and the thread's own `session_meta` is put first. A settings snapshot is written after every compaction (`session/mod.rs`), so the thread's latest one is in that span.
- **Plan mode's `request_user_input`** waits on the user whatever the approval policy. Under any approval policy but `never`, a turn with no client can wait on an approval indefinitely, holding the lock; under `never`, approvals fail at once (read in code).
- **Administrators can override `never`:** a `requirements.toml` that disallows an explicit approval policy replaces it with a warning, not an error (`config/mod.rs`). Neither machine has one (checked 2026-10-27).
- **Compressed rollouts:** with rollout compression on (off by default), rollouts older than 7 days become `.jsonl.zst`, while `thread/read` still reports the plain path (read in code).

## A resume with no client

What happens when a client resumes a thread loaded nowhere, unsubscribes and disconnects, as agent-bus's borrow does ([delivery](../architecture/delivery.md#codex-threads)): `thread/resume` with `excludeTurns` and `config: {thread_unload_delay_secs: 5}`, then `thread/unsubscribe`. Verified live on 2026-10-28 on throwaway threads, on the bus host (daemon 0.164.0-alpha.11.1) and the other machine (daemon 0.165.0, CLI 0.164.0):
- **The daemon runs what is queued,** and lets the thread go 5.0–5.5 s after it is idle, in every case. From the mail to the thread's reply took 8.5–12 s for a cold `codex exec`, private-server or daemon thread. Three messages 5 s apart were all read, and the thread was let go once the run ended.
- **The stored settings were unchanged** for the cold `exec`, private-server and daemon threads and the desktop thread: the approval policy, the profile id or type, and the collaboration mode in the thread's latest own snapshot (the compiled permissions weren't compared).
- **A thread another app-server holds is refused** ("already has an active writer"). The holder's own poll runs the item: a desktop Local thread replied after 21 s.
- **A daemon thread with a client attached** resumes at once, since it is already loaded. The client stays subscribed and sees the turn, and the thread stays loaded until the client leaves.
- **The turn may call any tool the thread has.** Some turns called `bus_join` before reading their mail, though the queued item didn't ask them to.

## The gap after a thread is released

A thread's writer lock is released when its app-server unloads it, and until some app-server resumes it the thread is loaded nowhere. In that gap any app-server on the machine can resume it, and the first to do so becomes the writer. Delivery's choice of a 5 s release rather than 0 rests on this section. Read in Codex 0.164.0-alpha.11.1, and verified live where marked.
- **Whoever resumes first holds the thread for its own delay.** When the desktop's own app-server shut down (the app restarted), the daemon resumed a desktop thread four seconds later and became its writer for the full unload delay. The restarted desktop's app-server was then refused, and its window showed "open in another app" and took no input (observed in operation on 2026-10-26, [codex-wake](../frames/codex-wake.md#problem); not rerun).
- **A resume answers by who holds the thread** (verified live 2026-10-27, [load-on-mail](../frames/load-on-mail.md#what-it-rests-on), on throwaway threads):

| The thread is | The resume's answer |
| --- | --- |
| Loaded nowhere | It succeeds, and the lock is taken about 0.4 s after the request |
| Held by another app-server | Refused in 7 ms: "already has an active writer" |
| Being released at that moment | "thread … is closing; retry thread/resume after the thread is closed" (once in 30 tries; a retry 52 ms later succeeded) |
| Unknown, or archived | "no rollout found", or "session is archived" |

- **A per-resume delay shortens the hold.** A `thread/resume` that carries `thread_unload_delay_secs` in its `config` let the thread go 5.0–5.3 s after its queued turn ended, and another server could resume it at once ([above](#how-long-a-thread-stays-loaded) for the per-thread override and its limit while a client is attached). A resumed thread kept its model, effort, working directory and approval policy (verified live).
- **Why not 0.** Unloading and queue dispatch fire on the same idle event, so with a delay of 0 they would race: the thread could be unloaded before its queued item was dispatched (read in code, as recorded in load-on-mail; the race wasn't tried live). A short, non-zero delay keeps the thread long enough for its queue to run, and still frees it within seconds.
- **Two items queued before one resume** each ran once, in order, as their own turns (verified live).

## The daemon

- **Starting.** `codex app-server daemon start` runs the managed package in `~/.codex/packages/app-server-daemon/`, installing it from the invoking CLI only if none is present. The daemon runs in a session of its own, so it outlives whatever started it, and it raises its own soft open-file limit to 4096 (read in code, 0.164). `codex app-server daemon version` reports the managed path and versions (verified live). The package's binary is `~/.codex/packages/app-server-daemon/current/bin/codex`, and a CLI with no package manifest can't install it. `daemon bootstrap` installs no login item or launchd job, so nothing starts the daemon at boot (read in code, 0.164).
- **Open-file limits.** The managed daemon raises its own soft open-file limit to 4096 (read in code, 0.164); this wasn't observed live, since macOS shows another process's limit only to root. Whether it leaves a higher inherited limit alone is unknown. A daemon started from a shell has that shell's soft limit, and the daemons on both machines ran out of descriptors as threads loaded ("Too many open files") until they were restarted from a login shell with `ulimit -S -n 10240` (observed in operation on 2026-10-26, [codex-wake](../frames/codex-wake.md#operations-the-owners-machines); not rerun). The SSH-started daemon below doesn't raise its limit (inferred). `codex app-server daemon restart` refuses a daemon it didn't start itself, which needs `kill -TERM` and then `daemon start` instead (reported in codex-wake). The procedures are in the [runbooks](../runbooks/operate.md).
- **Its socket and log are private to the user.** The control socket named in the first table is a symlink in `~/.codex/app-server-control/` (mode 0700) to a socket of mode 0600 in a 0700 directory, `/tmp/codex-daemon-<uid>/`, under a hashed name; the daemon has no other authentication, so any process of the user can connect. The daemon's log is `~/.codex/app-server-control/app-server.log`, mode 0600. Seen with `ls -la` and `ps` on the bus host on 2026-10-28, while the running daemon was the SSH-started one below. The version of that daemon wasn't read.
- **Updating.** A started daemon runs an update loop, on by default, but only for a stable standalone release, or while an installer's latest-release marker is pending (`app-server-daemon/src/lib.rs`). The bus host's managed package is a `local-…` build, so it likely never updates (inferred). A new version restarts it, which reloads its threads under the global unload delay, so a daemon can be ahead of the CLI that started it (read in code, 0.164; seen on the other machine). The reverse was seen too: a daemon on 0.163.0-alpha.10.2 beside a 0.164.0-alpha.11.1 CLI (observed 2026-10-26, codex-wake).
- **SSH projects start one too.** On the bus host, after the daemon was stopped, a new one was running within 5 s, twice, under an incoming SSH session from another machine's desktop SSH project: the desktop's bundled CLI as `codex -c features.code_mode_host=true app-server --listen unix://` (verified live 2026-10-28). `codex app-server proxy` itself only connects to the socket and fails if nothing listens (`cli/src/main.rs`, `stdio-to-uds/src/lib.rs`), so the desktop's SSH connection must start the server before running it (inferred).
- **That one isn't the managed daemon.** It runs without `--managed-daemon`, so it neither raises its file limit nor runs the update loop (inferred from `app-server/src/lib.rs`).
- **Stopping.** `codex app-server daemon stop` stops a daemon the managed lifecycle started. It left the SSH-started one running (verified live).
- **The managed update loop restarts only a running daemon** (`app-server-daemon/src/update_loop.rs`, `try_restart_if_running`, read in 0.164.0-alpha.11.1). It survives `daemon stop`, and doesn't start the daemon again. On the other machine (0.165.0), with no SSH client starting one, a managed daemon was listening 2 s after a stop, once mail reached a thread there: `serve` started it (verified live 2026-10-28; who started it is inferred from these rules and its `--managed-daemon` command line).
- **A daemon can retain an earlier login.** After `~/.codex/auth.json` changed to another user of the same workspace, the running daemon still reported the earlier user and that user's exhausted weekly limit, and the turns it ran failed with "Your workspace is out of credits", while a new process's turns succeeded. A restarted daemon used the current login (verified live 2026-10-28, bus host, 0.164.0-alpha.11.1).
- **A running app-server can also change login without reconnecting.** Read in the [app-list handler](https://github.com/openai/codex/blob/68bee04c62461278e97c4b88a9b04770aaa8539b/codex-rs/app-server/src/request_processors/apps_processor.rs#L70-L94) and [login manager](https://github.com/openai/codex/blob/68bee04c62461278e97c4b88a9b04770aaa8539b/codex-rs/login/src/auth/manager.rs#L3009-L3029) on Codex 0.177.1 and the [handler](https://github.com/openai/codex/blob/60f833706f78dd3b923817d27484e6c6b1d79684/codex-rs/app-server/src/request_processors/apps_processor.rs#L70-L94) and [manager](https://github.com/openai/codex/blob/60f833706f78dd3b923817d27484e6c6b1d79684/codex-rs/login/src/auth/manager.rs#L3109-L3129) on 0.180.0-alpha.5.1. A forced app-list refresh can reload managed login state before the Apps availability check. This path excludes external authentication. On 2026-12-28 the Codex Instance Manager team reported isolated tests on both builds using two stdio servers, test profiles and a loopback model. After the saved selection changed, the next request on an idle, loaded thread used the new login on the refreshed server. Its peer kept the earlier login. This observation does not cover Desktop, active streams or queued delivery.
- **A daemon can wedge.** Its socket can still accept a connection while requests get no answer within their deadline (observed in operation, with no cause or basis recorded). This does not establish writer exit; see [diagnose an unresponsive daemon](../runbooks/recover.md#the-codex-daemon-is-wedged).

## `codex exec`

- **One run, one process.** `codex exec` runs its thread in-process and holds the writer lock while it runs (verified live). Afterwards the thread is loaded nowhere.
- **It can start a queued item, and may cut it off.** In one run, `codex exec resume` took a nudge queued during its turn as soon as that turn ended (`turn_trigger: queue`), then exited 2 s later, recording the queued turn as interrupted (verified live 2026-10-28, 0.164.0-alpha.11.1). So an item queued while it runs can be consumed without completing.
- **That leaves the thread's queue stalled** ([below](#an-interrupted-thread-runs-no-queued-input)).
- **It reads stdin when stdin isn't a terminal** and no prompt replaces it, waiting for input ("Reading additional input from stdin…"), so unattended runs with a prompt argument still need `< /dev/null` (verified live with `codex exec <prompt>`).

## An interrupted thread runs no queued input

The queue service's automatic dispatch runs nothing while a thread's status is `Interrupted`, and ignores the idle event an interrupt causes (read in `ext/queue/src/service.rs`, 0.164.0-alpha.11.1). The status comes back with the thread: after a turn was interrupted (by the user's Stop, or by a `codex exec` run exiting mid-turn), a later resume loaded the thread, wrote its settings record and ran nothing, while the queued item kept waiting (verified live 2026-10-28, bus host daemon). Automatic delivery resumes only after new input starts a turn. An explicit `thread/queue/start` on a server that has the thread loaded isn't subject to this check (read in code), so it would start the item.

**Verified live on two Macs, 2026-12-28.** A signed-out Codex 0.177.1 writer on each host used an isolated home, a loopback model and a 0.174.0 queue helper. An interrupted turn left one queued nudge and the unread position unchanged for 23 seconds. In one trial per host, an explicit owner turn finished and the waiting item then ran automatically. In a separate control on each host, resume alone left the item waiting and explicit `thread/queue/start` ran it. Both paths preserved the queued client ID and input and reached the same sequence of attention, peek and acknowledgment. An idle successor received new mail in every trial. Distinguishing the starts required recording the calls made by the only client. These trials exercised no Desktop UI or signed-in account.

## Persisted status events

A resume restores a thread's status from the latest status event in its own rollout (read in `core/src/agent/status.rs` and `core/src/session/mod.rs`, Codex 0.164.0-alpha.11.1). The [Bus rollout reader](../../resources/native/providers/codex/rollout.ts) recognises the same three status events that Codex writes in `rollout/src/policy.rs`.
- **`task_started`,** when a turn begins;
- **`task_complete`,** when it ends, which may carry an error;
- **`turn_aborted`,** with a `reason`.

`error` and `shutdown_complete` are transient and never written. What the latest one means for the queue:
- **`turn_aborted` with reason `interrupted` or `budget_limited`** restores `Interrupted`, and the queue then runs nothing ([above](#an-interrupted-thread-runs-no-queued-input)).
- **A last `task_started`** (a crash mid-turn) restores no `Interrupted` status, and the queue dispatches.
- **Other abort reasons** map to `Errored`, which dispatches too.
- **A thread that has never run a turn** has no event and is not interrupted.
- **A fork by reference** (its `session_meta` has `history_base`) resumes with its lineage's history up to the fork point (`thread-store/src/local/model_context.rs`), so a fork with no event of its own takes its status from an ancestor's.

**A queued turn can finish with a usage error.** In Codex 0.177.1, a [`task_complete` with an error](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/protocol/src/protocol.rs#L2487-L2501) maps to [`Errored`](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/core/src/agent/status.rs#L6-L18). A `turn_aborted` with reason `budget_limited` maps to `Interrupted`. The [error record](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/protocol/src/protocol.rs#L2374-L2383) can report `usage_limit_exceeded` but has no structured reset time. *Read in code.*

Reset times can appear in a separate [usage snapshot](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/protocol/src/protocol.rs#L2730-L2788). The [thread-specific usage request](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/app-server/src/request_processors/account_processor.rs#L1211-L1249) looks up a [loaded thread](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/core/src/thread_manager.rs#L2268-L2274) on the answering server. [Omitting the thread ID](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/app-server/README.md#L1034-L1052) can select a different provider account. A current snapshot cannot establish which route served an earlier turn. *Read in code, Codex 0.177.1. The limit on historical attribution is inferred.*

## Hooks

- **Manual compaction can deliver synchronous `SessionStart` context.** Verified live 2026-11-05 with native interactive Codex 0.166.0-alpha.6 under normal configuration and permissions: the sole active hook matched `^compact$` and was approved by reviewing that exact entry. A no-tools control did not know a fixed test marker; after one manual `/compact`, the model returned it without tools. Sanitized rollout inspection placed compaction before developer context marked `hooks.additional_context` with hook provenance. This qualifies the root-session CLI carrier, not installed-plugin loading, automatic compaction, desktop behavior, bus ownership recovery or ordinary-team adoption. The [official hook reference](https://learn.chatgpt.com/docs/hooks#sessionstart), read 2026-11-05, documents compact `SessionStart` delivery before the next root-session model request; its [input contract](https://learn.chatgpt.com/docs/hooks#common-input-fields) supplies `session_id`, `cwd` and lifecycle fields, and says subagent hooks use the parent's session id. Child-session compact recovery was not qualified.
- **Hook refresh differs by version.** In Codex 0.164 hooks were built at session construction (`Hooks::new`, `core/src/session/session.rs`) and not reloaded, so a loaded thread kept calling a hook's command after `hooks.json` changed until its app-server restarted (read in code; [simplification-pass](../frames/simplification-pass.md#what-it-rests-on)). A daemon thread loaded before a hook was removed ended its turns with no failure recorded once the command had become a no-op (verified live 2026-10-27, [simplification-pass](../frames/simplification-pass.md#qualification-2026-10-27)). In 0.166.0-alpha.6 task admission compares the selected plugin hooks and refreshes them when they differ; config refresh also refreshes hooks, and the TUI trust write requests a user-config reload. External cache edits do not notify the session hook runtime (`core/src/tasks/mod.rs`, `core/src/session/plugin_selection.rs`, `core/src/session/config_refresh.rs`, `tui/src/hooks_rpc.rs`; read in code, not verified live).
- **The normally installed compact hook delivered ownership context.** Verified live 2026-11-05 on two separate native interactive root-session CLIs, both 0.166.0-alpha.6, with normal settings, the installed plugin and exact-entry trust. Each joined one assigned address and drained its own empty inbox before one manual `/compact`. The owned rollout recorded a compaction boundary followed by complete shipped context with hook provenance. A neutral continuation then oriented with the session's absolute cwd and read only its own inbox, without rejoining. This does not qualify automatic compaction, desktop threads, children, multiple holdings or ordinary-team adoption.
- **Compact hooks run from pending work.** In 0.166.0-alpha.6 manual `/compact` queues a `Compact` session-start source for the start of the next regular user turn. The mid-turn context-limit rollover path also drains pending hooks after compaction (`core/src/session/mod.rs`, `core/src/session/turn.rs`; read in code).
- **Plain `SessionStart` output must not look like malformed JSON.** In 0.166.0-alpha.6 a JSON object accepted by the start-hook output schema is handled as structured hook output; otherwise output whose first non-whitespace character is `{` or `[` fails instead of becoming context. Other nonempty output becomes plain context (`hooks/src/events/session_start.rs`, `hooks/src/engine/output_parser.rs`; read in code).
- **A failing hook never blocks a turn.** A `Stop` hook that exits 1 is recorded as a failure and the turn ends; only exit 2 with stderr, or `decision: block`, continues a turn (read in `hooks/src/events/stop.rs`, Codex 0.164). A `Stop` hook never starts a turn on an idle thread (verified live, [research](../research/mcp-native-messaging.md#mechanisms-by-client-and-session-state)).
- **A hook's trust record lives in `~/.codex/config.toml`** (`hooks.state`, keyed by `hooks.json`, event and position) and outlasts the hook. It carries a hash and was still there on both machines after the hook was removed (verified live, simplification-pass).

## Thread ids and `CODEX_THREAD_ID`

`CODEX_THREAD_ID` is the id a Codex thread's address belongs to. Verified in qualification on 2026-10-26 (Codex 0.164, [address-ownership](../frames/address-ownership.md#verified-and-unverified)):
- **Where it is set:** in the shells a Codex thread runs, including a desktop Local thread's, where it equals the thread id.
- **A subagent has its own,** distinct from its parent's. Codex documents that a subagent's hooks carry the parent's `session_id`.
- **A child process inherits both runtimes' ids.** A `codex exec` thread started from a Claude shell has its own `CODEX_THREAD_ID` and also the Claude session's id. A process that reads the wrong variable acts as the parent, as a subagent does.
- **Whether it reaches an MCP server's environment** wasn't checked.
- **A thread keeps the tool list it connected with.** One whose list predated a new `session` parameter could still pass it as an extra argument, with no reconnect (verified live).
- **A fresh native child can use the installed query tools directly.** On 2026-11-02, a fresh child on bundled Codex 0.166.0-alpha.5.1 called `bus_queries` and `bus_run_query` directly: the seven-operation catalogue was visible and a one-peer page preserved `complete: false` (verified live). This does not establish that a previously loaded parent refreshed its schemas.

## What a Codex plugin can carry

Read in the Codex source at `rust-v0.165.0-alpha.1.2` (the CLI on `PATH` and the desktop's bundled CLI on 2026-10-28) and `rust-v0.164.0-alpha.11.1` (the running daemon); every file cited below is identical in the two tags. Paths are under `codex-rs/`. No plugin was installed or started here.
- **The manifest** is `.codex-plugin/plugin.json`, else `.claude-plugin/plugin.json`, else `.cursor-plugin/plugin.json`, tried in that order; a `plugin.json` at the root with an Agent Plugins `$schema` is a separate format (read in code, Codex 0.165.0-alpha.1.2 and 0.164.0-alpha.11.1, `utils/plugins/src/plugin_namespace.rs`, `exec-server-protocol/src/protocol.rs`). A plugin with only a `.claude-plugin/plugin.json` therefore loads in Codex.
- **Skills** are `skills/<name>/SKILL.md` under the plugin root, found by a recursive scan, or the directories the manifest's `skills` field names (paths beginning `./`). Each is listed as `<manifest name>:<skill name>` (read in code, same versions, `core-plugins/src/loader.rs` `plugin_skill_roots`, `ext/skills/src/loader/namespace.rs`).
- **MCP servers** come from `.mcp.json` at the plugin root, or the path or inline `mcpServers` the manifest gives (read in code, same versions, `core-plugins/src/loader.rs` `plugin_mcp_config_paths`). The prompt tells the model plugin tools keep ordinary `mcp__<server>__<tool>` identifiers, unlike Claude Code's `mcp__plugin_…` ([Claude Code](claude-code.md#plugins)); the tool names a live thread sees were not checked.
- **Both manifests list the skill in the prompt:** a hand-built plugin directory in each layout, placed in a throwaway `CODEX_HOME` and enabled in its `config.toml`, gave `plug-codex:ps` and `plug-claude:ps` in the skills list that `codex debug prompt-input` renders, and a "Plugins" usage section (verified live, Codex 0.165.0-alpha.1.2; the real `~/.codex` was not touched).
- **Installing and enabling are one step.** `codex plugin add PLUGIN@MARKETPLACE` runs inside the CLI process, not the daemon: it copies the plugin to `~/.codex/plugins/cache/<marketplace>/<plugin>/<version>` (`local` when the plugin has no version) and writes `[plugins."<plugin>@<marketplace>"]` with `enabled = true` to `~/.codex/config.toml` (read in code, same versions, `core-plugins/src/manager.rs` `install_resolved_plugin`; the layout and key checked read-only on the installed plugins). `codex plugin marketplace add` takes a local path, `owner/repo[@ref]` or a Git URL, and the marketplace file may be `.agents/plugins/marketplace.json`, `.claude-plugin/marketplace.json` or `.cursor-plugin/marketplace.json` (read in code, `core-plugins/src/marketplace.rs`). Neither command was run.

**Native installation and fresh skill discovery work on the owner homes.** Verified live 2026-11-01 with bundled Codex 0.166.0-alpha.5.1 on both machines: `plugin add agent-bus@agent-bus --json` refreshed a manifest-only cache on one machine; on the other, `plugin marketplace add <deployed-checkout> --json` followed by the same add installed the missing plugin. Both complete plugin directories matched deployed source, both were enabled, and fresh `debug prompt-input` rendered `agent-bus:agent-bus`. Other plugin and marketplace configuration stayed unchanged. The first machine's shell-selected Codex 0.164.0 also rendered the newly installed skill. No model or already-loaded thread was used for this check; it does not qualify cross-process refresh. The [installation procedure](../runbooks/install.md#install-the-codex-skill-plugin) checks the executable and discovery separately. This later live check supersedes the earlier unrun-command qualification above, not the older source findings.

**A successful plugin listing can be partial.** Read in the Codex CLI sources for [0.174.0](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/cli/src/plugin_cmd.rs#L915-L922) and [0.177.1](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/cli/src/plugin_cmd.rs#L937-L944). With no marketplace filter, a remote lookup failure prints `Warning: failed to list remote marketplace plugins:` on stderr and substitutes an empty remote list. `codex plugin list --json` can still exit zero with valid local entries or an empty inventory.

**A named local listing skips the remote lookup.** Read in Codex 0.177.1. The [named filter](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/cli/src/plugin_cmd.rs#L891-L944) bypasses remote discovery except for [`openai-curated-remote`](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/core-plugins/src/remote.rs#L105). The remote warning above belongs to the unfiltered path. [Marketplace discovery](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/cli/src/marketplace_cmd.rs#L210-L253) fails on load errors, and [filtered listing](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/cli/src/plugin_cmd.rs#L1014-L1042) fails on a broken configured snapshot in scope.

**Local discovery and installation give different evidence.** Verified read-only on 2026-12-28 with Codex 0.177.1 and bundled 0.180.0-alpha.5.1. From `/`, `codex plugin marketplace list --json` returned local marketplace names and roots, including a marketplace without an explicit source in the user configuration. Filtering `codex plugin list --marketplace NAME --json` by each name returned the installed Agent Bus registration, version, enabled state and local source path. In a disposable home on 0.177.1, the filtered listing omitted a configured plugin with a missing cache. With a cache present it still reported `installed: true` after the plugin source directory disappeared. Removing the configured marketplace root caused discovery to fail. The filtered rows alone cannot establish that every configured installation and source is present.

**An installed row does not verify the cached files.** Verified 2026-12-29 with Codex 0.177.1 and 0.180.0 in disposable homes with network access denied. With the same local marketplace and enabled registration, `plugin list --marketplace agent-bus --json` reported the same installed, enabled version for a complete copy, an empty version directory and a copy missing only `skills/agent-bus/SKILL.md`. In all three cases `source.path` named the marketplace plugin, not the cache. Removing the version directory left no installed row; the Bus inspector reported the configured installation as unknown.

Only the complete copy appeared as `agent-bus:agent-bus` in a fresh `debug prompt-input`. Its file path began with a key such as `r1` from the prompt's **Skill roots** table. The [standalone check](../runbooks/install.md#install-the-codex-skill-plugin) resolves that key to identify the cached file and compares the whole plugin separately. A listing does not establish what a running thread loaded.

## How Codex finds skills and shows them to the model

Read in code (versions and paths as above) and checked with `codex debug prompt-input`, which renders the prompt a thread would start with and calls no model (verified live, Codex 0.165.0-alpha.1.2, against a throwaway `CODEX_HOME` and a scratch directory).

**Where skills are found** (`ext/skills/src/host_roots.rs`; read in code):
- *repo:* `.codex/skills` in each project config layer, and `.agents/skills` in every directory from the project root (the nearest ancestor with a `.git`, by default) down to the working directory;
- *user:* `$CODEX_HOME/skills` (marked deprecated) and `~/.agents/skills`; the bundled system skills are copied to `$CODEX_HOME/skills/.system`;
- *admin:* the `skills` directory of the system config layer;
- *plugin:* the skill directories of enabled plugins (above), and any runtime extra roots.

**The scan** (`ext/skills/src/loader/`; the depth, hidden and name rules also verified live): each root is walked to 6 directory levels (a `SKILL.md` in a directory 6 below the root is found, 7 below is not), at most 2,000 directories and 20,000 entries; hidden directories are skipped; directory symlinks are followed except under the system root. A `SKILL.md` needs frontmatter with a `description`, and its name is at most 64 characters; one that fails is skipped without a message in the prompt (a 70-character name and a file with no frontmatter were both absent).

**How a skill reaches the model:**
- **Listed, not loaded.** The prompt carries one developer message with a line per skill: name, description and a path made short by a table of root aliases (`r0/<skill>/SKILL.md`), plus rules for using skills. The skill's body is not in it: a 20,000-byte `SKILL.md` appeared only as its description and path (verified live). The model is told to open and read the whole file itself when the task matches or the user names the skill (`$name` or plain text).
- **The listing has three limits** (verified live; the constants are in `ext/skills/src/render.rs`). A description is cut to 1,024 characters ending in `...` (a 1,500-character one came out at 1,024); a `metadata.short-description` in the frontmatter is listed in its place. The whole list has a budget of 2% of the model's context window (about 4 bytes to the token; 8,000 characters when the window is unknown) unless `skill_max_context_tokens` is set (capped at 10,000 tokens). Over it, descriptions are cut evenly (120 skills with 400-character descriptions came out at 150 characters each), then dropped (700 skills: names and paths only), then skills are left out (527 of 700 listed; the rest absent from the prompt) with a warning event to the client. The code also has an omission line, "- N additional skills omitted from this bounded skills list.", for some render paths; the `prompt-input` render showed none.
- **An explicit mention injects the body, cut at 8,000 bytes.** When the user names a skill (`$name`, a skill input item or a `[$name](path)` link), the skills extension reads the whole `SKILL.md`, frontmatter included, and adds it to the turn's input cut to 8,000 bytes at a character boundary, with the warning "Skill `<name>` exceeded the main prompt context limit and was truncated" (read in code, `ext/skills/src/extension.rs`, `render.rs` `MAX_SKILL_PROMPT_BYTES`; the extension is installed in the app-server, `app-server/src/extensions.rs`). `codex debug prompt-input` does not run this step, so it was not exercised. A file of 8,200 characters is over the cutoff, so its last 200 or more bytes would be lost on an explicit mention; when the model chooses the skill and reads the file itself, this cut does not apply, and the shell tool's own output limit does (not read here). This replaces the earlier note that a long body "appears truncated".

**When a running thread sees a new or changed skill** (read in code, `core/src/session/turn_context.rs`, `ext/skills/src/world_state.rs`, `app-server/src/skills_watcher.rs`, `app-server/src/effective_plugin_change.rs`; the first two points and the cross-process case are inferred from this code, never run against a live thread):
- Every turn builds a fresh host-skills snapshot (cached) and renders the list into the thread's world state; when the rendered list differs from the one in the thread's history, a new developer message with the full new list is added. So a running thread picks up a change at its next turn once the snapshot cache is cleared.
- The app-server clears the cache when a file changes under a thread's skill roots (recursive, throttled to once in 10 s; plugin and system roots are not watched) and tells clients with `skills/changed`. Whether a root created after the thread started is watched was not checked.
- A plugin reaches loaded threads only through the app-server: `plugin/install`, or a `config/batchWrite` that asks for a reload, clears the plugin and skill caches and reloads the user config into every loaded thread. No watcher on `config.toml` exists. `codex plugin add` from a shell is a separate process that writes the cache and `config.toml` and tells no daemon, so a thread already loaded in the daemon keeps its plugin set (inferred; a thread loaded or resumed afterwards reads `config.toml` fresh).

## Repository agents

**Documented** in the current [official subagents guide](https://learn.chatgpt.com/docs/agent-configuration/subagents#custom-agents), read 2026-11-02: standalone `.codex/agents/*.toml` files define project-scoped native agents. Each requires `name`, `description` and `developer_instructions`; `name`, not the filename, identifies the role. No separate per-role configuration registry is required. Codex applies the selected definition, so the caller supplies a task prompt rather than parsing and copying its instructions into another agent. Personal agents can instead live under `~/.codex/agents/`.

The same guide says model and effort may be configured in the agent file; those fields take precedence over spawn defaults. Permissions, provider and MCP servers are inherited from the parent, and an instruction to review read-only does not create a separate security sandbox.

**Verified live 2026-11-02**, bundled CLI 0.166.0-alpha.5.1: fresh CLI sessions from the development checkout selected the testing-design, Fluree-query, MCP and steward-designer native roles with task-only prompts and fresh child context. They returned actual source-review findings or a role-design draft; no prompt-copy invocation was used. Submitted model and effort settings were recorded, not independently attested by the children. This does not establish native invocation of every bench role or discovery refresh in an already-loaded thread; those remain **unverified**.

The designer's workspace-write parent refused writes to the authorized `.codex/agents/` path. It returned the draft instead of writing elsewhere; the maintainer applied it for review. This observation does not qualify another permission profile or authorize bypassing a refusal. The contributor procedure is in [stewards](../runbooks/stewards.md).

**Codex imports Claude agents by filename.** Read in the [Codex 0.177.1 importer](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/external-agent-migration/src/subagents.rs#L37-L113) and verified live in disposable projects on 2026-12-29. For each Claude `<stem>.md`, Codex checks whether `<stem>.toml` exists. When TOML filenames used underscores and Markdown filenames used hyphens, Codex added 16 duplicate definitions and rewrote provider references in two of them. With matching stems, detection offered no agents to import.

## Commission models

**Documented, read 2026-11-02:** OpenAI's API documentation identifies [Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra) as `gpt-6.1-terra`, [Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol) as `gpt-6.1-sol`, [Astra](https://developers.openai.com/api/docs/models/gpt-6-astra) as `gpt-6-astra`, and [Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) as `gpt-6-luna`. The API model pages document available reasoning levels; API `reasoning.effort` is not evidence of a particular Codex host's controls or access. OpenAI's [prompting guidance](https://developers.openai.com/api/docs/guides/latest-model#prompting-best-practices) notes that Astra is more likely to pause for questions and suggests making authorized follow-through clear; evaluate the guidance on the selected model and workload.

## Approvals for MCP tools

Codex decides whether an MCP call needs approval as follows (verified live and read in `core/src/mcp_tool_call.rs`, `requires_mcp_tool_approval` and `maybe_request_mcp_tool_approval`, Codex 0.164):
1. **Full access:** a thread with full access is asked for nothing in the default mode (verified live; how full access interacts with `prompt` and `writes` wasn't tried).
2. **Otherwise the server's or tool's approval mode applies,** `default_tools_approval_mode` or `approval_mode` in `[mcp_servers.<name>]` (read in `codex-mcp/src/mcp/mod.rs` and `server.rs`):
   - **`auto`, the default,** goes to step 3;
   - **`prompt`** asks for every call;
   - **`writes`** asks for every call not marked read-only;
   - **`approve`** allows every call, destructive or not.
3. **In `auto` mode the tool's annotations decide.** A call needs no approval if the tool says it is read-only, or neither destructive nor open-world. An unset hint counts as destructive and open-world. Any other call asks for approval.
4. **Under approval policy `never`, a call that would ask is refused** instead ("MCP tool call requires approval, but approval policy is never"; verified live).

**Strict auto-review,** a different, non-default setting, skips the annotation exemption in step 3, so every call asks. It is not in effect unless set.

- **A call that asks for approval with no client attached waits.** A resumed turn waited 150 s, the time watched, holding the lock, with no timeout in the code; a client that subscribed later saw the replayed request and could answer it. Under `never`, the call failed at once and the turn finished (verified live 2026-10-27, [load-on-mail](../frames/load-on-mail.md#what-it-rests-on)).
- **Annotated tools need no approval on a sandboxed thread.** Two read-only or non-destructive closed-world tools, called on a sandboxed daemon thread that approves on request, asked for none (verified live, same source).
