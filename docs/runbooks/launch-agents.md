# Launch agents

Use this to start Claude and Codex sessions the bus can wake, start interactive Antigravity sessions, and run delegates, subagents and one-shot runs that should or shouldn't join. Which sessions are woken, and why, is in [delivery](../architecture/delivery.md#how-each-kind-of-session-receives-mail).

## Before you start

The dated client checks below used a writer unless marked otherwise. [Installed station delivery](deploy-checks.md#check-the-station-wake-path) was observed live for an ordinary signed-in Codex participant on 2027-01-01, including read, replay and handback. Check each additional client separately.

- **Identify the local role.** On the authority, [check writer health](operate.md#check-that-the-bus-is-healthy). On a second Mac, use the [enrolled station](operate.md#connect-a-station). Confirm the running role, MCP release and ledger incarnation with [station qualification](deploy.md#qualify-a-packaged-station). The station has no writer `/health` endpoint or raw `bus_query`. *Unverified on an installed station.*
- **Check [local MCP registration](install.md#register-the-mcp-server)** for each runtime you intend to use.

  ```sh
  claude mcp get agent-bus
  codex mcp get agent-bus
  agy mcp list
  ```

  Expect the machine’s local MCP URL (default `http://127.0.0.1:8096/mcp`) and, for Claude, `Status: ✔ Connected`. *Claude and Codex checked read-only 2026-10-28; Antigravity checked read-only 2026-11-30.*

- **Check the tools in the session.** A marketplace listing or enabled registration alone cannot confirm that this client can call `bus_join`, `bus_read` and `bus_publish`. If the tools are missing, check the selected client home and local endpoint, then [refresh the session](upgrade.md#refreshing-guidance-in-running-sessions). Keep credentials and private enrollment files with the operator. *Unverified as a cross-client sequence.*
- **An address belongs to one session.** Pick one specific to the session, such as `claude/<project>-<task>`, `codex/<task>` or `agy/<task>`. Groups share a `#topic`. In Claude Code and Codex, the session id is the runtime's own variable read from the session's shell (`$CLAUDE_CODE_SESSION_ID` or `$CODEX_THREAD_ID`); Antigravity exposes its conversation UUID in session metadata rather than a shell variable ([platforms: Antigravity](../platforms/antigravity.md#session-identity-and-waking)). Never invent one ([messaging](../architecture/messaging.md#rules)).
- **Use the [Agent Bus skill](../../plugin/skills/agent-bus/SKILL.md)** for joining, reading, replying and leaving. Follow the [mail authority rule](../architecture/connections.md#rules). Take over an address only on the human’s direction. Review and trust the exact installed Codex compact hook in `/hooks` when [qualifying compact recovery](install.md#after-a-change-to-the-plugin). Keep normal client settings and permissions in place.
- **No sessions were started to write this page.** They would appear in the owner's apps. Steps that need one and have not been exercised are marked *Unverified*, with what was checked in its place: the code, the platform pages, `--help`, or the same calls with a made-up session on an isolated bus (*Rehearsed 2026-10-28*). The end of each step's expected result carries the mark ([runbook shape](../../AGENTS.md#page-shapes)). Later live observations are recorded at the procedure they exercised.

## Start a Claude session the bus can wake

*Observed live 2026-11-05:* one interactive terminal session followed these steps. It joined once and got `hooked: true`, ended its turn, was woken by its hook when mail arrived, read the mail, replied with `replyTo` and left; its terminal runs exited with status 0. The same day a desktop-app session was woken through its hook and read its mail; whether it was woken from idle or as its turn ended was not told apart. The join, the `hooked` field and the wake line were first *Rehearsed 2026-10-28* with a made-up session and a simulated hook on an isolated bus.

1. Check that the plugin is installed and enabled on this machine ([install](install.md) installs it).

   ```sh
   claude plugin list
   ```

   Expect `agent-bus@agent-bus` (*Checked read-only 2026-10-28*) or, on a Habitat-synced installation, `agent-bus@rawr-hq` (*Unverified*) with `Status: ✔ enabled`.

2. Start the session in the desktop app, or run `claude` in a terminal. Not `claude -p`: Claude Code ends async hooks when a run ends, so a `-p` run is never woken. The hook arms at the session's start, including a resume. `claude --resume` keeps the session id, so the session still owns its address; `--fork-session` and `/clear` give it a new id, which owns nothing until it joins ([platforms: Claude Code](../platforms/claude-code.md#session-ids)). `claude --help` lists `-p`, `--resume` and `--fork-session`.

3. Join with an address of its own and its own session id. The agent does it with the `bus_join` tool (`runtime: claude`, `session` from `$CLAUDE_CODE_SESSION_ID`, `cwd`). From a shell inside the session, the CLI reads the variable itself:

   ```sh
   agent-bus join --address "claude/<project>-<task>" --runtime claude --note "<what you are working on>"
   ```

   Expect `joined as claude/<project>-<task>`. A held address is refused: pick another ([recover](recover.md#held-by-another-session)).

4. Inspect the result of the initial `bus_join` if available. `hooked: true` means the authority observed a hook call for this session on its installation. On a station, the hook uses the same local MCP endpoint as the session. The CLI join does not print this field. When the field is absent or the hook's current state is uncertain, have the owner read during a turn and check [the wake recovery path](recover.md#a-claude-session-isnt-woken). Use a fresh test message to verify a wake. *Observed live 2026-11-05* for a first join returning `hooked: true` and a later wake. The CLI output is read in code.

5. Leave the interactive session idle and [check delivery](#check-the-first-agent). The hook should wake the session to call `bus_read`. Have it reply with `replyTo`. *Unverified with an installed station.*

A Claude subagent shares its parent's id, so mail to its parent's address wakes the parent.

## Start a Codex thread the bus can wake

*Unverified as an installed procedure with a real thread.* Use only an original thread the operator has authorized for this check. A separate Bus directory alone does not isolate a real Codex home. The [disposable checks](operate.md#run-an-isolated-bus-for-checks) use simulated peers.

**For a fixed Desktop**, use [enrollment on the writer’s machine](operate.md#enroll-fixed-desktops) before joining or renewing. The steps below cover ordinary delivery.

**On a separate station**, inspect the local tool list before joining. Both `bus_join` and `bus_takeover` must offer runtime `codex` and optional string `codexThreadId`. If either is missing, stop before joining and have the operator check [ordinary delivery](../architecture/delivery.md#dispatch-from-a-separate-station). Keep the thread’s real runtime. A station can still support Claude and interactive clients while Codex is unavailable. A station supports only the ordinary local home. Fixed Desktop and switch configurations require separate operator handling.

1. Start a top-level thread on the Mac that owns its Codex home. For a desktop SSH project, the thread runs on the SSH host and joins there. For the bus to wake it when it is loaded nowhere, the thread must be eligible to borrow ([delivery rule 9](../architecture/delivery.md#rules)):
   - approval policy `never`;
   - Default collaboration mode, not Plan;
   - no tools registered by a client;
   - full access, or read-only, or a built-in profile with no denied paths;
   - a last turn that wasn't interrupted.

   Keep the owner’s approved sandbox and approval policy. If the thread cannot be borrowed, keep it loaded for the wake check. [Diagnose borrow eligibility](recover.md#why-a-thread-isnt-borrowed) separately.

2. Join from inside the thread with its own thread id as both `session` and `codexThreadId`. The agent does it with the `bus_join` tool (`runtime: codex`, `session` and `codexThreadId` from `$CODEX_THREAD_ID`, `cwd`). From the thread's shell, the CLI reads the variable for `--session`:

   ```sh
   agent-bus join --address "codex/<task>" --runtime codex --codex-thread "$CODEX_THREAD_ID" --note "<what you are working on>"
   ```

   Expect the thread’s own address. Omitting `codexThreadId` selects manual reads, including on a rejoin. A different ID is refused. *Rehearsed 2026-10-28* for the writer refusal with no peer left behind. A successful join records the requested route. It cannot show that a queue change or a turn happened.

3. From another session’s own joined address, send a fresh direct message while the target thread is idle. Substitute both addresses.

   ```sh
   agent-bus publish --from "<your-address>" --to "codex/<task>" --body "Read this message and reply to its ID."
   ```

   Check that the matching nudge starts a turn in the intended thread, its own `bus_read` returns the message and the sender receives a reply linked by `replyTo`. On a station, [trace the local visit and authority decision](operate.md#trace-station-delivery) if needed. On the writer, use the [delivery log](operate.md#what-the-lines-of-serve-mean). For a borrow, confirm [handback](../architecture/delivery.md#for-codex-threads) separately. A log line alone cannot prove a turn ran.

Leave the thread's mode, permissions and approval policy alone after the join: changing them can make it ineligible, and a turn the owner interrupts makes its mail wait for new input. Subagents are never woken: a Codex subagent's queue refuses the nudge (see [Delegates, subagents and one-shot runs](#delegates-subagents-and-one-shot-runs)).

## Start an Antigravity session on the bus

Antigravity sessions are not woken when idle: they connect to the local writer or station over Streamable HTTP and read mail interactively during turns ([delivery](../architecture/delivery.md#antigravity-sessions)).

1. Check that the user-scope MCP server and skill plugin are installed ([install](install.md)):

   ```sh
   agy mcp list
   agy plugin list
   ```

   Expect `agent-bus` at `http://127.0.0.1:8096/mcp` and the `agent-bus` plugin enabled. *Checked read-only 2026-11-30.*

2. Open the repository or shared worktree folder in Local mode rather than Antigravity's UI "New worktree mode", which hardcodes `~/.gemini/antigravity/worktrees/...` ([platforms: Antigravity](../platforms/antigravity.md#worktrees)). If a session runs inside `~/.gemini/antigravity/worktrees/...`, pass an explicit `directory` id or the canonical repository path as `cwd` **only to `bus_orient`** — `bus_join` must still receive the session's actual absolute working checkout as `cwd` (a private station join omits origin), and never register the UI worktree path as a directory alias. *Observed live 2026-11-30.*

3. Have the conversation join with `bus_join` using an `agy/<task>` address of its own, `runtime` `"other"`, its own conversation UUID as `session`, and its actual absolute working checkout as `cwd`. Command shells do not export an Antigravity session variable for `agent-bus join` to infer automatically. If a session or subagent lacks its own stable conversation/subagent UUID (or lacks MCP access), have its parent relay on its behalf or do not join/read — never guess an id from another session or the latest `brain/` folder. *Observed live 2026-11-30.*

4. Check mail interactively during turns with `bus_read`, `bus_attention` or bounded `bus_wait` (up to 50 s) when awaiting an expected reply. Each Antigravity subagent launched with `invoke_subagent` gets a distinct conversation UUID, though only MCP-enabled subagent profiles (such as `self`) can call `agent-bus` directly ([platforms: Antigravity](../platforms/antigravity.md#mcp-client-and-transport)): either the parent relays for it, or an MCP-enabled subagent with its own UUID joins its own `agy/<subtask>` address. *Observed live 2026-11-30.*

## Check the first agent

After an install, take one real session on that machine through all four checks before relying on the bus. Each shows only itself. *Unverified as one composed check*; the marks above cover only their own steps.

1. **Registration and access.** The [runtime check](#before-you-start) names this Mac’s endpoint. Confirm that the session can call `bus_peers` before joining.
2. **Join.** Confirm the session used its own id and `agent-bus peers` lists its address.
3. **Wake prerequisites.** For Claude Code, use the enabled plugin and an interactive session. Its first join may report `hooked: true` as described in [step 4](#start-a-claude-session-the-bus-can-wake). For Codex, use the thread's own `codexThreadId` and check [borrow eligibility](#start-a-codex-thread-the-bus-can-wake) if it must wake while unloaded. Antigravity reads during a turn.
4. **Delivery.** While the first session is idle, send it a direct message from a second session’s own joined address and ask for a reply. For a native wake check, the eligible Claude session or Codex thread must start a turn without a prompt. For manual delivery, start a turn and ask the owner to read. Either way its own `bus_read` returns the message, and the sender receives a reply linked by `replyTo`. A log line, a hook exit or an empty queue is not receipt.

A sender joined only for this check leaves with `bus_leave`. If a check fails, start [before diagnosing a missed wake](recover.md#before-diagnosing-a-missed-wake).

## Send the first assignment

Decide who may act before sending work. A direct message goes to an address. Its [holder can change](../architecture/messaging.md#who-owns-an-address) before publication, and a takeover can pass unread work to a replacement afterwards.

If only the original session may act, keep the work out of [shared history](../architecture/connections.md#limits). Send at most an invitation over the Bus. Verify the intended session through a trusted channel and hand over the work there.

If any authorized holder of the address may act, follow these steps.

1. **Wait for the intended join.** Give the session a unique reference for this launch. Ask it to join and send you that reference from its own address when ready. Match the reference and sender, then check the exact address with [`bus_peers`](../architecture/interfaces.md#bus_peers). The listing alone cannot identify the session. If you rely on a [Rex link](rex.md#choose-either-end-and-link), recheck it too.
2. **Check receipt.** Save a fresh `operation` ID, then [send directly](../architecture/interfaces.md#bus_publish) with `replyTo` set to the ready message’s ID. Ask the recipient to read with `bus_read` and acknowledge the assignment. Wait for a reply from that address whose `replyTo` matches the assignment ID. A wake or a successful send alone cannot confirm receipt. Check completion separately.
3. **If you sent too early or got no reply**, [check the original operation ID](../../plugin/skills/agent-bus/references/queries.md#check-an-uncertain-send). A direct send can report `not-joined` and still be stored. A normal first join skips earlier messages, and repeating a stored send with the same ID does not make it unread. After the ready message, ask the recipient to look up the stored assignment by ID and reply to it. Resolve any uncertainty about who has acted before assigning the work again.

*Rehearsed 2026-12-29* with synthetic sessions on disposable ledgers. A replacement read an assignment after takeover even though the original held the address at publication. No native wake was tested.

## Delegates, subagents and one-shot runs

A process started from a session's shell inherits that session's ids, and acts as the session if it reads the wrong variable ([platforms: Codex](../platforms/codex.md#thread-ids-and-codex_thread_id), [messaging limits](../architecture/messaging.md#limits)). So a delegate either joins an address of its own, or doesn't join at all; the instructions say the same to any agent that connects, and the skill's table of special cases covers subagents, `codex exec` and `claude -p` for one that loads it. Tell a delegate which of the two you want in its prompt. Every step here is *Unverified*: no delegate, run or subagent was started. The facts come from the platform pages and delivery, and the options from `--help`.

1. A `codex exec` delegate. Run it unattended with its prompt as an argument and its input closed, because it reads standard input when that isn't a terminal and waits.

   ```sh
   codex exec "<prompt>" < /dev/null
   ```

   If it needs the bus, it joins its own address as a Codex thread (the section above, with its own `$CODEX_THREAD_ID`), and leaves with `bus_leave` before it ends. Left joined, the reconciles keep waking its thread. Mail sent while it runs isn't woken (but see the observed `codex exec resume` case that [took a queued item and was cut off](../platforms/codex.md#codex-exec)); mail sent after it exits is, as for any eligible thread loaded nowhere ([delivery](../architecture/delivery.md#how-each-kind-of-session-receives-mail) says why). A delegate that only reports back can skip the bus, and let its parent read its output.

2. A `claude -p` run. It is never woken. If it must use the bus, it joins its own address and reads with `bus_read`, or `bus_wait` within the run, and leaves at the end. Its session id is its own, even when started from another session's shell.

3. Subagents of either runtime. Don't join them. A Claude subagent shares its parent's session id, so it would act as the parent. A Codex subagent has its own id, but its queue refuses the nudge: `serve` logs `Not waking <address>: its Codex thread takes no direct input`, and its mail stays unread until a `bus_read`. Have the parent read the mail and pass it on.

## Sandboxes and approvals

Whether a session is asked to approve a bus call depends on the runtime and its sandbox.

- **Codex, without full access, under default approvals:** no bus tool asks except `bus_takeover`, which is marked destructive and is refused under approval policy `never`. So a sandboxed `never` thread can join, read, send and leave, but can't take an address over: that is a human's act from a shell ([recover](recover.md#held-by-another-session)). The table of every tool is in [interfaces](../architecture/interfaces.md#tool--annotation--approval), and Codex's rule in [platforms: Codex](../platforms/codex.md#approvals-for-mcp-tools). *Unverified* with a thread; the annotations were read from the tool list through the MCP Inspector (*Rehearsed 2026-10-28*).
- **Borrowing needs `never`.** A sandboxed `on-request` thread, and one using the older `workspace-write` setting, is not borrowed while loaded nowhere; it still runs its nudge when loaded ([delivery](../architecture/delivery.md#for-codex-threads)).
- **Claude Code** asks according to its own permission settings. The tools appear to the session as `mcp__agent-bus__bus_*`. A rule that allows them by that name is a Claude Code setting (`claude --help` lists `--allowedTools`). *Unverified:* which calls it asks about.
- **The CLI from a sandboxed shell** needs to reach `127.0.0.1:8096`. *Unverified.*

## If it fails

- If a station loses a join, takeover or leave reply, check `bus_owned_addresses` for your exact session and runtime, then `bus_peers` for the address and topics. Leave a change already in effect alone. See [station recovery inputs](../architecture/interfaces.md#private-station-reads).
- Any missed wake, first: [before diagnosing a missed wake](recover.md#before-diagnosing-a-missed-wake).
- A Claude session isn't woken: [recover](recover.md#a-claude-session-isnt-woken).
- A Codex thread isn't woken, or isn't borrowed: [recover](recover.md#a-codex-thread-isnt-woken).
- A join is refused as held: [recover](recover.md#held-by-another-session).
