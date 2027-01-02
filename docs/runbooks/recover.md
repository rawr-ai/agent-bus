# Recover

Use this when the bus misbehaves: each symptom, how to check it, the fix and how to verify it. Routine operation, health checks and the meaning of log lines are in [operate](operate.md).

## Before you start

- **Look before you fix.** Run the three health checks in [operate](operate.md#check-that-the-bus-is-healthy) and read the end of `~/.agent-bus/agent-bus.log`. Most symptoms below name a log line.
- **Nothing here deletes ledger data.** The fixes restart processes, rewrite a file the installer wrote, or move a cursor file aside. Mail that wasn't woken for stays in the ledger and in `bus_history`.
- **Two fixes are the human's call, not the agent's:** taking over an address held by another session, and moving a cursor.
- **Never archive or delete a Codex thread to release it.**
- **Each step's expected result ends with its mark** ([runbook shape](../../AGENTS.md#page-shapes)): *Rehearsed 2026-10-28* on a disposable instance, *Checked read-only 2026-10-28* on the running bus, or *Unverified*. Commands use the default labels, ports and `~/.agent-bus`; `<address>` and `<thread id>` are yours.

## Find your symptom

| Symptom | Check | Fix | Verify |
| --- | --- | --- | --- |
| On the writer, `agent-bus peers` says `MCP HTTP request failed`; `serve`'s job is `spawn scheduled`, or its log repeats an error | `launchctl print` for the job, and the end of the log | By the log line, see [serve won't start](#serve-wont-start) | `curl http://127.0.0.1:8096/health` answers `ok` |
| The writer answers, but calls fail with `Transport error` or `Fluree 401`, or its log warns every 5 s | `curl http://127.0.0.1:8095/health` | [Fluree is down or unreachable](#fluree-is-down-or-unreachable) | The warnings stop and `agent-bus peers` lists the peers |
| Fluree's job is `spawn scheduled`, or an unauthenticated request to it isn't refused | Its log, and the 401/200 test | [Fluree won't start, or the token isn't enforced](#fluree-wont-start-or-the-token-isnt-enforced) | 401 without the token, 200 with it |
| The station fails to start or reports an uncertain call while the writer works | [Check its binding](deploy.md#qualify-a-packaged-station), link and [station signals](operate.md#trace-station-delivery) | [Restore the station forward](#the-tunnel-is-down). Preserve unfinished work and use the original recovery inputs. | The expected station answers a fresh authorized read. Verify native delivery separately. |
| A legacy writer cannot reach its configured Fluree endpoint | The old tunnel job and its log | [The tunnel is down](#the-tunnel-is-down) | The port answers and the warnings stop |
| A Claude session isn't woken for mail | Wake eligibility, plugin, and the original join result if available | [A Claude session isn't woken](#a-claude-session-isnt-woken) | A fresh direct test message starts a turn and the owner reads it |
| A Codex wake needs diagnosis only | Existing, scoped queue and native observations for one thread | [Read-only Codex wake diagnosis](#record-a-codex-wake-diagnosis-without-acting), no recovery | A finding or explicit unknown for each observation |
| A Codex thread doesn't act on its mail | The log lines for its address, its queue and its native turn history | [A Codex thread isn't woken](#a-codex-thread-isnt-woken) | The original owner reads the expected mail |
| `Codex wake step failed … no answer within 15s` for several threads | The daemon's process and log | [Diagnose an unresponsive daemon](#the-codex-daemon-is-wedged), not a restart trigger | Record what answered and what is still unknown |
| A Codex turn reports credits, quota, model access or a policy refusal | The exact turn and the account/workspace serving it, not just the UI login | [Attribute a Codex turn failure](#attribute-a-codex-turn-failure); a provider refusal has no writer repair | Record the diagnosis or leave it unknown |
| A join is refused with "held by another session" | The refusal's facts about the holder | [Held by another session](#held-by-another-session) | `agent-bus peers` shows the address with the right owner |
| A retained file-based release says "Cursor t=… is ahead of …" | The address's cursor file | [A cursor is ahead of the ledger](#a-cursor-is-ahead-of-the-ledger) | The read returns, and the warnings stop |
| The offline `cursors` tool refuses a cursor format transition | The current installation, exact/legacy generation, and the refusal | [Cursor format transition refused](#cursor-format-transition-refused) | A reviewed conversion or export completes, or the installation stays held |
| `bus_read` or `bus_wait` says the oldest unread commit cannot fit | The reader limits and original holding | [The oldest unread mail does not fit](#the-oldest-unread-mail-does-not-fit) | The same owner reads the complete group, or it stays unread |
| “The ledger ownership fence check is unavailable.” | The writer could not read the required evidence | Check [provider health](operate.md#check-that-the-bus-is-healthy) and [look up the original write](../architecture/messaging.md#looking-up-a-write). Preserve the ledger and the operation ID. | The check succeeds and the original outcome is accounted for |
| “The ledger ownership fence is missing or inconsistent” | The answer failed validation | Preserve the ledger and the decision commit. Have the operator verify the [ownership evidence](../architecture/messaging.md#reading-message-history) before allowing further writes. | A fresh verification at the selected commit succeeds |
| A read or ownership operation fails with "A ledger entry at t=… could not be decoded." | The stored entry at the named commit | [An entry cannot be decoded](#an-entry-cannot-be-decoded) | The affected operation succeeds after the underlying damage is resolved |
| A legacy read cannot check its original import receipt, or its source or position is unresolved | Distinguish an unavailable lookup from missing or conflicting evidence | [A legacy holding cannot read](#a-legacy-holding-cannot-read) | The same owner reads at the proved position, or the holding remains unresolved |
| A command run over SSH on the other machine can't find `bun` | `command -v bun` over SSH | [`bun` not found over SSH](#bun-not-found-over-ssh-on-the-other-machine) | The command runs |

## serve won't start

Read what launchd and the log say, then follow the row that matches.

```sh
launchctl print gui/$(id -u)/ai.rawr.agent-bus | grep -E '^[[:space:]](state|pid|runs|program|last (exit|terminating))'
tail -n 20 ~/.agent-bus/agent-bus.log
```

| You see | Cause |
| --- | --- |
| `last exit code = 1` and `Failed to start server. Is port 8096 in use?` | [The port is held](#the-port-is-held) |
| `last exit code = 1` and `has no Fluree ledger`, or `SchemaError` | [The config file is bad](#the-config-file-is-bad) |
| `last exit code = 1` and `Missing installation-id` or `Cannot read a valid installation-id` | [The installation identity is missing or invalid](#the-installation-identity-is-missing-or-invalid) |
| `serve` or the installer refuses the serving binding or cannot prove its history | [The serving binding is refused](#the-serving-binding-is-refused) |
| `last exit code = 1` and `Transport error (GET …/exists/…)` | [Fluree is down or unreachable](#fluree-is-down-or-unreachable) |
| `last exit code = 1` and `Fluree 401` | [Fluree won't start, or the token isn't enforced](#fluree-wont-start-or-the-token-isnt-enforced) (a missing token) |
| `last exit code = 78: EX_CONFIG`, a `program` that doesn't exist, and nothing in the log | [bun is missing from the plist](#bun-is-missing-from-the-plist) |

While the cause stands, the job stays in `state = spawn scheduled` and launchd tries again every 10 s. The five failures other than installation identity were produced under launchd on a disposable instance: *Rehearsed 2026-10-28.*

### First station setup was interrupted

For a [new manual station](install.md#install-a-first-station), keep the same reservation, target, user, job label, port and package. Leave manual roles unchanged. *Rehearsed 2027-01-01* with a port conflict after claim, real files and a simulated job. *Unverified* for actual launchd recovery.

1. **Locate the boundary.** Check the station state directory and both installation paths, including dangling links. Inspect the job and port before changing either file.

   ```sh
   state="${AGENT_BUS_DIR:-$HOME/.agent-bus}"
   label="${AGENT_BUS_LABEL:-ai.rawr.agent-bus}"
   launcher="${AGENT_BUS_LAUNCHER:-$HOME/.local/bin/agent-bus}"
   job="$HOME/Library/LaunchAgents/$label.plist"
   ls -ld "$state"/.mailbox-bootstrap-* "$state/installation-id" "$launcher" "$job"
   ```

   Compare the reserved UUID with the approved pairing. With a valid reservation and neither spend nor identity, retry **activation** after correcting the link or pairing. Do not repeat preparation. Leave any disabled job held until its owner releases it.

   **Spend succeeded but the first ID never appeared.** This exception applies only to an interrupted first claim, with no installed job or previous service. For any previously running installation use [identity recovery](#the-installation-identity-is-missing-or-invalid). Confirm an [unloaded job](install.md#check-for-an-existing-job), free port and an absent identity path, including symlinks. Check the owner, private permissions, regular files and exact records. The two version-1 records `.mailbox-bootstrap-init-v1` and `.mailbox-bootstrap-spent-v1` must have kinds `station-reserved` and `station-spent` respectively. Their `installation` fields must match the station target, the original preparation result and the **independently confirmed** plain `stationPeer` at the authority. Stop on any gap. Resolve the interrupted write's cause first.

   Set `station_uuid` to that exact approved UUIDv4. Restore its single line without overwriting any destination.

   ```sh
   (
     set -eu
     umask 077
     test -n "$station_uuid"
     temp=$(mktemp "$state/.installation-XXXXXXXX")
     trap '/bin/unlink "$temp"' EXIT
     printf '%s\n' "$station_uuid" > "$temp"
     /bin/link "$temp" "$state/installation-id"
   )
   ```

   Expect the original UUID and a newline in a mode-0600 file. Verify the [private binding](deploy.md#qualify-a-packaged-station) before publishing any launch files. A failed link or verification is a recovery failure. Leave the service down with both records intact.

2. **Recover only missing files after claim.** If both files are present, skip to step 3. Otherwise require the original `installation-id`, matching spent record, [absent job](install.md#check-for-an-existing-job) and free port. Resolve any unrelated conflict with its owner first. The installer reports the two adjacent staged names if it detects an interruption. Check each regular file, owner, mode and content against the verified installer, release and intended job. The launcher must select the exact global Bun, sealed config and `app/station.js`. The plist must run that launcher with `serve`, the original port, directory and label. Confirm the private binding with the [packaged verifier](deploy.md#qualify-a-packaged-station). Stop if you cannot identify both files. Never select a candidate by timestamp.

   For each missing file, set `staged` to its checked temporary path and `destination` to the corresponding launcher or job path. Use an exclusive link.

   ```sh
   /bin/link "$staged" "$destination"
   ls -li "$staged" "$destination"
   ```

   Expect the same inode. An occupied destination causes refusal. Preserve it and inspect ownership. Leave any already verified destination intact.

3. **Check the running owner before starting anything.** Verify the two final files and the private binding. Reuse a healthy station if the recorded job, PID and listener already match. Keep any foreign job, occupied port or disabled override intact. Only when the exact job is unloaded, enabled for use and its port is free, run the following as the station owner.

   ```sh
   launchctl bootstrap "gui/$(id -u)" "$job"
   ```

   Expect the job to own the intended port. Check the [running build and catalogue](deploy.md#qualify-a-packaged-station), incarnation and original UUID. Remove only the two identified temporary names after verification. If both files appeared before the interruption, no temporary files may remain.

### The installation identity is missing or invalid

If this installation previously had an identity, check access to
`installation-id` in its bus state directory and restore a lost or damaged file
from this installation's own backup; do not generate a replacement or copy
another machine's file. Then [check that `serve` restarted](deploy-checks.md#check-that-serve-restarted).
If the original cannot be recovered, keep the job held for reviewed repair.
*Unverified as an installed recovery procedure; startup refusal is tested on a disposable state directory.*

For a genuinely pre-identity installation, the [one-time upgrade](deploy-transitions.md#switch-to-stable-native-delivery)
describes the earlier file-based rollout and its approved source. The current
initializer refuses a nonempty pre-identity root; a direct upgrade from that
state is not supported by this procedure. Preserve the root and use a reviewed
upgrade path rather than treating it as a fresh installation.

A replacement identity does not have the original installation's binding or
admission. Keep the job held and use [binding recovery](#the-serving-binding-is-refused)
rather than generating or copying an identity to bypass that evidence.

### The port is held

1. Find the process on the port.

   ```sh
   lsof -nP -iTCP:8096 -sTCP:LISTEN
   ```

   Expect the holder's command and pid. *Rehearsed 2026-10-28.*

2. Stop it by its pid, unless you need it. A `serve` started by hand is one example. If you need the other program, give `serve` another port by rerunning the installer with `AGENT_BUS_PORT` set: sessions' MCP registration and the Claude hook must then use the same port ([interfaces](../architecture/interfaces.md#configuration-and-environment)).

   ```sh
   kill <pid>
   curl -fsS http://127.0.0.1:8096/health
   ```

   Expect `serve` to start within the 10 s throttle, and `ok`. *Rehearsed 2026-10-28* (healed in 1 s). The other port is *Unverified*.

### The config file is bad

`~/.agent-bus/config.json` must name the Fluree ledger. `serve` won't start without it.
If the problem followed first bootstrap or an interrupted first installer, use
[first-bootstrap recovery](#first-bootstrap-is-unconfirmed) before the
general procedure below; keep its exact target and all bootstrap evidence.

1. Read it. It should be:

   ```json
   { "fluree": { "url": "http://127.0.0.1:8095", "ledger": "agent-bus:main" } }
   ```

   A legacy writer might have used a local SSH forward to the same port. A participant station never needs a Fluree endpoint.

   ```sh
   cat ~/.agent-bus/config.json
   ```

   Three bad forms (no `fluree` entry, invalid JSON, a URL nothing listens on) each exit `serve` with status 1 and a log line. *Rehearsed 2026-10-28.*

2. Fix it by hand to the form above, or move it aside and let the installer write it again. The installer writes it only when it is absent and keeps everything else.

   ```sh
   mv ~/.agent-bus/config.json ~/.agent-bus/config.json.bad
   bun run install:launch-agents
   curl -fsS http://127.0.0.1:8096/health
   ```

   Expect the file rewritten and `ok`. *Rehearsed 2026-10-28.*

### bun is missing from the plist

The plist holds the absolute path of the `bun` found when the installer ran. If that file has gone, launchd can't start the job, and the log stays empty. The hook is different: it runs `~/.local/bin/agent-bus`, which needs `bun` on the `PATH` Claude Code gives it, and the plugin puts `~/.local/bin` and `~/.bun/bin` first.

1. Check the plist's `bun` and the hook's launcher.

   ```sh
   ls -l "$(launchctl print gui/$(id -u)/ai.rawr.agent-bus | awk '/program =/{print $3}')"
   cd / && env -i HOME="$HOME" PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/bin:/bin" ~/.local/bin/agent-bus --help >/dev/null; echo "launcher exit $?"
   ```

   Expect the `ls` to find the file, and exit 0 from the launcher. With `bun` missing from the plist, `serve` shows `EX_CONFIG`; with `bun` missing from the launcher's `PATH`, it prints `env: bun: No such file or directory`. *Rehearsed 2026-10-28* for both failures; *Checked read-only 2026-10-28* for exit 0.

2. Rerun the installer from a shell where `command -v bun` finds the real `bun`. It rewrites the plists and restarts both jobs. If `bun` lives somewhere the hook can't see, link it first: `ln -s "$(command -v bun)" ~/.local/bin/bun`.

   ```sh
   command -v bun
   bun run install:launch-agents
   curl -fsS http://127.0.0.1:8096/health
   ```

   Expect `ok`. *Rehearsed 2026-10-28*; the link is *Unverified*.

## Fluree is down or unreachable

`serve` can still report `ok` at `/health` while calls fail with `Transport error (POST …/v1/fluree/query)`. [Identify the Fluree operator](operate.md#identify-the-fluree-operator) before using the default commands below. If an interruption may have damaged storage or the provider cannot read a commit, keep writers held. Verify [lineage and freshness](#the-serving-binding-is-refused) before resuming. A healthy listener alone cannot establish that every accepted write survived.

1. Check Fluree, its job and the log.

   ```sh
   curl -fsS http://127.0.0.1:8095/health
   launchctl print gui/$(id -u)/ai.rawr.agent-bus.fluree | grep -E '^[[:space:]](state|pid|runs|last (exit|terminating))'
   grep -E '^\[[0-9:.]+\] (WARN|ERROR)' ~/.agent-bus/agent-bus.log | tail -n 5
   ```

   Expect a refused connection, then `Delivery cycle failed … Transport error` and `Fluree events disconnected … Transport error` about every 5 s. *Rehearsed 2026-10-28.*

2. Start Fluree. On the bus host, if its job is unloaded or stopped:

   ```sh
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.rawr.agent-bus.fluree.plist
   ```

   If it is loaded but not running, or crash-looping, go to [Fluree won't start](#fluree-wont-start-or-the-token-isnt-enforced). For an SSH connection, [check the tunnel](#the-tunnel-is-down) before restarting anything. *Rehearsed 2026-10-28.*

3. Verify.

   ```sh
   curl -fsS http://127.0.0.1:8095/health
   agent-bus peers
   ```

   Expect the health answer, the peers and no new warnings. *Rehearsed 2026-10-28.*

After an outage longer than 10 minutes, Claude hooks that kept retrying have given up: those sessions wake again only after their next arming point ([a Claude session isn't woken](#a-claude-session-isnt-woken)).

## Fluree won't start, or the token isn't enforced

For a [separately supervised provider](operate.md#identify-the-fluree-operator), have its operator check the service and authentication before attempting any restart or installer repair.

The installer starts Fluree with data and admin authentication required, and checks that the server on the port answers 401 without the token and 200 with it. If another server holds the port, it stops with "does not enforce the bus token".

1. Read the job and its log.

   ```sh
   launchctl print gui/$(id -u)/ai.rawr.agent-bus.fluree | grep -E '^[[:space:]](state|pid|runs|program|last (exit|terminating))'
   tail -n 5 ~/.agent-bus/fluree.log
   ```

   `Address already in use (os error 48)` means the port is held (*Rehearsed 2026-10-28*). `EX_CONFIG` with an empty log means the `fluree` named in the plist has gone, as with [bun](#bun-is-missing-from-the-plist) (*Unverified*).

2. Test whether the server on the port enforces the token. The token goes to `curl` through its standard input, so it isn't in the process list.

   ```sh
   url=http://127.0.0.1:8095/v1/fluree/exists/agent-bus%3Amain
   curl -s -o /dev/null -w '%{http_code}\n' "$url"
   printf 'Authorization: Bearer %s\n' "$(cat ~/.agent-bus/fluree-token)" | curl -s -o /dev/null -w '%{http_code}\n' -H @- "$url"
   ```

   Expect `401`, then `200`. Two `200`s mean the server isn't the bus's; two `401`s mean the token isn't accepted. *Rehearsed 2026-10-28* for all three outcomes; *Checked read-only 2026-10-28* for 401 then 200.

3. Fix by cause, then rerun the installer.
   - **The port is held:** find the process (`lsof -nP -iTCP:8095 -sTCP:LISTEN`) and stop it by pid.
   - **The token is missing or invalid:** the installer creates a new one with the existing key.
   - **The key is gone.** The installer creates a new key and token and starts Fluree trusting the new key. Old tokens stop working. The ledger is unchanged. A participant station holds no database token. If a legacy remote source writer still exists, restore its previously authorized connection and new token privately before [rerunning its installer](operate.md#rerun-the-installer-instead). It verifies the current binding first.

   ```sh
   bun run install:launch-agents
   ```

   Expect the installer to refuse while an unauthenticated server holds the port, and to finish once it is stopped. *Rehearsed 2026-10-28* for the held port, a lost token and a lost key (the new token accepted, the old one refused, the peers kept); `--remote` is *Unverified*: needs the other machine.

4. Verify with the test in step 2, then `agent-bus peers`. *Rehearsed 2026-10-28.*

## The tunnel is down

First identify the [installed role](deploy.md#qualify-a-packaged-station). The station uses a Unix socket. An absent local Fluree port is expected.

1. Check that the authority answers locally and that its enrolled socket has a listener. Inspect the station's forward job, SSH process and local socket. If a socket is occupied, identify its owner before changing anything.
2. Restore only the [station link](operate.md#connect-a-station). Leave the credential, installation identity, running clients and outstanding native actions in place. Run `agent-bus verify-station-binding` on the station and expect silent exit 0. Check a fresh read from the original client. Follow the [tool’s recovery contract](../architecture/interfaces.md#private-station-reads) for a missing reply.
3. If calls work but no ordinary Codex visit arrives, [check the station wake path](deploy-checks.md#check-the-station-wake-path). Avoid a new join or duplicate submission. *Unverified as a complete installed recovery.*

**Legacy writer only.** Before conversion, an existing second writer may still depend on a local forward to the bus host's Fluree port. Check the following only if that writer and its original job are still selected. *Unverified on an installed legacy writer.*

1. Check the tunnel job, its log, and whether the port answers.

   ```sh
   launchctl print gui/$(id -u)/ai.rawr.agent-bus.tunnel | grep -E '^[[:space:]](state|pid|runs|last (exit|terminating))'
   tail -n 20 ~/.agent-bus/tunnel.log
   curl -fsS http://127.0.0.1:8095/health
   ```

2. Check that SSH works as the tunnel runs it, with no prompts. A changed host key, a refused key and an unreachable host all show here. Then check that nothing else holds the local port, since the tunnel exits if it can't bind it.

   ```sh
   ssh -o BatchMode=yes <ssh host of the bus host> true
   lsof -nP -iTCP:8095 -sTCP:LISTEN
   ```

3. If still required, restart the existing tunnel and verify that the port answers with Fluree's health and the writer's warnings stop.

   ```sh
   launchctl kickstart -k gui/$(id -u)/ai.rawr.agent-bus.tunnel
   curl -fsS http://127.0.0.1:8095/health
   agent-bus peers
   ```

## Before diagnosing a missed wake

For either runtime. Keep the holding as it is: a missed wake is no reason to take over, replay, leave and rejoin, move a cursor, resend repeatedly or read with another session's id, inherited or copied. *Unverified as an operator sequence*; it follows delivery's rules and the skill.

1. **Record what happened before anything is read:** the time, the address and `serve`'s log lines for it. For a Codex thread, also inspect its queue and turn history now (steps 1 and 2, and the inspection in step 4, of [its section](#a-codex-thread-isnt-woken)): after the owner reads, `serve` may remove its waiting nudge.
2. **Check that a wake was due.** The address joined as `claude` or `codex` from this machine, by a session that [can be woken](../architecture/delivery.md#will-a-session-be-woken). Check its activity and mutes with the `bus_peers` tool. Ambient mail to an inactive address, or on muted routes only, stays unread without a wake [by design](../architecture/delivery.md#when-unread-mail-doesnt-wake-inactivity-and-mutes); direct mail is wake-eligible and reactivates, and pierced mail is wake-eligible without reactivating. Unread mail already woken for doesn't normally ring again ([rule 5](../architecture/delivery.md#rules)).
3. **Have the owner read:** `bus_read` with its address and session, without rejoining. If an earlier read's result was lost or uncertain, it repeats that read with its `readId`; without one, it checks `bus_history` before reading again ([skill](../../plugin/skills/agent-bus/SKILL.md#when-a-wake-arrives)). Only the owner reads. If it can't, leave the mail unread.
4. **Then diagnose the wake** in the runtime's section, and verify with fresh direct mail that the owner reads itself.

## A Claude session isn't woken

Start [before diagnosing a missed wake](#before-diagnosing-a-missed-wake). The plugin's hook waits in `bus_wake` and exits 2 with a line when mail arrives. [Delivery](../architecture/delivery.md#when-a-claude-session-isnt-armed) lists every way a session can be unarmed. Mail that wasn't woken for stays unread and readable with `bus_read`.

1. Check that the plugin is installed and enabled, and that the session is one that can be woken: a desktop or terminal session, not `claude -p`.

   ```sh
   claude plugin list
   ```

   Expect `agent-bus@rawr-hq` (or `agent-bus@agent-bus` on a standalone marketplace install) with `Status: ✔ enabled`. *Checked read-only 2026-10-28* on standalone `agent-bus@agent-bus`; *Unverified* on `agent-bus@rawr-hq`.

2. If the original join result is available, look for `hooked: true`. This means `serve` saw the session's hook since startup. A currently waiting hook still needs a delivery check. After a restart, waking remains unconfirmed until an observation of the hook or a real wake. Keep the original holding while you diagnose. *Rehearsed 2026-10-28* with a simulated hook (no `hooked` before the hook called, `hooked: true` while it waited).

3. Check that the hook can run at all.

   ```sh
   cd / && env -i HOME="$HOME" PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/bin:/bin" ~/.local/bin/agent-bus --help >/dev/null; echo "launcher exit $?"
   ```

   Expect exit 0. *Checked read-only 2026-10-28.*

4. To see what the hook does, run it by hand on an isolated bus ([operate](operate.md#run-an-isolated-bus-for-checks)) with a made-up session id. **Never run it with a real session's id on the running bus:** its call replaces that session's own waiting hook. Run the block only in the same shell that set up the LaunchAgent instance, after [verifying its isolation](operate.md#run-an-isolated-bus-for-checks) there. The block relies on the shell's selected launcher and port. With the defaults, it can write to the running bus. The isolation check was added later and is *Unverified*.

   ```sh
   agent-bus join --address rehearsal/hook --runtime claude --session check-1
   agent-bus join --address rehearsal/sender --runtime other --session sender-1
   echo '{"session_id":"check-1"}' | agent-bus claude-wake & hook=$!
   agent-bus publish --from rehearsal/sender --runtime other --session sender-1 --to rehearsal/hook --body ping
   wait $hook; echo "hook exit $?"
   ```

   Expect the line `[agent-bus] New messages for "rehearsal/hook". Read with bus_read …` on stderr and exit 2. A hook for a session that owns no address returns at once with exit 0. *Rehearsed 2026-10-28.*

5. Fix by cause.
   - **No plugin, or an old one:** install or update it ([install](install.md)): converge `agent-bus@rawr-hq` with `habitat agent plugins sync --channel current-main`, or for a standalone marketplace run `claude plugin marketplace update agent-bus` and `claude plugin update agent-bus@agent-bus`. Start the session again or run `/reload-plugins`.
   - **Unarmed** (an interrupted turn, an outage over 10 minutes, 30 days idle, `/clear`): give the session any prompt. Its turn's end arms a new hook. After `/clear` the new id holds nothing until it joins again.
   - **Rung but not received** (the turn was interrupted after its hook fired, or the hook's result was lost): a new hook doesn't normally ring again for the same mail, so the owner's read recovers it.
   - **A different port:** the hook inherits Claude Code's environment, so `AGENT_BUS_PORT` must equal `serve`'s, or neither be set.
   - **`serve` older than the hook:** the hook's calls fail with "The bus has no bus_wake tool". Deploy `serve` ([deploy](deploy.md)).
   - **Not the session's address:** "belongs to another session" means it was taken over, or its id changed after `/clear` or a fork. Join an address of its own.

   *Unverified: each needs a real Claude session. The causes are from delivery's limits and the platform page.*

6. Verify: send the session a message from another address and watch for the wake. Send it directly, while the session is idle, and require the session's own read of it as well. *Unverified: needs a real session.*

## A Codex thread isn't woken

Start [before diagnosing a missed wake](#before-diagnosing-a-missed-wake). For [fixed Desktops](#when-a-fixed-desktop-has-mail), check the selected home first. On the ordinary route, `serve` posts or finds a nudge, then asks the daemon to borrow eligible threads ([delivery](../architecture/delivery.md#codex-threads)). Its log describes those steps, not whether Codex ran the nudge or the owner read the mail. Older releases say `Waking` or `Still waking`; read those lines as attempts too.

1. Read the log lines for the address, and pick the row.

   ```sh
   grep '<address>' ~/.agent-bus/agent-bus.log | tail -n 20
   ```

   | You see | Means | Do |
   | --- | --- | --- |
   | Nothing for the address, though mail arrived | Ambient mail may be held back by inactivity or mutes ([first checks](#before-diagnosing-a-missed-wake)). Or the join may lack its own `codexThreadId` or be from another installation. An old hostname-only join cannot wake after the upgrade | Check the [native join](launch-agents.md#start-a-codex-thread-the-bus-can-wake) and the [one-time upgrade](deploy-transitions.md#switch-to-stable-native-delivery). `agent-bus peers` shows the runtime and descriptive host, not the installation match |
   | `Codex wake attempt …: …; daemon accepted thread/resume` | The daemon accepted the borrow; no turn was observed | Check the queue and owner history |
   | `…; daemon reported an active writer` | The daemon reported a writer conflict; the log doesn't identify the writer or its turn | Step 3 |
   | `Not borrowing …: <reason>` | The bus skipped the borrow; this doesn't say what another writer did | The [reasons](#why-a-thread-isnt-borrowed) |
   | `Codex wake deferred …` | The [default home check](#when-the-default-home-is-paused) or selected listener check withheld a new action. A preceding queue observation still stands | [Check the selection and pending work](#when-the-listener-check-defers-a-wake) |
   | `Codex wake step failed …: <method>: <reason>. Next attempt in …` | A Codex step failed; a preceding queue observation still stands | The [failures](#why-a-wake-fails) |
   | `still has unread mail observed at least 80 minutes ago at the same read position` | The same eligible mail remains unread. This doesn't say whether a nudge ran or why the owner hasn't advanced | Step 2 for the queue, then step 3 or 4 for the owning thread |
   | `Not waking …: its Codex thread takes no direct input` | A subagent joined | [Launch agents](launch-agents.md#delegates-subagents-and-one-shot-runs) |

   *Checked with queue and daemon fixtures* for the wake, reconcile and cleanup lines. *Unverified* on an installed service.

2. See what waits in the thread's queue, without changing anything. This asks a short-lived Codex app-server of your own to list the queue, as `serve` does; it loads no thread.

   ```sh
   codex_cli=$(agent-bus codex-path)  # use the explicit path if serve has --codex
   ( printf '%s\n' \
     '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"check","title":"check","version":"0"},"capabilities":{"experimentalApi":true}}}' \
     '{"jsonrpc":"2.0","method":"initialized"}' \
     '{"jsonrpc":"2.0","id":2,"method":"thread/queue/list","params":{"threadId":"<thread id>","limit":100,"cursor":null}}'
     sleep 3 ) | "$codex_cli" app-server | grep '"id":2'
   ```

   Each response is one page. Look for text starting `[agent-bus] New messages for "<address>"`. Repeat the request with the exact returned `result.nextCursor` as the JSON value of `params.cursor` until it is null or absent on a successful page. Do not infer absence from the first 100 rows. If a request fails, a cursor repeats, or you can't finish the listing, the queue observation is incomplete. Even after all pages, no match means only that none was seen during the listing: the queue can change while you look. Keep raw output local; it can contain the owner's input. *Checked read-only 2026-10-28* for the first-page read (queue files unchanged); continuation checked with protocol fixtures, not rehearsed against a live queue.

3. If a nudge waits and nothing runs it, identify the original thread's writer. Ask its owner to check the thread in the owning app. An independent queue reader's `thread/read` cannot establish that the writer is idle or safe to restart. If the owner is unavailable or its status cannot be established, leave it unknown; do not reopen, retry the nudge or restart on the independent view. *Rehearsed 2026-12-10* for the [owner and independent reader distinction](../platforms/codex.md#one-writer-per-thread), not for an installed recovery.
   - **Waiting on approval or user input in the owning app.** Leave the decision to the owner or authorized human. This is a pending turn, not completion or evidence the requested operation ran. *Unverified: the active flags were read in code.*
   - **A running `codex exec` holds it.** An `exec` run holds the thread's writer lock, so a borrow reports an active writer. It is neither unloaded nor necessarily interrupted. Don't count on the run to handle the nudge, or assume it can't: one observed `codex exec resume` run took a queued item and was cut off ([platforms: Codex](../platforms/codex.md#codex-exec) records the version and limits). Wait for the run to finish, then look for what happened in the thread and at the next reconcile. Look for the run with `ps -axo pid,command | grep '[c]odex exec'`. If it exits mid-turn, the thread may be interrupted: the next case. *Unverified. No `exec` run was started for this check. The [daemon connection](../../resources/native/providers/codex/connections.ts) recognises the active writer error. The [wake policy](../../services/bus/src/service/modules/wake/model/policy/codex.ts) logs it.*
   - **Interrupted, confirmed by the owner.** Codex runs no queued input after an interrupted turn until new input starts a turn ([platforms: Codex](../platforms/codex.md#an-interrupted-thread-runs-no-queued-input)). The owner chooses whether to provide new input. An independent reader's projected `interrupted` is not confirmation. *Unverified: needs a real thread.*
   - **Prior managed writer confirmed cleanly exited.** See [same-thread resume after clean exit](operate.md#resume-a-codex-thread-after-confirmed-clean-exit). An independent reader's `notLoaded` is not proof of release. Resume can execute queued input; it is not an inspection.
   - **Held by the desktop** (the thread shows "open in another app" in a second window). Open each thread from one place: the desktop and the daemon both read `~/.codex`, but only one can be a thread's writer.
   - **Held by the daemon, and you want to see it.** Use the already connected owning app's evidence. Do not run `codex resume --remote` or use the desktop's Retry or Fork to probe the lock. Opening the same ID can act on queued input, and forking changes the thread.
   - **Released by the daemon, and the owner wants Local.** Follow [the Desktop checks](#when-desktop-cannot-reopen-a-thread) for the same original.
   - **Resume accepted, same input still queued, writer still held.** Preserve the pending entry and its order. Record its `id`, `clientUserMessageId` if available, and enqueue time privately. Use step 4 to check for a later turn. A turn that ended before enqueue cannot have run that input. Refer the exact writer build and timeline to the runtime owner. A [manual queue start](../platforms/codex.md#the-shared-queue) can run a selected item ahead of other work. Do not use it as a probe. *Checked read-only 2026-12-16 for the retained input. Recovery remains unverified.*

4. Inspect the original thread in the owning Codex app. Match the nudge to a turn using the [queue and turn evidence](#record-a-codex-wake-diagnosis-without-acting) below. A borrow, a missing queue item, a delete result or a writer conflict cannot prove execution. Record the matching turn’s status or error. Confirm the owner’s read separately. If history is missing or ambiguous, record execution as unknown. Do not retry on that evidence.
   - **Model access failed during remote compaction.** Look for the Bus nudge as an input item, a terminal HTTP 400 with `model_not_in_accessible_catalog`, and no tool-call item in that turn. The nudge reached the thread; Codex failed before it called `bus_read` ([platform finding](../platforms/codex.md#the-shared-queue)). Give the Codex runtime owner the failing stage and error code, not the transcript or mail. This error is distinct from a provider safety refusal. *Checked read-only 2026-11-27.*
   - For that confirmed model-catalog error only, with the thread owner's authorization, select a model offered for **this thread on the current account route** in the owning app. Have the same owner read the pending mail. Don't retry the nudge, rejoin, take over the address or change global credentials. *Checked read-only 2026-11-27*: native history showed two successful `bus_read` turns after the authorized model change, not a linked reply or successful compaction on the rejected route.
   - For a credits, access or policy failure, [attribute the failure](#attribute-a-codex-turn-failure) before choosing a recovery.

5. Verify that the original owner read the expected mail. For an independent wake check, let a disposable interactive owner go idle. Have another sender publish one fresh test message asking for a reply. Without prompting or rejoining the owner, confirm the new turn starts with the nudge, its consuming `bus_read` returns the exact message once, and the sender receives the reply linked by `replyTo`. **For the compaction case**, first confirm completed compaction in that owner's native history, before the send. Record the model route and whether compaction was manual or automatic. *Rehearsed 2026-11-27* on a disposable thread in the bundled Codex app-server after manual compaction on an alternate model. Automatic compaction on the originally rejected route remains *Unverified*.

### When a fixed Desktop has mail

*Rehearsed 2026-12-29* on isolated homes. The Bus never borrows a [fixed Desktop original](operate.md#enroll-fixed-desktops). Use a peek from the original to check unread mail without advancing its position.

If several originals on one home go quiet, look for `Codex Desktop admission remains closed for <instance>` in this writer’s log. The warning appears once per closure. With the same login and [helper admission](operate.md#protect-managed-homes-during-account-changes), a later pass can resolve [an interrupted helper](../architecture/delivery.md#codex-threads). Look for `Codex Desktop helper recovery completed for <instance>` and allow the original retry delay. Check each receipt separately.

If the home stays closed or the account may have changed, preserve the journal, routes and pending inputs. Give the installation operator the instance, time and last known login continuity for [fixed home inspection](../architecture/interfaces.md#private-station-dispatch). Never change accounts or replay a nudge to test recovery. *Rehearsed 2027-01-02* with disposable homes. Signed-in recovery remains *Unverified* for this automatic path.

For a `desktop-holder` timeout, check the time of the warning and the next
visit to that address. The logged delay tells you when a retry becomes
eligible. A long delivery pass can reach the address later. A holder
timeout occurs before a new queue add. Leave the original publication
in place and check any earlier accepted input separately.
*Checked read-only 2027-01-01* during a signed-in wake that recovered
on the same writer.

1. Confirm the current grant against the exact join, session and home. Recheck `desktop-holder` using the enrollment procedure. Missing evidence, an edited route file, a renewed join or an unavailable manager can defer posting. Keep the local journal and seed intact.
2. Look for `Desktop queue accepted a nudge for <address>`. This shows acceptance only. If the line includes `nudgeRef`, [compare the input with an existing owner event](#record-a-codex-wake-diagnosis-without-acting). An interrupted original may hold the notification until its owner chooses to continue. If the original stopped after pickup, the same notification can be spent while the message remains unread. A later notification can wait in the queue until voluntary activity. Never start, remove or repost an item to test that theory.
3. Look for `Desktop queue still lists the accepted nudge for <address>`. Record the time separately from acceptance. The original queue listed that exact item at this check. A holder may have released the thread, or Stop may have left it loaded. Record a release only with independent evidence from the original owner. Silence leaves queue status unknown. Preserve the pending item and let the owner decide when to continue. *Rehearsed 2027-01-02* with disposable queue fixtures. Installed Desktop observation remains *Unverified*.
4. Check the original's own receipt against the intended message ID and read position. If a reply was lost, repeat that owner's identical keyed read. A working sibling establishes only its own route. If the holder changed, settle the old input with its owner before approving a replacement.

### When the default home is paused

For `Codex instance paused` or `Codex instance status could not be confirmed`, repeat the read-only [status check](operate.md#enroll-fixed-desktops) for the enrolled default home. *Checked read-only 2026-12-29* on the installed manager. A pending switch also reports a pause. Ask the instance manager owner to reconcile an unexpected pause or an uncertain result. Keep the enrollment intact.

If a nudge already reached the queue, it may run while the borrow waits. Check the [original queue, turn and receipt](#record-a-codex-wake-diagnosis-without-acting) before taking action. Let normal dispatch retry when the pause clears. Leave a stopped original for its owner. *Rehearsed 2026-12-29* with disposable homes and a simulated pause.

### When the listener check defers a wake

Use this for an installation with [`codexOwnerInstance`](../architecture/interfaces.md#configuration-and-environment). *Rehearsed 2026-12-27* with a disposable writer, native clients and a stand-in for the manager's comparison. Repair of a signed-in installation remains *Unverified*.

1. Keep manual access available. In the existing log, distinguish a refused add from a deferred borrow after a confirmed post. Check the [original queue, turn and receipt separately](#record-a-codex-wake-diagnosis-without-acting). A waiting nudge or saved recovery can run later. Do not repost it, clear the queue or change the login.
2. Confirm the local manager is installed with `test -x "$HOME/.local/bin/codex-instance-manager"`. Compare the writer's startup selection privately with the runtime owner's assignment. An executable alone does not prove support. A listener mismatch concerns that listener. A different holder leaves that holder's login unknown. If the check could not confirm either, include the time and safe reason in the handoff.
3. Have the runtime owner verify the original instance, current writer and pending recovery. Preserve an active writer. Correct a confirmed stale selection with that owner. Never remove the setting to bypass a deferral. When evidence is consistent again, let the next [eligible pass](../architecture/delivery.md#checking-the-codex-listener) reconcile existing input.
4. Confirm the original owner can consume the expected mail and a retry with the same read ID returns the original batch. Use the existing receipt if available. An accepted add, a completed turn and a consuming read are three different observations.

### When a Codex home is held

For the [private switch control](../architecture/interfaces.md#configuration-and-environment) only. *Rehearsed 2026-12-28* on a disposable writer with a simulated native peer and terminal evidence. Signed-in Desktop recovery remains *Unverified*.

1. Keep the original instance, generation and attempt. Preserve independent launch exclusion. Ask the owner for the original key if missing. Do not change the login, recreate the journal, remove the setting or run a second writer.
2. Use the enrolled writer’s existing socket. With `root` set to its private `codex-switch` directory and `status` containing the original three identifiers and `"action":"status"` as JSON, run `curl --unix-socket "$root/control.sock" --json "$status" http://localhost/switch`. Verify the echoed canonical key. A historical `released` answers the old request only. Reconcile the named successor with CIM before further action.
3. For `draining`, have the original controller repeat the identical hold after cleanup. For `unknown`, missing evidence or unavailable control, keep native dispatch closed. If either `caseId` or `cohortId` is absent, preserve the original journal and ask the installation owner to identify the outstanding effect. A prior unresolved removal, resume, comparison or conflicting identity needs independent resolution.
4. If both identifiers are present, have CIM confirm continuous exclusion and retirement of the original participants. The controller can repeat the original hold with the [current case, cohort and a fresh challenge](../architecture/interfaces.md#configuration-and-environment). Keep the challenge private. Preserve the lock file if a reader is still alive. Let it exit and recheck the same status before another attempt. If the response is lost, check that status even if CIM already consumed its grant. Never replay a grant or resubmit an unanswered add. A missing queue match keeps the home closed. *Rehearsed 2026-12-28* with disposable writers and a simulated supervisor.
5. For `held`, recover the same receipt and full `pending` array. Compare each saved queue ID, client ID and digest before any successor resumes a thread. Have CIM verify the executor and each retained input under exclusion. Preserve all IDs. Only after terminal verification may it publish the final immutable proof and submit the matching release. If a reply is lost, check status before any further action.
6. Verify mailbox delivery separately with the original owner's consuming read and keyed replay. Manual reads remain available throughout the hold.

### Record a Codex wake diagnosis without acting

Start here for a read-only diagnosis; do not start the parent recovery procedure or its verification. Do not publish a test message, call `bus_read`, resume the thread, submit input, send a nudge, restart a process or change accounts. Record the host, address, exact original thread and the source and time of each observation privately; share only the findings and safe error categories.

1. Read the existing Bus wake log for the address and use an existing queue capture if available. For a [fixed Desktop](#when-a-fixed-desktop-has-mail), the writer’s exact listing notice establishes queue presence at the time of that check even without a separate capture. On an already initialized, authorized connection you can read the queue with `thread/queue/list`, following its cursors. Do not start the helper from the recovery steps for this passive check; without a notice, capture or connection, the queue is unknown. Use the exact thread ID, not an address, pane title or similar transcript. Expect only a queue and attempt observation, not an execution result. *Checked with the queue fixtures cited above.*

2. Use an already identified owner's native status or existing turn event. A Bus holding or a matching Rex pane helps locate the thread but does not bind the answering process to its writer. If the operator already has the writer's authorized and initialized app-server connection, `thread/read` with `includeTurns: false` is a single status read. Do not initialize a fresh connection, attach, load a thread or automate TUI Close.

   Match a queue entry to a turn only when the evidence identifies both uniquely on the original thread. Compare the exact input, enqueue time and turn start. Match `clientUserMessageId` to `userMessage.clientId` when available. The [queue entry’s `id` is absent from the turn](../platforms/codex.md#the-shared-queue), and the turn item’s `id` can change in history. Two identical entries can share a client ID. If another entry or turn could fit, or evidence conflicts, report the observed turn separately and leave the entry’s execution unknown.

   If the ordinary wake attempt or fixed Desktop acceptance line contains `nudgeRef`, use the reference from the specific add under review. Compare it with one [original user item](../platforms/codex.md#the-shared-queue) the verified owner already has. Supply up to 16 KiB of UTF-8 JSON on standard input in either form.

   - A live `item/started` or `item/completed` notification.
   - One unchanged `event_msg` line from the original’s paginated history, with an `item_completed` payload for a `UserMessage`. A legacy `user_message` line alone cannot establish the thread and turn.

   Keep the reference, IDs and record local. Do not gather a transcript, open the running journal or reconstruct a notification. The command reads only standard input.

   ```sh
   bun --no-env-file scripts/inspect-codex-wake.ts --owner --thread "$thread_id" --turn "$turn_id" \
     --match "$nudge_ref" < "$item_record"
   ```

   Expect `nudgeInput: "matched"` for the same thread, client ID and exact plain text on the specified turn. The operator establishes the record’s origin. The command checks the turn ID separately because the [reference](../architecture/delivery.md#what-it-does) omits it. Count all observations of the same item once. A match alone cannot establish which process started the turn, how it ended or whether the owner read mail. Treat `unverified`, missing evidence and a second plausible match as unknown. *Rehearsed 2026-12-31 with disposable owners.*

   For a unique match, record the turn ID and select its existing `turn/completed` notification if available. Do not request whole transcripts or poll status. If Desktop doesn't expose the observation, leave its status unknown. *Checked with the owner/independent reader and recorded-turn fixtures; unverified for arbitrary Desktop access.*

3. When those native JSON records are available, run this from the source checkout. Use `--owner` only when you established the answering writer for that thread. For an independent reader, omit the flag. For a fixture use `--synthetic`; do not use its result as incident evidence.

   ```sh
   bun --no-env-file scripts/inspect-codex-wake.ts --thread "$thread_id" --owner < "$status_record"
   bun --no-env-file scripts/inspect-codex-wake.ts --thread "$thread_id" --owner --turn "$turn_id" < "$terminal_record"
   ```

   The parser makes no connection and prints only fixed observation categories. It refuses to promote another thread, an independent status, a missing or unsupported record, or the wrong turn to execution evidence. A typed limit response means **limit reported**, not verified quota on the intended route. *Checked with source-shaped synthetic native records, including a simulated limit; no provider request or installed recovery was exercised.*

4. Record the observations separately using the table. In particular, do not fill in a missing writer or route from another field. *Unverified as a combined installed procedure.*

| Record separately | Evidence needed |
| --- | --- |
| **Queue:** seen, not seen, incomplete, or unknown | A matching item is positive evidence even on an incomplete listing. Use an item ID if available. If not seen, say whether all pages were checked; no match in a completed listing still says nothing about execution |
| **Writer:** identified, held by an unidentified writer, or unknown | A writer conflict records that Codex reported the thread held at that time, not which process holds it or what it is doing. A Rex pane's process or program status can help locate the owner, not establish native thread status |
| **Writer's runtime:** running, waiting, interrupted, locally runnable, or unknown | Use the identified owner's current status. Confirm interruption from that owner or an explicit matching recorded abort, such as `turn_aborted` with reason `budget_limited`; an independent read can project `interrupted` from an unfinished turn. Locally runnable means the owner is idle, is known to take queued direct input and is not interrupted; it does not promise a turn, provider access or available quota |
| **Nudge turn:** started, completed, failed, interrupted, or unknown | Record the matching turn ID and the status of that turn. If two queue entries could explain the same turn, leave the individual entries’ execution unknown |
| **How the queued turn started** | If the turn records `queue`, report **queue-triggered, initiator unknown** unless independent evidence identifies [explicit start or idle dispatch](../platforms/codex.md#the-shared-queue). For example, match a successful `thread/queue/start` result to that item and turn. Record the owner's account of whether they opened the thread and any recovery actions separately. |
| **Bus mail:** received or unconfirmed | The rightful owner's read result or a linked reply for the expected mail. Even a completed nudge turn is not enough |
| **Last observed managed selection:** match, mismatch, or unknown | Use an existing runtime-owner observation tying the identified writer’s login and workspace to the intended selection at the same time. Preserve its timestamp. A separate listener check covers only that listener. A saved selection or [stable process ID](../platforms/codex.md#the-daemon) cannot predict the next request’s login. If evidence is missing, leave it unknown. Do not connect, refresh the app list or call `account/read` to fill the gap |
| **Turn failure:** provider safety refusal, model access error, verified quota on the intended route, wrong route, or unknown | Use the matched turn's terminal cause and evidence for the route that served it, as in [attribution](#attribute-a-codex-turn-failure). The writer's cached selection does not establish provider access or the route of a past turn. A failure during compaction is not itself a diagnosis |

For a held, responsive writer, leave it alone; let the owner decide any waiting or interrupted turn. If a bounded read from the known writer timed out, hand that connectivity observation to its runtime owner. It does not show the writer died or released its lock. If Desktop is inaccessible, ask its owner for existing scoped evidence, without opening or invoking the thread. For example, if a complete listing did not show the nudge and the only status is an independent reader's `notLoaded`, record **queue not seen, writer unknown, turn unknown**.

Hand off an observed mismatch in the writer's cached selection to the runtime owner with its time; do not treat a past observation as a current repair decision. Hand off verified quota on the intended route to the quota owner. If a matching turn reports a credits error but its serving route can't be verified, record the failed turn and leave the cause unknown. Preserve a provider safety or policy refusal even if a route mismatch was separately corrected. Do not retry or redirect the refused request, change model or account to get it through, or ask another executor to run it. None of these observations authorizes process termination.

### When Desktop cannot reopen a thread

1. Identify the original thread ID, machine and project connection (Local or SSH). On that Mac, inspect the live file handles on just that thread's writer lock.

   ```sh
   thread_id='<original thread id>'
   lsof -nP -- "$HOME/.codex/thread-writer-locks/$thread_id.lock"
   ```

   Match the PID to the app-server identified by the runtime owner. A file left on disk cannot establish a current writer. An open descriptor is a lead. Corroborate it with the matching owner and time of the writer conflict. If access or attribution is incomplete, leave the writer unknown. *Checked read-only 2026-12-16.*

   Verify the launch method separately. Even a binary from the managed package can run as an independently launched app-server. If the managed process record and the live socket owner differ, preserve both observations for the runtime owner. The [managed daemon procedure](operate.md#the-codex-daemon-file-limit-and-restarts) requires a verified managed writer. *Checked read-only 2026-12-16.*

2. Compare the existing wake log with that writer's timeline. A queue post can wake the current writer. A resident listing skipped the resume. An active-writer refusal left the thread with its holder. For an accepted resume, check the last turn end, subsequent input and last subscriber separately. A [borrow's release delay](../architecture/delivery.md#codex-threads) begins only once both work and subscriptions have ended. A thread already resident can have a different delay. A live SSH proxy alone cannot attribute any thread to its client. *Checked read-only 2026-12-16.*

   If Desktop previously opened the original, look for its `thread/unsubscribe` reply and listener teardown **before** the daemon resume. Then compare the daemon's turn end and listener teardown with the current writer. If the writer is free, the handoff is complete even when the original is in the background. Leave it available until the owner needs it. [Observed on four originals](../platforms/codex.md#across-machines-ssh-projects). *Checked read-only 2026-12-16.*

   When the wake log says `daemon listed thread, resume deferred`, count additional turns on that writer. A new nudge can run as the next turn before the daemon goes idle. Compare the last completion with listener teardown. [One accepted resume covered two turns](../platforms/codex.md#across-machines-ssh-projects). *Checked read-only 2026-12-16.*

3. If a subscriber holds the thread, use the **subscribing client's** evidence. A failed view in a second client has no demonstrated subscription to release. Only the owning connection can unsubscribe itself for that ID. Let the owner finish pending work and release its view. If that client offers no selective control, ask its owner to coordinate a release window. Do not discard a turn, delete a lock, disconnect a shared proxy or restart a daemon to test the diagnosis. After the [idle delay](../platforms/codex.md#how-long-a-thread-stays-loaded), verify release and the owner's successful access to the **same original**. *Rehearsed 2026-12-16 on disposable app-servers. Selective release from Desktop's UI remains unverified.*

   If existing logs repeatedly show `dropping message for disconnected connection` during fresh activity, preserve the process, connection number and times. Check for [unfinished subscription cleanup](../platforms/codex.md#how-long-a-thread-stays-loaded) with the runtime owner. Timing can suggest a relationship. It cannot identify the device or establish that a particular message was dropped. *Checked read-only 2026-12-16.*

4. If the Bus reports `Codex resume outcome unknown after forced disconnect`, its own connection ended. The remote request could still have run. The deliverer skips that thread for the rest of its lifetime. On the ordinary route, a later `Restored one borrow slot` applies only to other threads. When all four slots remain occupied, further borrows stop while queue posts continue. Preserve the first timeout and subsequent owner observations for [daemon diagnosis](#the-codex-daemon-is-wedged). A restart would lose the reservation history. *Rehearsed 2026-12-31 with simulated missing replies and confirmed handbacks.*

5. If the owner wants Local, confirm the prior writer's thread shutdown and check the writer again immediately before opening. Check the last completed turn, existing goals and every [queue page](#a-codex-thread-isnt-woken). A Local list showing `notLoaded` cannot establish release. Opening can run queued work. If a writer, unfinished turn or queued input remains, or a check is inconclusive, stop and coordinate with the owner. *Checked read-only 2026-12-16.*

6. With the owner's authorization, open that original once from its Local project. Stop on a conflict, recovery prompt or lost reply. Verify that Desktop attached the original history and is now the sole writer. Check that the thread is idle with the same last turn, unchanged goals and an empty queue before moving to another original. The [live Local check](../platforms/codex.md#across-machines-ssh-projects) confirmed this sequence. *Unverified as a disposable Desktop rehearsal.*

### Why a thread isn't borrowed

The [wake policy](../../services/bus/src/service/modules/wake/model/policy/codex.ts) logs `Not borrowing …: <reason>` once per run of joins, then again if the reason changes or an eligible attempt intervenes. [Delivery rule 9](../architecture/delivery.md#rules) says why each exists. The bus still posts or finds the nudge before it checks eligibility. Borrow ineligibility doesn't tell you whether the nudge is still queued or has run in another writer. *Unverified. The reasons in this table come from the [rollout reader](../../resources/native/providers/codex/rollout.ts).*

| Reason (start of the text) | What to do |
| --- | --- |
| `its approval policy is "<policy>"` | Start the thread with approval policy `never` ([launch agents](launch-agents.md#start-a-codex-thread-the-bus-can-wake)) |
| `its collaboration mode is …` | Switch the thread back to Default mode |
| `a client registered tools for it` | None: the thread is run by its client |
| `its permission profile "<id>" comes from the owner's config`, `it denies paths that …`, or `its sandbox lists specific paths (the older workspace-write setting)` | Start the thread with full access or a built-in profile with no denials |
| `its rollout has no settings snapshot of its own`, `its rollout has no settings record`, or `it hasn't run a turn since it was forked` | Run a turn in the thread |
| `its last turn was interrupted` | Give the thread new input |
| `its rollout doesn't start with a session record`, `its permission profile is of a kind this version doesn't know`, or `its history is kept as …` | Codex's format has changed: see [upgrade](upgrade.md) |
| `Codex reports no rollout file for it` | The thread has not been saved: it is new, or ran with `--ephemeral` |
| `its rollout can't be read (…)` or `took longer than 5s to read` | Check the file under `~/.codex/sessions/`. The text names only the kind of error |

### Why a wake fails

`Codex wake step failed for <address>: <method>: <reason>. Next attempt in <delay>.` If the queue add returned or a matching nudge was listed before the failure, the line says so. If the add timed out, its effect is unknown. For `desktop-holder`, the first retry is eligible after one poll (15 s). Other failures on this line start at 30 s. The delay doubles up to 5 minutes. The bus does not acknowledge mail here. Do not use this delay to retry a failed native turn. *Unverified on an installed service. The [native provider](../../resources/native/providers/codex/connections.ts) reports queue and daemon failures. The [wake policy](../../services/bus/src/service/modules/wake/model/policy/codex.ts) sets the nudge deadline, logs the outcome and schedules retries.*

| Method and reason | Means | What to do |
| --- | --- | --- |
| `desktop-holder` refusal or timeout | The manager could not confirm the fixed Desktop holder. The writer issued no new queue add. Earlier input can still run | [Check the fixed Desktop grant and holder](#when-a-fixed-desktop-has-mail) |
| `thread/resume: no answer within 15s`, `borrow: no answer within 25s`, or `Codex borrow deferred … not tried (…)` | A reply was not observed by the deadline, or a borrow was deferred. Check for an earlier timeout, a pending resume for the same thread or the outstanding request limit. Neither proves that the writer exited or that the request had no effect | [Diagnose the daemon](#the-codex-daemon-is-wedged); do not retry or restart on this evidence |
| `connect: the daemon refused the connection`, or `the control socket refused a connection (<code>)` | A connection failed; the writer's state and ownership can still be unknown | Read the existing daemon log and hand off to the runtime owner. Do not treat refusal as proof of release |
| `app-server daemon start: exited with <n>: …`, or `no answer within 10s` | The start did not report success; another starter or an in-flight start is not ruled out | Preserve the error and check process identity. Do not run another start on an unknown outcome |
| `connect: cannot verify CODEX_HOME as ~/.codex` | The writer could not resolve its default home or its launch environment selected another home | Check the writer account’s existing directory and the service’s `CODEX_HOME`. Correct the launch environment and restart the writer through the normal service procedure. Manual reads remain available |
| `initialize: could not verify the Codex home` | The helper or daemon failed to confirm the writer’s home. A nudge may already be queued | Check the [configured home](../architecture/interfaces.md#configuration-and-environment) and the running daemon with its owner. Preserve any existing nudge |
| `app-server: …`, or `initialize: …` | The Codex CLI named by `serve --codex` (by default the one printed by `agent-bus codex-path`) won't start | Check that the file exists and runs ([install](install.md)) |
| `thread/queue/list: …` or `thread/queue/add: …` with "no rollout found" or "session is archived" | The thread id is unknown on this machine, or the thread is archived | Check the id; a thread belongs to the machine whose `~/.codex` holds it |
| `queue nudge: no answer within 6s`, or `the listing didn't end after … pages` | `serve`'s own app-server was slow, or the queue is unusually long | Watch whether it repeats |

## The Codex daemon is wedged

An unresponsive daemon can still accept a connection. The timed-out borrow backs off and the cycle skips remaining borrows ([delivery](../architecture/delivery.md#for-codex-threads)). A lost reply does not show that the request failed, the writer exited, or its lock was released.

1. Read the log for `no answer within 15s` and `Codex borrow deferred`; distinguish the request without a reply from the skipped ones.

   ```sh
   grep -E 'no answer within|not tried|daemon listed thread' ~/.agent-bus/agent-bus.log | tail -n 10
   ```

   Expect none while the daemon is healthy. *Checked read-only 2026-10-28* for that; the wording during a wedge is *Unverified* (read in code).

2. Check the process identity and existing daemon log. A process or socket listing is not proof of clean exit or released ownership.

   ```sh
   ps -axo pid,lstart,command | grep '[a]pp-server'
   tail -n 20 ~/.codex/app-server-control/app-server.log
   ```

   *Checked read-only 2026-10-28.*

3. Record the unresolved outcome and hand it to the runtime owner. Do not send another resume, start or stop, signal a process, or remove a lock based on a timeout. A later accepted borrow is still not turn or mail receipt. For an independently confirmed clean exit, see [same-thread resume](operate.md#resume-a-codex-thread-after-confirmed-clean-exit). Separately authorized [disruptive maintenance](operate.md#the-codex-daemon-file-limit-and-restarts) is not targeted recovery. *Unverified as an installed recovery procedure.*

### Attribute a Codex turn failure

For repeated reminders, match the existing nudge records to distinct turn IDs. Check whether each turn failed before calling a tool and whether a later owner read advanced the mailbox. Several [usage-limit failures](../platforms/codex.md#persisted-status-events) can precede one successful read of the same mail.

Count distinct message IDs in the complete `messages` list. Use the receipt’s `from` and `through` to check the cursor range. If `replayed` is true, use `readId` to match the original batch and count it only once. A peek alone leaves the mail unread. If the output is clipped and no complete copy is available, mark the count unknown. Leave pending inputs intact. *Checked read-only 2026-12-19.*

**Codex asks for sign-in again.** Record the time and original thread privately. A healthy station, empty queue and released lock tell you neither [which nudge ran](#record-a-codex-wake-diagnosis-without-acting) nor whether the owner read the mail. Honor any user Stop or policy refusal. Ask the account owner privately to check the affected client. If prompted, the owner can sign back in to the same account and workspace. Leave a different or uncertain login untouched.

Keep the original exchange. Do not resend the request, submit another input or start a replacement session. For an authorized check, use the original owner's receipt or [recover the read](#before-diagnosing-a-missed-wake) before any fresh read. Only that owner reads pending mail. Verify the exact message ID. Repeating the same `readId` in the same run of joins should return the same batch and cursor range with just one advance. If a reply was requested, check for a single reply linked by `replyTo` to the original ID. Mark missing evidence unverified. *Unverified as a live procedure.*

Attribute the cause separately from confirming execution. Use the owning runtime's turn error and authoritative account/workspace evidence for the route that served that turn. Compare it with the owner-confirmed intended route. The desktop login, thread name, process age and the wording of a credits error are not that comparison. Keep credentials, raw responses and transcripts out of logs and reports.

| Evidence | What to conclude and do |
| --- | --- |
| The serving account or workspace is confirmed to differ from the intended one | Wrong route. Address that mismatch with the runtime owner. If the daemon is confirmed to be using an earlier login, see [the earlier login](#borrowed-turns-run-as-an-earlier-user) |
| The serving route is confirmed correct and its quota exhaustion is confirmed | Genuine quota exhaustion on that route. Route the issue to the quota owner; it is not a reason to restart the daemon or change identity |
| The native turn reports an authoritative policy refusal | Honor it. There is no eligible writer repair for the refused request. Do not repeat or redirect it, change permissions or routes to get it through, or ask a different executor to run it |
| The serving route or the cause cannot be verified | Unknown cause. Record only what is confirmed, including any execution evidence; don't infer a wrong route or quota exhaustion from a credits error alone |

*Unverified as a live procedure; the earlier-login example below is the platform observation.*

### Borrowed turns run as an earlier user

The daemon was observed keeping its earlier login after a login change ([platforms: Codex](../platforms/codex.md#the-daemon)). Its reported identity, not the "out of credits" error, established the mismatch. Hand off a verified mismatch to the runtime owner. A login change or confirmed mismatch does not grant permission to restart a running or unknown writer. See [same-thread resume after confirmed clean exit](operate.md#resume-a-codex-thread-after-confirmed-clean-exit) for a qualifying stopped target. *Unverified as an installed recovery procedure.*

## Held by another session

The refusal reads `<address> is held by another session (runtime …; on …; joined …; note …; last call …; …) …` and ends with the holder's join id ([messaging](../architecture/messaging.md#rules), rules 3 and 4).

1. Read the facts. A recent `last call`, or a wait open now, means the holder is alive: don't take it over.

2. The usual fix is another address, specific to the new session. A Codex thread also passes `--codex-thread "$CODEX_THREAD_ID"` ([launch agents](launch-agents.md#start-a-codex-thread-the-bus-can-wake)).

   ```sh
   agent-bus join --address <a new address> --runtime <claude|codex|other>
   ```

   *Rehearsed 2026-10-28* for the refusal with those facts and the join id.

3. Take the address over only if the holder has ended **and the human says to**. Use the join id from the latest refusal: it changes each time the holder joins.

   ```sh
   agent-bus join --address <address> --runtime <runtime> --takeover <holder's join id>
   ```

   Unread mail carries over, and the former holder is refused from then on ("belongs to another session"). In the ledger mailbox, takeover from either machine inherits the same acknowledged position. *Checked on disposable ledgers; paired installed rehearsal is unverified.*

4. After `/clear` or a fork, Claude Code has a new session id and the old address is still held by the old one. Join a new address; don't take over.

5. Verify.

   ```sh
   agent-bus peers
   ```

   Expect the address listed once. *Rehearsed 2026-10-28.*

## An entry cannot be decoded

Tell the human the named commit `t` and preserve the ledger and cursors for investigation. The commit is a starting point, not a repair procedure: saved peers or history queries need not locate every damaged entry, including a superseded malformed presence. A read fails without advancing its cursor, even when a limit would have returned earlier mail. An unreadable presence anywhere in the complete presence history blocks ownership-dependent operations, even if a later presence supersedes it. An unreadable presence or address command also fails `bus_activity`, the activity that peers and orientation members show, and every ambient wake, for every address, until it is repaired: that mail stays unread and moves no cursor. Past an unreadable address command, mail that reaches an address directly or by pierce needs no standing, so it still wakes the address, even beside unread ambient mail. An unreadable presence fails the whole wake, since finding the addresses a session owns reads presence. After a repair, any `bus_activity` request that returned `UNKNOWN` is sent again with a new `operation`; no rejoin is needed. Rejoining, replaying or restarting does not repair persistent damaged history. Schema-valid wrong values are not detected by this check. No general repair procedure has been qualified; do not move a cursor or rewrite history as an automatic response. *Unverified: no repair procedure is established.*

What follows a refusal: the first live one comes here. A bus maintainer establishes whether it was a fault in one response or damage stored in the ledger, and finds a source for the original entry independent of the damaged store before proposing any repair. Appending a corrected copy is not a repair, because history is read by position: a repaired takeover appended after a later valid leave would make the departed owner current again. Confirmed stored damage starts a separately qualified procedure that restores the entry at its original position. A concrete need to keep delivering while damage stays unresolved starts the larger design of cursors that can pass unreadable entries and of unknown ownership. Until one of those exists, the refusal is a known limit, and nothing here authorizes rewriting live history.

## A cursor is ahead of the ledger

This procedure is for a retained file-based release. For the current ledger mailbox, preserve the ledger and the source files, and investigate unavailable history or a refused import before any owner restarts the holding. Do not edit a legacy cursor to change the running Bus position.

A read fails with `Cursor t=<n> is ahead of agent-bus:main (t=<m>): the ledger was restored from an earlier copy, or the cursor was edited. A plain rejoin keeps this cursor; a rejoin with replay restarts it at 0, delivering all the address's past mail again.`, and `serve`'s log has `Not waking <address> this pass: Cursor …` for a Claude address. Cursors are kept per incarnation of the ledger ([messaging](../architecture/messaging.md#rules), rule 11), so a plain replacement starts every address over, and this error shows only when the ledger went back in its own history (restored from an earlier copy) or a cursor file was edited. An agent that meets it tells the human and doesn't rejoin: a plain rejoin changes nothing, and a rejoin with `replay` re-delivers every message ever sent to the address, which is the human's choice.

1. **Locate the exact cursor.** Set `active_cursor_dir` to the exact current `<first commit id>.v2` directory recorded for this installation and ledger. Use the approved Bun executable, not a wildcard across ledgers or archived generations:

   ```sh
   cursor_name=$("$approved_bun" --no-env-file -e \
     'console.log(Bun.CryptoHasher.hash("sha256", Buffer.from(process.argv[1], "utf16le"), "hex") + ".json")' \
     "$address")
   cursor_file="$active_cursor_dir/$cursor_name"
   cat "$cursor_file"
   ```

   Expect a JSON object with this exact `address` and `cursor` equal to the `n` in the message. Refuse an unexpected address; do not read or clear it through a legacy filename. Keep state contents private. *Unverified with installed exact-format state.*

2. Choose with the human what the address should see.
   - **Start at the present** (existing unread mail will not be delivered): with the owned `serve` disabled and stopped, move only the verified exact cursor file to an empty private backup directory named by `backup`. Restart the same exact-format `serve`, then have the owner rejoin. The read says the address "has not joined the bus" until the rejoin, which sets the cursor to the ledger's end. *Unverified with installed exact-format state.*

     ```sh
     mv "$cursor_file" "$backup/"
     ```

   - **Read everything again** (every message ever sent to the address, including mail already read): the owner rejoins with `replay`, which sets the cursor to 0. *Rehearsed 2026-10-28.*

     ```sh
     agent-bus join --address <address> --runtime <runtime> --replay
     ```

   A plain rejoin does not reset an existing cursor. *Rehearsed 2026-10-28 with the previous file format.*

3. Verify: the owner's `bus_read` returns and the `Not waking` warnings stop. *Unverified for the exact-format repair.*

## The oldest unread mail does not fit

A read or wait that refuses its oldest commit group has not advanced the cursor. Lowering the limit, reading history, replaying or joining under a different address does not consume that group. The new write bounds prevent this particular byte-limit refusal for mail from upgraded writers, but do not change older or externally written groups.

1. Preserve the original holding and cursor. Ask the operator to establish whether the same authorized holder has access to a compatible reader whose budget fits the whole group. An explicit native limit may be raised when the same native session already owns the address; do not borrow hosted session credentials, move ownership or bypass the bridge's authority.
2. Only with such a reader, have the holder read normally and verify it received the whole group before checking later unread mail. A lost response is not evidence of consumption by the caller; inspect history without treating it as acknowledgement.
3. There is no supported in-bridge way to page, skip or acknowledge a too-large historical group. If no authorized reader can fit it, record the address as blocked and preserve its state for reviewed recovery. Do not reset its cursor or substitute a new inbox.

*Hosted read/wait refusal and non-consumption, plus a same-session larger native read, are covered by disposable fixtures. No installed hosted recovery is qualified.*

## Cursor format transition refused

Follow the [deployment gate](deploy-transitions.md#change-the-cursor-format). Keep the owned writer disabled and stopped; preserve both directories, recognizable interrupted files, and any archived generations. Do not fall back to an older launcher against retained files or pick a cursor from the numerical maximum, minimum or preserved filename casing. An old aliased file cannot tell which address moved it. Use `cursor_cli` as defined in the deployment gate. These operator recovery steps are *Unverified on an installed service*.

1. **Check the phase.** For a legacy import refusal, run `cursor_cli --action check` and retain the outcome privately. Expect a named legacy file and its first refusal (ambiguous, unattributed, damaged or ahead of the ledger), or a count and first holder when currently held local positions are missing. The holder diagnostic identifies the exact file and, where representable, its prior legacy filename. Inspect only the named incarnation. A query failure is not proof that its history was empty. Finder's `.DS_Store` and verified AppleDouble sidecars are not cursor positions and may coexist with them; a genuine `._` address remains a real cursor.

2. **Decide with the human, before moving anything.** Independently establish exact positions for affected current holders or hold the installation for reviewed repair. Isolation is only an option for a file whose removal leaves no currently held local address without an attributable position. If the human approves, with the bus still stopped set `legacy_file` to that one file in the current incarnation and `backup` to a new empty private backup directory outside the active cursor directory. Never move a whole generation or a marker as a repair for one address.

   There is one pre-migration exception for an existing recovery in progress: if *no exact generation or pending export has been published*, the recorded previous legacy writer is still authoritative. For a verified unaliased address whose file was already moved by an approved repair, or whose existing cursor is independently known to be ahead, the human can have that same approved legacy job and owner finish the older recovery before migration. Keep the cursor evidence; the owner's ordinary `bus_join` recreates a deliberately moved-aside position at head, while `bus_join` with `replay: true` explicitly restarts a verified address's history. Both may skip or repeat mail, so do not use this exception for an ambiguous file, unknown absence, or after any exact generation was published. Once the old repair is verified, hold the legacy writer again and rerun the stopped `check` and `migrate` steps. Do not use this exception as a rollback after activation.

   ```sh
   mv "$legacy_file" "$backup/"
   cursor_cli --action check
   cursor_cli --action migrate
   ```

   Expected: the uncertain file remains preserved outside active state, and only the remaining attributable values migrate. If a held local position is missing, stop: isolation cannot authorize a start at head or replay. No unaffected cursor is reset. The ledger and `bus_history` remain available for investigation. For a refused downgrade, keep exact state and repair forward; isolating an exact cursor to force a downgrade is not lossless rollback.

3. **For an interrupted downgrade, choose whether to finish or return to the exact writer.** Keep `serve` disabled and stopped. Before changing binding, `cursor_cli --action export` can resume a provable export. If that is no longer possible or desired, while the exact generation is still active run:

   ```sh
   cursor_cli --action abort-export
   cursor_cli --action check
   ```

   Expected: both report `state: "exact"` and the same original generation. An abort verifies the unchanged exact files and original legacy state, parks any untouched projected legacy directory in the reported `parked` sibling, restores the original legacy directory, and clears the hold last. Keep parked directories as private recovery evidence; they are not active state or trash. A crash during abort can be retried with the same command. A divergent source, divergent output, or a completed export with already-retired exact state refuses the abort; preserve the evidence and keep the job stopped. Rebind or verify the same approved exact binary before enabling the job. No replay, import from old files or position reset occurs.

4. **If export refused without changing the active exact state, resume only the exact writer.** Recheck while held. If `check` still confirms the same exact generation, the files are unchanged and no export is pending, verify or held-bind the known exact package, then enable and start it. An ineligible projection is not corruption of the exact cursor. A long address, historical alias or witnessless position can make rollback unavailable. A first join can stage a cursor and remain unconfirmed while its provider write is still in flight. Do not infer from missing history that the cursor is disposable, or retry/replay a join to repair an export. Keep the exact state. If `check` refuses an interrupted export, use step 3 instead.

5. **If export completed but the legacy binding failed, recover forward while still held.** Establish which launcher is now selected; a failed bind may have changed it. If the legacy job has not resumed, inspect the layout without writing:

   ```sh
   cursor_cli --action check
   ```

   Continue only when this reports `state: "legacy"` for the export's recorded installation and incarnation. If it refuses or reports exact state, keep the writer held and select recovery for that phase instead. Running export against an active exact generation would start a new export, not verify the completed one. With that phase confirmed, verify the completed export receipt:

   ```sh
   cursor_cli --action export
   ```

   Stop if it refuses or does not report `state: "exported"` for the same installation, incarnation and generation as the recorded export. Only after this proves the completed projection is unchanged, migrate those current positions, not the archived exact files:

   ```sh
   cursor_cli --action migrate && cursor_cli --action check
   ```

   Both commands must succeed and report the same **new** exact generation. Held-bind and verify the exact package even if its launcher appeared unchanged, then enable and start the owned job. If the legacy writer did run, hold it again and use ordinary stopped migration from its latest positions; the old export receipt is not current evidence.

6. **If retained legacy state changed after migration, preserve the exact generation.** The startup and check refusal prevents treating uncertain legacy activity as harmless. Restore the original legacy files and any original receipt only from authenticated, same-generation retained bytes, after ruling out an advanced legacy writer. Then run `check` while held and verify the intended exact binding before resuming. Do not edit the manifest digest, restore an empty directory as a reset or choose a new baseline by guesswork. If original bytes or genuine legacy activity cannot be reconciled, keep the job held for reviewed repair. A concise serve refusal does not disable launchd's KeepAlive; hold the job explicitly rather than letting it retry.

## First bootstrap is unconfirmed

Keep the owned `serve` job held and preserve the installation identity,
configuration and all bootstrap reservation, grant, spent and completion
evidence. A spent grant without completed proof may follow a provider request
that committed despite a lost response. Do not rerun creation, delete the
spent record, issue a new identity or point at a replacement ledger. Inspect the
intended provider and its exact ledger incarnation read-only, then use a
separately reviewed setup recovery; there is no automatic repair from an
ambiguous attempt. Do not print credentials or complete private configuration.
*Unverified as an installed recovery procedure.*

An interrupted first installer can also leave a partial `config.json`. A rerun
does not repair an existing regular file. With the job held, restore the exact
intended configuration from a trusted backup or use a reviewed repair against
independently recorded values; do not delete the identity or bootstrap evidence
to make the installer start over. Preserve the token separately.
*Unverified as an installed recovery procedure.*

## Mailbox import cannot be established

This only applies to an unfinished R1 transition on an installation that has
not retired the R1 evidence. Keep both writers held and preserve the original
directories, sentinels, complete admission sets, exact binaries and independent
receipts. Follow the
[pinned R1 recovery procedure](https://github.com/rawr-ai/agent-bus/blob/a32ae0aecb3413e1e04363f464242ae1a9136418/docs/runbooks/recover.md#mailbox-import-cannot-be-established).
Do not take an absent read to mean a dispatched write cannot commit. Do not
erase a sentinel, replay a completed import, or roll forward via a new join.
The current release cannot run any R1 import command. *Unverified as an
installed recovery procedure.*

## The serving binding is refused

1. **Hold and attribute.** Keep the affected writer and any hosted peer that
   depends on it held. For an unfinished R1 handoff keep both writers held. Keep
   the identity, config, original private binding, and all retained admission
   and blocker bytes. Determine whether the refusal is from unavailable or
   inconclusive proof, a changed target, or a missing/foreign binding. Do not
   initialize, rebind, infer a new anchor, or start against a second store at
   the same alias. If only one binding was published, [reconcile the pair](deploy-transitions.md#diagnose-an-unfinished-paired-r1-handoff)
   under both holds before making any further changes. *Unverified as an installed
   procedure.*

2. **Establish the recovery floor before choosing a store.** A normal binding
   proves lineage at R, not freshness after R. Use the independently known
   current or protected last-known cut S, its native CID and incarnation, plus
   independently witnessed pending mail and acknowledgements. An old H/K
   transition capture or R alone is not a substitute. If the last authoritative
   cut or what may have committed since it is unknown, surface that uncertainty
   and keep the service held. A known lossy disaster recovery requires informed,
   separate human approval; ordinary activation does not authorize it.
   *Unverified as an installed procedure.*

3. **Prove the candidate before touching the installed binding.** Restore a
   working copy from the protected whole-store capture via the
   [provider recovery procedure](recover-provider-copy.md), never a logical
   export or an online copy. The alternate provider needs its own isolated
   endpoint and credentials. Do not edit the original binding to match a
   disposable alias. For the eventual final attachment, with the original
   identity, config and binding at the attributed configured endpoint and the
   exact served artifact verified, run:

   ```sh
   AGENT_BUS_DIR="$state_dir" "$approved_bun" --no-env-file \
     --config="$verified_release/app/bunfig.toml" "$verified_release/app/cli.js" \
     verify-serve-binding --expected-recovery-head "$recovery_head" \
     --expected-recovery-commit "$recovery_cid"
   ```

   Expect exactly `serve-binding-v1`. It proves both the binding's lineage and
   S (or that the current head descends from S). A known stale or incomparable
   store refuses even if it shares R. Compare the independently expected
   pending mail and ACK IDs on isolated data before releasing the writer. A
   successful command is not independent proof of mailbox freshness after S.
   *Unverified as an installed procedure.*

4. **Restore exact files; roll back only with compatible retained evidence.**
   Recover the original identity and binding with the verified same-history
   store, and restore the original predecessor's `layout` and
   `.export-pending` to their known old exact path.
   A rollback to the last R1 runtime additionally requires its exact full
   admission evidence, a separately qualified compatible ledger and a
   complete guarded cohort rollback. Do not bypass the normal installer's
   refusal of an old target. There is no rollback to a file writer or
   pre-fence storage, and no rewind to make an old proof fit. *Unverified as an
   installed procedure.*

## A legacy holding cannot read

1. **Owner:** If the original import receipt **could not be read**, the call did not acknowledge or serve mail. Once the store is available, retry the identical `bus_read` or `bus_wait` from the same installation and session, preserving any `readId`; for `bus_ack`, resend the same peek receipt. Do not rejoin. If the lookup still fails, stop and tell the operator. *Unverified as an installed recovery procedure.*
2. **Owner and operator:** If the import **does not establish** the read source, or the position is explicitly **unresolved**, keep the holding unchanged. Record the address, read ID or receipt and error privately. On an isolated copy compare the paired capture receipts and their original cursor files with the import operation at its original commit, the latest acknowledged position, and the current presence and run. Account for later acknowledgements: an original import position alone is not the current position. Establish both the source installation and the exact position independently before proposing a repair. Without that evidence, keep the holding unresolved. *Unverified as an installed recovery procedure.*
3. **Operator:** Rehearse any fix on the copy and seek owner approval before applying a separately reviewed repair. Verify that the same owner on the proved source can read from the established position without a new join or wake right. There is no public repair or restart-at-present command. Do not edit live receipts, remove fences, overwrite the position with the ledger head, or use leave, takeover or replay as a repair. *Unverified as an installed recovery procedure.*

## `bun` not found over SSH on the other machine

The other machine's non-interactive SSH `PATH` lacks `bun`, so a remote command that needs it can fail to find it. The source records this as a limit, not as an observed error message. *Unverified, every step: it needs the other machine, and no SSH was made to it.*

1. Check how `bun` is found over SSH.

   ```sh
   ssh <ssh host of the other machine> 'command -v bun'
   ```

2. Call it by its path (`~/.bun/bin/bun`), or put `~/.bun/bin` on the `PATH` of its non-interactive shell, and run the command that failed.

## If it fails

- **Collect the read-only facts first:** the health checks, the `launchctl print` lines for the job, and the last 50 lines of the log. Logs hold addresses and thread ids: read them before you share them.
- **The last resort for `serve` and Fluree is the installer** ([operate](operate.md#rerun-the-installer-instead)): it rewrites the plists and keeps the ledger, the credentials and `config.json`.
- **A symptom not listed here** is a gap in this page: note what you saw and the log line, and tell the owner.
