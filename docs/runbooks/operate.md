# Operate

Use this to check that the bus is healthy, read its logs and what the lines mean, restart or stop `serve` and Fluree, look after the Codex daemon, and run an isolated bus for checks. Where each process runs is in [topology](../architecture/topology.md); when something is wrong, go to [recover](recover.md).

## Before you start

The commands use the default labels, ports and state directory, and run on the machine whose processes you are operating.

| Process | LaunchAgent label | Runs on | Port | Log |
| --- | --- | --- | --- | --- |
| Fluree server | `ai.rawr.agent-bus.fluree` | Bus host | 8095 | `~/.agent-bus/fluree.log` |
| Station forward | Operator’s SSH job | Station only | `station/bus.sock` | Operator’s SSH log |
| `agent-bus serve` | `ai.rawr.agent-bus` | Every machine | 8096 | `~/.agent-bus/agent-bus.log` |
| Codex daemon (not a LaunchAgent: Codex starts it) | none | Any machine with Codex | none (a Unix socket) | `~/.codex/app-server-control/app-server.log` |

- **The plists** are in `~/Library/LaunchAgents/<label>.plist`. Each has `KeepAlive`, so launchd restarts a process that exits, at most every 10 s. `gui/$(id -u)` in the commands is your user's launchd domain.
- **One local endpoint, two roles.** Restarting the writer interrupts both installations and ends held search rankings. A station restart interrupts its own clients. Check for outstanding native work before stopping either role. Keep the [enrollment and delivery records](../architecture/interfaces.md#private-station-dispatch) intact.
- **Every step's expected result ends with its mark** ([runbook shape](../../AGENTS.md#page-shapes)): *Rehearsed* on a disposable instance, *Checked read-only* on the running bus, or *Unverified*.
- **Don't try changes out on the running bus.** Use [an isolated bus](#run-an-isolated-bus-for-checks).

### Identify the Fluree operator

Find the provider host in the installation record. A listener on a client machine can be a tunnel. Verify its destination. On the provider host, compare the listener owner, the registered job and its volume with that record. If the service is down, verify the job and volume before attempting a start. Resolve any disagreement with the operator first. *Checked read-only 2026-12-21* for a managed service.

The Fluree commands below assume the installer's LaunchAgent. If a separate manager owns the provider, follow its operator's procedure for start, stop, resource limits, indexing, capture and recovery. An absent default job is expected in that case.

Before a planned restore, store replacement or administrative index rebuild, stop new submissions and settle station delivery, then hold the writer and dependent hosted access. Retire the old `serve` processes and prevent automatic restarts. This clears [retained mailbox scans](../architecture/delivery.md#reusing-a-native-mailbox-scan). Before reopening, have the operator verify the [recovery point](recover.md#the-serving-binding-is-refused), accepted history and receipt chain, then check the affected reads against the resulting index. Ordinary background publication alone needs no operator restart. *Unverified* for other managers' recovery procedures.

## Check that the bus is healthy

1. On the bus host, check the writer and Fluree. On the station, use `agent-bus verify-station-binding` and [check the running client endpoint](deploy.md#qualify-a-packaged-station) instead. Never restore a Fluree tunnel just because the station has no local database port.

   ```sh
   curl -fsS http://127.0.0.1:8096/health
   curl -fsS http://127.0.0.1:8095/health
   ```

   Expect `ok` from `serve` and `{"status":"ok","version":"…"}` from Fluree. `serve`'s answer says only that the process is up: it stays `ok` while Fluree is down. *Checked read-only 2026-10-28.* *Rehearsed 2026-10-28* for `ok` from `serve` with its Fluree stopped.

2. Read each job's state and last exit from launchd. On the station, substitute the actual forward label for the Fluree label.

   ```sh
   launchctl print gui/$(id -u)/ai.rawr.agent-bus | grep -E '^[[:space:]](state|pid|runs|last (exit|terminating))'
   launchctl print gui/$(id -u)/ai.rawr.agent-bus.fluree | grep -E '^[[:space:]](state|pid|runs|last (exit|terminating))'
   ```

   Healthy is `state = running` with a `pid`. `last exit code = (never exited)` is a job that has not stopped since it was loaded. After a restart you will see `last exit code = 130` (a stop by signal) or `last terminating signal = Killed: 9`, and `runs` counts the starts. `state = spawn scheduled` with a non-zero exit code is a crash loop: see [recover](recover.md#serve-wont-start). *Checked read-only 2026-10-28.*

3. Check the whole path, from the CLI through `serve` to Fluree.

   ```sh
   agent-bus peers
   ```

   Expect one line per joined address, and exit status 0. With `serve` down it prints `MCP HTTP request failed`; with Fluree down, `serve` is up and it prints `Transport error (POST …/v1/fluree/query)`. *Checked read-only 2026-10-28* for the peers; *Rehearsed 2026-10-28* for both messages.

## Read the logs

1. Read the end of the log of the process you suspect.

   ```sh
   tail -n 50 ~/.agent-bus/agent-bus.log
   tail -n 20 ~/.agent-bus/fluree.log
   ```

   *Checked read-only 2026-10-28.*

2. Find when `serve` last started, then its warnings and errors. A warning's stack trace continues on indented lines, so the second command keeps only the lines that start with a timestamp.

   ```sh
   grep -n 'Listening on' ~/.agent-bus/agent-bus.log | tail -n 3
   grep -E '^\[[0-9:.]+\] (WARN|ERROR)' ~/.agent-bus/agent-bus.log | tail -n 20
   ```

   *Checked read-only 2026-10-28.*

3. Match what you see against the tables below.

How to read a log:
- **Timestamps.** `serve`'s are local time with no date (`[HH:MM:SS.mmm] LEVEL (#n): message`; `#n` is an internal fibre number), so date a line from the nearest `Listening on` line or the file's modification time. Fluree's and the Codex daemon's are UTC, with colour codes.
- **No rotation.** The files only grow, so an old log holds lines from earlier releases, such as `Delivery to … failed; will retry`, `Holding messages for …` and `Queued a nudge for …`. They are not in the tables.
- **Emptying a log** while its process runs is safe: `: > ~/.agent-bus/agent-bus.log`; the next line starts the file. *Rehearsed 2026-10-28.*
- **Debug lines are off.** The LaunchAgent starts `serve` at the default level, which hides the debug lines in the table (the running bus's log has none). `agent-bus serve --log-level debug` shows them: run it in the foreground on an [isolated bus](#run-an-isolated-bus-for-checks), not by editing the live plist. *Rehearsed 2026-10-28* for the flag; *Unverified* for the debug lines, which need a Codex peer.
- **Nothing else logs.** The `claude-wake` hook writes no log, and `serve`'s own Codex app-server writes into `serve`'s log only when it fails.

### What the lines of `serve` mean

"Basis" uses the marks' words: **Rehearsed** (produced on a disposable instance), **Checked read-only** (seen in the running bus's log) or **Unverified** (read in `apps/agent-bus/src/listener.ts`, `services/bus/src/service/modules/wake/model/policy/`, `resources/store/providers/fluree/adapter.ts`, [Codex connections](../../resources/native/providers/codex/connections.ts) and the [rollout reader](../../resources/native/providers/codex/rollout.ts), not seen).

| Line | Means | Needs action? | Basis |
| --- | --- | --- | --- |
| `INFO Listening on http://127.0.0.1:<port>` | `serve` started and is serving. One per start | No | Rehearsed, Checked read-only |
| `ERROR Error: Failed to start server. Is port <port> in use?` | Another process holds the port. launchd tries again every 10 s | Yes: [port held](recover.md#the-port-is-held) | Rehearsed |
| `<dir>/config.json has no Fluree ledger. Give it a "fluree" entry …` (no timestamp) | `config.json` is missing, or has no `fluree` entry | Yes: [config file](recover.md#the-config-file-is-bad) | Rehearsed |
| `ERROR SchemaError: Expected a valid JSON string` | `config.json` isn't valid JSON | Yes: [config file](recover.md#the-config-file-is-bad) | Rehearsed |
| `ERROR LedgerError: Transport error (GET <fluree url>/…)` at start | Nothing answers at the Fluree URL in `config.json` | Yes: [Fluree unreachable](recover.md#fluree-is-down-or-unreachable) | Rehearsed |
| `ERROR LedgerError: Fluree 401: {"error":"Bearer token required" …}` at start | `fluree-token` is missing or isn't accepted | Yes: [token](recover.md#fluree-wont-start-or-the-token-isnt-enforced) | Rehearsed |
| `WARN Fluree events disconnected, reconnecting: … Decode error (200 GET …/events…)`, once | The event stream closed, as when Fluree restarts, and `serve` reconnected | No | Rehearsed, Checked read-only |
| `WARN Fluree events disconnected, reconnecting: … Transport error (GET …/events…)`, every 5 s | The writer cannot reach Fluree | Yes: [Fluree unreachable](recover.md#fluree-is-down-or-unreachable) | Rehearsed, Checked read-only |
| `WARN Delivery cycle failed LedgerError: …` with a stack trace | A delivery cycle (at every ledger change and every 15 s) couldn't read the peers from Fluree: `Transport error (POST …/v1/fluree/query)` is Fluree down, `Fluree 401` is the token. It stops when Fluree answers again | Yes, if it continues: [Fluree unreachable](recover.md#fluree-is-down-or-unreachable) | Rehearsed, Checked read-only |
| `WARN Skipping undecodable message in the Fluree ledger` | A ledger entry doesn't decode, and is skipped | Watch: after an upgrade it can mean a version mismatch | Unverified |
| `WARN Not waking <address> this pass: The complete mailbox group at t=<t> could not be established …` | A complete pinned read could not account for the mail at the named commit | Yes: [entry damage](recover.md#an-entry-cannot-be-decoded) | Checked on disposable ledgers |
| `WARN Not waking <address> this pass: This holding has no ledger position …` | The address has no established position in the ledger | Yes: investigate the cutover or a replaced ledger; do not assume the inbox was empty | Unverified |
| `INFO Desktop queue accepted a nudge for <address>` | The selected Desktop queue returned a matching add. Only that original's turn and read can confirm delivery | [Check the holder and receipt](recover.md#when-a-fixed-desktop-has-mail) if mail stays unread | Rehearsed |
| `INFO Desktop queue still lists the accepted nudge for <address>` | At this check the original queue contained the exact earlier add. Logged once per confirmed item. The holder, turn and read remain separate observations | [Check the original’s evidence](recover.md#when-a-fixed-desktop-has-mail) and leave pending input intact | Tested with fixtures |
| `nudgeRef=<digest>` on an ordinary Codex add or a fixed Desktop acceptance | A fresh add supplied a local input reference. Redact it when sharing logs | [Compare with an existing owner event](recover.md#record-a-codex-wake-diagnosis-without-acting) if the queue entry has gone | Tested with fixtures |
| `INFO Codex Desktop inventory loaded at first reconcile` | This writer saw the complete route set on its first delivery pass, even if every pair was held | Verify the checked files stayed unchanged. [Confirm each holder separately](#enroll-fixed-desktops). | Rehearsed |
| `WARN Codex Desktop admission remains closed for <instance>` | This writer could not safely reopen a fixed home. It warns once per closure | Keep the login fixed and [check the affected home](recover.md#when-a-fixed-desktop-has-mail). Manual reads remain available. | Tested with fixtures |
| `INFO Codex Desktop helper recovery completed for <instance>` | The writer replaced the retired admission. Existing retry delays still apply | [Check acceptance and receipt separately](recover.md#when-a-fixed-desktop-has-mail) | Tested with fixtures |
| `WARN Codex Desktop inventory unavailable at first reconcile` | The writer could not use a complete route set | Keep new originals unjoined and [check enrollment](#if-it-fails). Manual reads remain available. | Rehearsed |
| `INFO Codex wake attempt for <address>: …; daemon accepted thread/resume` | The queue add returned or a matching nudge was listed, and the daemon accepted the borrow. Neither establishes a turn ran | No, unless mail stays unread | Tested with fixtures |
| `INFO Codex wake attempt for <address>: …; daemon listed thread, resume deferred` | The daemon already lists the thread. A check after its release window can find it unloaded | [Inspect the writer](recover.md#a-codex-thread-isnt-woken) if mail stays unread | Tested with fixtures |
| `WARN Codex borrow deferred for <address>: …` | Another request timed out, a previous load still waits or the outstanding request limit was reached. The peer incurs no new failure | [Check the daemon](recover.md#the-codex-daemon-is-wedged) if repeated | Tested with fixtures |
| `WARN Codex resume outcome unknown after forced disconnect. …` | The Bus closed the socket without confirming a reply or removal. This deliverer will skip that thread and one slot remains occupied | [Diagnose the writer](recover.md#when-desktop-cannot-reopen-a-thread) before recovery | Tested with fixtures |
| `INFO Codex resume and unsubscribe confirmed. …` | A later load and handback restored one slot for unrelated threads. The earlier outcome is still unknown | Keep the earlier thread's evidence and [check its owner](recover.md#when-desktop-cannot-reopen-a-thread) separately | Tested with fixtures |
| `INFO Codex wake attempt for <address>: …; daemon reported an active writer` | The daemon reported a writer conflict, not who ran the nudge or whether it ran | [Inspect the holder](recover.md#a-codex-thread-isnt-woken) if mail stays unread | Tested with fixtures |
| `INFO Codex wake attempt for <address>: queue add returned; not borrowing` | Codex answered the add; the bus skipped the borrow. See `Not borrowing` for the recorded reason | See the next lines | Tested with fixtures |
| `INFO Codex wake reconcile for <address>: …` | A check for the same unread mail: 5 minutes after the first attempt, then 15 and 60 after each next one, then hourly | If repeated, [inspect the owning turn](recover.md#a-codex-thread-isnt-woken) | Tested with fixtures |
| `WARN Not borrowing <address>'s Codex thread: <reason>.` | The thread isn't eligible to borrow ([delivery rule 9](../architecture/delivery.md#rules)). Logged once per run of joins, and again when the reason changes | Only if you want it woken unloaded: [reasons](recover.md#why-a-thread-isnt-borrowed) | Tested with fixtures |
| `WARN Codex wake deferred for <address>: …` | An [ordinary home pause or uncertain status](recover.md#when-the-default-home-is-paused) withheld a new action, or the configured listener check withheld an add or borrow. An earlier item can still run. The same reason can be silent on later attempts | [Check the selection and pending work](recover.md#when-the-listener-check-defers-a-wake) | Tested with fixtures |
| `WARN Codex wake step failed for <address>: … Next attempt in <delay>.` | A preceding queue observation still stands. For `desktop-holder`, the writer issued no new add and the first retry is eligible after one poll (15 s). Other failures on this line start at 30 s. The delay doubles up to 5 minutes | [Investigate repeated failures](recover.md#why-a-wake-fails) | Tested with fixtures |
| `WARN Not waking <address>: its Codex thread takes no direct input (…). No more nudges for this join.` | Codex refused direct input for the thread; the bus stops nudging this join, but the owner can still read | Yes: [launch agents](launch-agents.md#delegates-subagents-and-one-shot-runs) | Checked in code |
| `WARN <address> still has unread mail observed at least 80 minutes ago at the same read position.` | The same message was eligible and unread at both checks, even if newer mail arrived. This doesn't show whether a nudge ran. A separate `Not borrowing` line gives the reason when a thread can't be borrowed | Yes: [inspect the queue and owning turn](recover.md#a-codex-thread-isnt-woken) | Tested with simulated time; unverified on installed service |
| `WARN Could not nudge <address>: <message>` | A wake failed in a way that isn't a Codex error, such as a ledger error. There is no back-off | Watch | Unverified |
| `INFO Codex nudge cleanup for <address>: … (no unread mail at this check)` | The recorded nudge wasn't listed, the item no longer matched, Codex reported deletion or did not confirm it, or cleanup failed. This only reports the queue observation ([delivery rule 7](../architecture/delivery.md#rules)) | No: no outcome here proves that the nudge ran | Tested with fixtures |
| Debug: `Could not remove <address>'s nudge: <method>: <message>` | The removal failed. It isn't tried again | No | Unverified |

### What the other logs say

| Log and line | Means | Needs action? | Basis |
| --- | --- | --- | --- |
| Fluree: `WARN … data auth is required but events auth is off …`, at every start | The installer starts Fluree with data and admin authentication required and events authentication left at its default ([platforms: Fluree](../platforms/fluree.md#the-event-stream)) | No | Rehearsed, Checked read-only |
| Fluree: `error: server error: Address already in use (os error 48)` | Another process holds Fluree's port | Yes: [Fluree won't start](recover.md#fluree-wont-start-or-the-token-isnt-enforced) | Rehearsed |
| Fluree: `ERROR … query execution failed … Query cancelled: client_disconnected` | A client dropped a query before it finished. It showed 7 times in two days on the running bus, with no symptom | No (the cause is inferred from the message) | Checked read-only |
| Codex daemon: `ERROR … Failed to create session: thread-store conflict: thread <id> already has an active writer` | The writer lock refused a borrow; `serve` reports `daemon reported an active writer`. That does not identify a running turn | No | Checked read-only for the daemon's error; serve wording tested with fixtures |
| Station forward | SSH reported a host key, authentication or socket error | Yes, [check the link](recover.md#the-tunnel-is-down) | Depends on the installed supervisor |

## Restart `serve`, Fluree or the tunnel

`kickstart -k` restarts a process with the plist it already has. launchd sends `SIGTERM`, then `SIGKILL` after 5 s, and starts it again.

The local MCP listener allows 2 s for HTTP connections to drain before closing remaining sockets. This keeps an idle connection from consuming the whole launchd allowance. A write may still commit after the caller loses its response. Recover a read using its original [read ID](../architecture/interfaces.md#bus_read) and retry a publication only with its [unchanged operation and inputs](../architecture/interfaces.md#bus_publish). *Rehearsed 2026-12-29* with a delayed read acknowledgement.

1. Restart the writer, then check that it has a new `pid`, that `runs` has gone up by one, and that it answers. For a station job, use the same launchd commands but replace the health request with the [station checks](deploy.md#qualify-a-packaged-station).

   ```sh
   launchctl kickstart -k gui/$(id -u)/ai.rawr.agent-bus
   launchctl print gui/$(id -u)/ai.rawr.agent-bus | grep -E '^[[:space:]](state|pid|runs|last (exit|terminating))'
   curl -fsS http://127.0.0.1:8096/health
   ```

   Expect a new pid, `runs` up by one, `last exit code = 130` and `ok`, and a second `Listening on` line in the log. *Rehearsed 2026-10-28.*

2. Restart Fluree, on the bus host.

   ```sh
   launchctl kickstart -k gui/$(id -u)/ai.rawr.agent-bus.fluree
   curl -fsS http://127.0.0.1:8095/health
   ```

   Expect Fluree to answer again. `serve` keeps running and finds Fluree by itself; its log gets one `Fluree events disconnected … Decode error` warning, and the peers are still listed, since the ledger is on disk. *Rehearsed 2026-10-28.*

3. For a failed station link, follow [socket recovery](recover.md#the-tunnel-is-down) before restarting the original forward. With its verified launchd label in `forward_label`, run

   ```sh
   launchctl kickstart -k "gui/$(id -u)/$forward_label"
   agent-bus verify-station-binding
   ```

   Expect a new SSH process and a successful authenticated discovery. Check the [station wake path](deploy-checks.md#check-the-station-wake-path) separately. *Unverified on an installed station.*

4. Kill a process by its pid, if `launchctl` can't reach it.

   ```sh
   kill -TERM <pid from launchctl print>
   ```

   Expect a new pid within the 10 s throttle, and `ok`. *Rehearsed 2026-10-28* (a new pid after 1 s).

## Stop and start `serve`, Fluree or the tunnel

`bootout` stops a job and unloads it, so it stays stopped; `bootstrap` loads it again. Start Fluree before `serve`: a `serve` that starts without Fluree exits and is retried every 10 s until Fluree answers.

1. Stop `serve`, and wait until launchd has finished with it. `bootout` returns before the old job is gone; the installer waits up to about ten seconds for the same.

   ```sh
   launchctl bootout gui/$(id -u)/ai.rawr.agent-bus
   while launchctl print gui/$(id -u)/ai.rawr.agent-bus >/dev/null 2>&1; do sleep 0.2; done
   ```

   Expect the health check to be refused (`Couldn't connect to server`). *Rehearsed 2026-10-28.*

2. Start it, and check that it answers.

   ```sh
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.rawr.agent-bus.plist
   curl -fsS http://127.0.0.1:8096/health
   ```

   Expect `ok`. Bootstrapping straight after `bootout`, without the wait in step 1, often fails with `Bootstrap failed: 5: Input/output error` and leaves the job unloaded: wait as in step 1 and run `bootstrap` again. *Rehearsed 2026-10-28* (the error on 3 of 5 tries without the wait, none of 5 with it).

3. For a launchd-managed database on the bus host or a station forward, use the exact label and plist owned by that installation. Follow the [provider operator’s controls](#identify-the-fluree-operator) for a managed database.

   *Rehearsed 2026-10-28* for Fluree; *Unverified* for the tunnel: needs the other machine.

A job stopped with `bootout` should load again at your next login, since its plist has `RunAtLoad`. *Unverified: needs a login.*

## Batch background indexing on an established Fluree store

1. Confirm the Fluree job's active executable, config file and storage path from its launchd arguments. Use authenticated ledger metadata to confirm the provider serves only the Agent Bus ledger and that the ledger has an index (`ledger.index-t > 0`). Measure index publication cadence and write volume over active use before changing the threshold. Keep fresh stores at the default through their first index. A positive index height alone cannot confirm search coverage. Compare existing messages with distinctive words in each populated field against separate body and subject terms in `bus_history`. If a term is missing, check history without `query` and whether the index covers the message before raising the threshold. [Fluree full-text search](../platforms/fluree.md#full-text-search)

2. Record the original config and retain a private copy for rollback. In the exact TOML file passed to the job's `--config`, set the threshold below under the existing heading, or add the heading if it is absent. Check the job's arguments, environment and selected profile for overrides. The setting is measured in bytes.

   ```toml
   [server.indexing]
   reindex_min_bytes = 32768
   ```

   To check the resolved settings, replace `server run` with `server start --dry-run` in the job's command and point `--config` at the staged file. Expect `min_bytes: 32768` with the same listener and cache budget. The dry run starts no server. A quiet store can retain unindexed commits. Fresh text in a previously indexed field can still match. The first value of a different field may need to wait for indexing. *Configuration and indexing rehearsed 2026-12-06.* [Fluree indexing evidence](../platforms/fluree.md#background-indexing)

3. In the reviewed maintenance window, restart the named Fluree job using its current LaunchAgent. Check the new PID, the two loopback health endpoints and the [protected-route authentication check](recover.md#fluree-wont-start-or-the-token-isnt-enforced). Use a scoped Bus delivery and history check to confirm the service recovered. Compare CPU time, physical footprint, RSS and bytes written under similar traffic. *Normal provider restart, delivery and search rehearsed on a disposable store, 2026-12-06. Installed launchd transition requires its own verification.*

4. If startup, authentication, delivery or history fails, restore the saved config and repeat the Fluree restart and checks. Use the current store with the restored config. See [Fluree recovery](recover.md#fluree-is-down-or-unreachable) if the provider stays unavailable.

## Connect a station

Use this for one participant installation. For [first setup](install.md#install-a-first-station), use the reserved station UUID until activation publishes its ID. Keep any existing pairing intact. The writer supports a single enrolled station. The [role change](deploy.md#qualify-a-packaged-station) and [wake check](deploy-checks.md#check-the-station-wake-path) are separate. *Rehearsed 2027-01-01* for enrollment, authenticated discovery and a disposable packaged station. *Observed live 2027-01-01* for the first installed conversion and the managed SSH forward.

1. Compare both installation identities and the writer's [admitted binding](deploy.md#check-a-paired-admission-target). The identities must differ. Keep each in its original directory. Confirm the ordinary default Codex home has no switch owner, Desktop enrollment or pending handback. Use manual participation where ordinary dispatch is unsuitable.

2. On each installation, use the job’s actual state directory. Inspect an existing directory before reusing it. For a first enrollment, create it without replacing any previous files.

   ```sh
   dir="${AGENT_BUS_DIR:-$HOME/.agent-bus}/station"
   (umask 077 && mkdir -m 700 "$dir")
   printf %s "$dir/bus.sock" | wc -c
   ```

   Expect an absolute socket path of at most 103 bytes at each end. Provision the [private station files](../architecture/interfaces.md#private-station-reads) over a trusted channel. Inspect ownership and modes without printing secrets. Compare the pinned leaf at both ends and record its renewal date. Only the writer holds its private key.

   ```sh
   openssl x509 -in "$dir/authority.pem" -noout -fingerprint -sha256 -enddate
   ```

3. Build the station’s `target.json` from that installation's ID, the authority ID and the **writer's existing binding**. Copy its ledger, incarnation, era and original anchor exactly. A later head cannot stand in for the anchor. Set the authority's `stationPeer` to the station ID for manual use. For ordinary delivery, [opt in on both ends](../architecture/interfaces.md#private-station-reads).

4. For an existing second writer, [announce the interruption](deploy.md#deploy-a-packaged-release), close native submissions and let accepted work settle. Stop that writer and verify exit before allowing dispatch. Retire the former scan requester and forward before its responder. Remove obsolete `wakeEvidence` settings explicitly. Unknown configuration fields can survive a successful restart. Preserve unrelated configuration. Keep the previous database connection available only while a verified recovery path needs it.

5. Start the admitted writer with the selected station enrollment. Verify the private listener as well as resident MCP. On the station, point the forward at the authority's absolute `station/bus.sock` path. Set `host` to the trusted SSH alias and `remote_socket` to that absolute path. Use these options in the existing SSH job. A foreground check uses the same command and must be the only owner of the local path.

   ```sh
   ssh -N -S none -o BatchMode=yes -o StrictHostKeyChecking=yes \
     -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
     -o StreamLocalBindMask=0177 -o StreamLocalBindUnlink=no \
     -L "$dir/bus.sock:$remote_socket" "$host"
   ```

6. Require the SSH process to own the station-side socket and the writer to own the authority socket. A successful SSH bind alone cannot prove enrollment. For a first station, return to [activation](install.md#install-a-first-station) here. For a conversion, run [station qualification](deploy.md#qualify-a-packaged-station) with the installed candidate. Once the station has returned, check for remaining clients of the former database forward and remove only the unused forward and credential copy. Preserve the authority's credentials and any independent telemetry forward. Repeat an authorized read through the station.
## Trace the local writer

Use a trusted loopback collector. It can see operation timing and failures. Keep its listener and storage private. The writer sends traces and a technical warning when a mailbox or wake read reaches its deadline. *Rehearsed 2026-12-23* with a disposable writer and HTTP collector, including an unresponsive collector at shutdown.

1. Confirm that the local collector accepts OTLP/HTTP JSON at `/v1/traces`. For example, with a listener on port 14318, run `curl -fsS -H 'Content-Type: application/json' -d '{"resourceSpans":[]}' http://127.0.0.1:14318/v1/traces`. Repeat with `{"resourceLogs":[]}` and `/v1/logs`. Expect HTTP success from both. Empty requests check admission only.
2. Set the top-level [writerTracePort](../architecture/interfaces.md) in the installation's `config.json` to the numeric listener port. To compare installations across restarts, also set `writerTraceHost` to `"mini"` or `"pro"` on the matching installation. Preserve other fields and file permissions. Follow the restart procedure above or apply the change with the next deployment. Remove `writerTracePort` and restart to disable telemetry.
3. After ordinary traffic, filter stored traces by `service.name=agent-bus`, the active build in `service.version` and `habitat.process.role=writer`. Check a recent `service.operation` span with the expected `rpc.method`, duration and status. In HyperDX, group by the resource attribute `host.name` for placement and `service.instance.id` for individual processes. A restart keeps the configured label and creates a new instance ID. Leave unlabeled data unattributed. Verify Bus health separately. A trace cannot establish that a mailbox receipt committed. *Rehearsed 2026-12-27* with a disposable writer across restart and a local collector for traces and correlated deadline logs.
4. For a mailbox or wake timeout, find the `mailbox.deadline` warning and open its trace. The `mailbox.origin` field distinguishes callers such as `bus_attention` and `codex_delivery`. Count only the span carrying `mailbox.deadline` as the timer that expired. For `wake`, inspect its children to see where the outer budget went. A sibling failure or caller cancellation can also interrupt a request. Keep unread state intact when a read fails.

   When a station reports a slow or refused call, compare its [delivery signals](#trace-station-delivery) with an authority request in the same interval. Timing alone cannot identify one call across processes. Follow the history operations on the writer. A visit can reuse its validated prefix through `Ledger.mailboxAdvanceAt`. Attention always reads a fresh slice.
   For a long `Ledger.mailboxCandidatesAt` scan, compare [`mailbox.type_elapsed`](../architecture/interfaces.md#configuration-and-environment) with the span duration. For example, if types took 2–4 seconds of a ten-second scan, roughly 6–8 seconds were spent elsewhere. That includes routing, scheduling and checks at the selected commit. Treat a missing label as unknown. *Rehearsed 2026-12-30* with a disposable writer exporter and interrupted reads.

   On the affected branch, check `mailbox.interrupted` for the projection and `mailbox.phase` for headers or body. Compare [the transaction range and request age](../architecture/interfaces.md) with the time spent in that branch. A young final request near the deadline points to earlier work in the scan. A request nearly as old as the scan warrants checking the transport and provider together. Queueing and cancellation cleanup can contribute to the age. A missing age leaves that question open. *Rehearsed 2026-12-28* with a controlled clock and transport for the interruptions and a disposable writer and collector for a successful read.
5. For a history request, open the trace of `queries.history` and inspect the [stage and scope](../architecture/interfaces.md) of each `QueryGateway.jsonld` span. A search can rank once and retrieve multiple pages. On an interrupted call, `mailbox.phase=headers` means the writer was still waiting for a response and `body` means it was consuming one. Neither proves why the call stopped. Compare other requests on that writer in the same interval.

6. For a slow consuming read, compare the direct children of one `Bus.read` with the gaps between them. Check `Ledger.presenceAt` and `Ledger.mailboxAt` before `Bus.pending`. When a read advances the mailbox, compare the [acknowledgement spans](../architecture/interfaces.md#configuration-and-environment) `Ledger.ack.inspect`, `Ledger.ack.update` and `Ledger.ack.settle`. The gap between inspection and update can include checking the original mailbox and revalidating ownership. Look for a second `Ledger.presenceAt` in that gap. A presence check after settlement can instead be recovery. Count overlapping intervals once. A missing span can also mean the export was incomplete. *Rehearsed 2026-12-28* with a preview and a consuming read on a disposable writer and collector. *Checked read-only 2026-12-29* for direct child timings on live reads in HyperDX.

7. In HyperDX, filter the current writer's `Codex.resume` spans to errors. Count only those marked [`codex.resume.refusal=active_writer`](../architecture/interfaces.md#configuration-and-environment) as confirmed active-writer replies. Leave other errors unclassified. A change in daemon wording can hide a refusal, and a retry can succeed. The parent `Codex.deliverOnce` can cover many visits, so use [independent evidence](recover.md#record-a-codex-wake-diagnosis-without-acting) to check who ran a particular input. *Checked read-only 2026-12-29* in HyperDX’s trace store.

8. One trace can contain many `Bus.deliver` visits. To match a failed listing to its visit, follow parent span IDs within the same trace and writer instance (`service.instance.id`). The observed path from parent to child was `Bus.deliver` → `operation` → `Codex.listPages`. Count each failed `Bus.deliver` span once, separately from listing attempts. The visit count does not tell you how many distinct threads were involved.

   Group failed listings by [`codex.queue.refusal`](../architecture/interfaces.md#configuration-and-environment). For `archived` or `no_rollout`, [check the thread and host](recover.md#record-a-codex-wake-diagnosis-without-acting). A missing rollout can be temporary. Leave unmarked errors unclassified and check `mailbox.deadline` separately for a lookup timeout. *Rehearsed 2026-12-29* for listing spans and refusal labels by calling `queue.list` against a disposable app-server stand-in through the writer’s trace exporter. *Checked read-only 2026-12-29* by matching failed visits to queue refusals in existing HyperDX traces from both writers.

### Trace station delivery

Use the same [collector settings](../architecture/interfaces.md#configuration-and-environment) for each role. *Rehearsed 2027-01-01* with a packaged station, disposable authority, local OTLP receiver and simulated native peer.

1. Filter the station's build by `habitat.process.role=station` and group by `service.instance.id`. A restart should produce a new instance. Check the authority's own build under `writer`. The builds can differ.
2. If the client reports a failure, inspect `station.forward`. For `exchange`, check connectivity. For `response`, check the binding, protocol and returned status. For `tool`, follow the tool's explanation. A category alone cannot determine whether a write committed. Preserve the original operation or read ID. For wake interruptions, check the most recent `station.delivery` event and verify the current route independently.
3. Find `Station.visit` and inspect its action and outcome. Follow the actual Codex children, including `Codex.resume` when present. To check the authority, look for `Bus.stationVisit` and `Bus.stationDispatch` there. The two processes have separate traces. Use [independent evidence](recover.md#record-a-codex-wake-diagnosis-without-acting) for execution, handback and receipt.

If the station reports intermittent unavailability while ordinary calls
succeed, compare the duration of `Bus.stationVisit` with its `Bus.deliver`
children on the same authority trace. Check whether an inspection ended
during a history read. A pull can run out of time even when the transport
is healthy. Verify subsequent progress with a native decision and a
separate read receipt. *Checked read-only 2027-01-01*.

### Locate a slow home check

Use the [writer trace](#trace-the-local-writer) on the installation with the enrolled default home. *Rehearsed 2027-01-01* for the resume check with a disposable manager, daemon and local OTLP receiver. *Unverified* for add and start in the collector and for installed deferrals.

1. Find `Codex.status` with `codex.status.outcome=timeout`. Group by action and process instance. Preserve interruption and other failures separately. The duration in the warning is the configured budget. Use span and event times for elapsed time.
2. In each span, compare [the command events](../architecture/interfaces.md#configuration-and-environment) up to `Codex.status.release`. A long gap between spawn and handle return points to the launch path. A first byte without an output end may be a partial line. If both streams ended, check for exit. If exit came first, look for a stream still open. Inspect cleanup separately.
3. If the caller saw no output before cleanup, it cannot distinguish slow startup, command work, buffering or delayed observation. Check for dropped telemetry before drawing conclusions from missing events. Follow [the home check](recover.md#when-the-default-home-is-paused) and keep the existing guard in place.

### Compare slow reads after a restart

Use existing traces and host measurements. *Checked read-only 2026-12-31* on two writers sharing a virtualized provider.

1. Mark the writer's start time and the station's first [successful forwarded call](deploy-checks.md#check-the-station-wake-path). Compare the first `wake.reconcile` with later passes. Check the start and end of each failed `Bus.wakeEntries` lookup. One pass can span a change in host conditions.
2. Compare long scans with short `Ledger.mailboxAdvanceAt` calls and ordinary `mailbox.read` and `messaging.publish` operations on the authority. If only long scans slow down, follow the [scan stages](#trace-the-local-writer). If short calls slow down on both client paths too, check the shared provider and its host.
3. For a virtual machine, compare guest I/O stalls and mean read time on both sides of a host scheduling change. For cumulative counters, divide the increase in time spent reading by the increase in completed reads. For interval metrics, divide total read time by total completions across the same samples. Compare read sizes. Leave gaps and periods with no completions unknown. Look for the same pattern when the host restores priority.

Report any timeout that finished before the slowdown separately. Short reads can recover while long scans still time out. Check an eligible [station wake](deploy-checks.md#check-the-station-wake-path) separately from read latency.

### Check missing Git fields

*Rehearsed 2026-12-26* with disposable repositories under a GUI LaunchAgent. Use the [stored origin](../architecture/messaging.md#how-an-entry-is-stored) to distinguish a missing field from a projection that omits it.

1. Look up an existing message with `bus_run_query` using `name: "messages"` and `args: { "ids": ["<message-id>"] }`. Check the row's `origin` locally. Without a joined directory there is no Git lookup. A detached checkout can have a repository without a branch.
2. If the joined directory is present, compare `Bus.originFor` spans on that writer with the per-command deadline. Look for `origin.git=deadline` on the timed-out attempt. During the [Documents retry delay](../architecture/messaging.md#how-an-entry-is-stored), `cooldown` means no Git command ran. A `busy` lookup skipped Git because another lookup was active. A successful span can include the fallback. A working checkout can still supply fresh fields during the pause. Check the affected directory itself before concluding it has recovered. Timing alone cannot identify a permission denial.
3. Compare disposable checkouts inside and outside the affected folder under the same supervisor and executable. From a nested directory, check `git rev-parse --show-toplevel` and `git branch --show-current`. Bound both probes. Success in a terminal or a successful stat of `.git` alone leaves the writer's access unverified.
4. If even a plain file read stalls, have the host owner check the folder permission for the exact running executable. Match any system approval timeout to the probe's process and time. On macOS, run `ps -p "$(pgrep -x sandboxd)" -o wq,wqb,wqr,wql`. A `C` limit with many blocked workers and none running warrants host investigation. Avoid repeated probes while the service is saturated. Leave unrelated permissions and the publish deadline unchanged. After the retry delay, verify recovery with a fresh write after switching the disposable branch. Replaying an earlier operation only checks its saved result.

## Count Fluree requests for one window

Use this when process CPU or network traffic persists between writes and you need to identify which Agent Bus operations are sending requests. Choose a two-minute window for a short check or a [35-minute window](#count-short-bursts-over-35-minutes) to catch intermittent bursts. Both are off by default.

Before comparing installations, check that the collector recognizes the [request kinds](../../resources/store/providers/fluree/request-window.ts) emitted by both releases. Count each `candidate_events` dispatch once. It can include encoded entries along with type and routing events. A separate carrier dispatch appears only when the reader actually requests one. Use [the scan spans](../architecture/interfaces.md#configuration-and-environment) to distinguish the two plans. *Unverified with a live collector for this request kind.*

If separate processes record the beginning and end of a phase on one host, verify that their clocks share an origin. A timer measured from process start cannot order observations across processes. Discard a comparison when the timing checks fail. *Checked read-only 2026-12-16 on a rejected comparison.*

### Count requests for two minutes

1. Choose a UTC start time two or more minutes ahead so the installed `serve` can start before the window. Convert it to epoch milliseconds. For example, pass the chosen ISO 8601 value to `bun -e 'console.log(Date.parse(Bun.argv.at(-1)))' '2026-12-07T06:00:00Z'`. When comparing two installations, use the same future start on each.
2. Retain a private copy of the existing `config.json` in the configured Agent Bus state directory. Add the top-level number `flureeRequestSummaryStart` with the calculated value. Check that it is the only change. In the maintenance window, use [Restart `serve`](#restart-serve-fluree-or-the-tunnel) for the existing Bus job. Wait for its health check. The Fluree job continues running.
3. After the two-minute window, set `bus_dir` to the directory used by the job. Read the last two records with `rg '^fluree-request-(summary|timeline) ' "$bus_dir/agent-bus.log" | tail -n 2`. Require one of each, both with the configured start and the PID of the same healthy process throughout. For a comparison across hosts, require aligned clocks. Discard incomplete pairs and windows interrupted by sleep or a clock change. *Accounting and empty windows checked on a disposable loopback fixture.*
4. Remove the diagnostic key while preserving any later config edits. It expires after the one window, so removal needs no restart.

The **summary** counts requests started during the window by caller, operation and relation to the most recently observed head and index. The cut for history is the lower end of the requested range. Divide `started` by 120 to get requests per second. An empty `requests` array means zero dispatches. Header times can overlap. A missing header outcome at cutoff means this client had yet to observe one.

The **timeline** counts events in 24 consecutive five-second bins. It splits `mailbox_history` by the reason for the read, including receipt and message type checks, ownership, route changes, broad and targeted candidate routes, candidate types, combined candidate events, recent recipients and carriers. Each series belongs to one caller and one kind of request. The long-lived event subscription appears only in the summary.

Each bin lists starts, successful headers, refused headers, failures before headers, interruptions before headers, successful scope exits, failed scope exits and interrupted scope exits, in that order. Start with `incoming` open client scopes, of which `awaiting` have no header outcome. Add starts to both counts. Subtract the four header outcomes from the latter and the three scope exits from the former. A request can start in one bin and finish in another. A request already open at the start can finish without a matching start in this window.

Scope exit includes any response handling and decoding inside that client scope. Successful headers can precede a failed decode or interruption. A client exit does not establish when Fluree stopped working. Use provider counters and a matched isolated comparison to attribute cost. Both records contain only fixed labels and numeric aggregates.

### Count short bursts over 35 minutes

Use the longer report when a two-minute count is unlikely to capture both a short burst and quieter work. It uses the same request path, header outcomes and finite scopes. It records 140 consecutive 15-second bins. A process that runs through the window can report zero activity. Use the [configuration and record layout](../architecture/interfaces.md#fluree-request-reports) for the selected release.

1. Agree on one profile for both hosts. Confirm that each release, collector and comparison tool supports it. Choose v3 when you need to separate plain history, text search and saved history. An earlier release can ignore the object and still pass readiness. Reserve exclusive access for the restart and arrange cleanup even if the operator loses contact. Choose one UTC start `S` in epoch milliseconds. Reject duplicate config keys or an existing diagnostic key.
2. Add only `flureeRequestSummaryStart` with the agreed value `{"version":2,"start":S}` or `{"version":3,"start":S}`, substituting the chosen integer. Save the original and staged bytes privately before replacement. Before each write, verify the expected bytes, owner, group and approved private mode (such as `0600`) on a regular file with one link and no symlink. Preserve that metadata.
3. Stage one host at a time. [Restart the approved Bus job](#restart-serve-fluree-or-the-tunnel) no earlier than 15 minutes before `S`. Verify readiness at least two minutes before `S`, with the staged file in place. Allow for clock uncertainty at both limits. Track the same process by PID and start time through cleanup and collection.
4. **Clean up immediately at readiness and on every failure or interruption.** Restore the original only over the exact staged file. Leave a verified original alone. Verify the job and original config before opening the next host, resuming work or collecting either report.
5. After a lost reply, reconcile the identity and start time of each affected job and check its file. Preserve any unexpected state and stop further starts for [owner recovery](recover.md). If only the measurement is uncertain and all approved jobs and original configs are verified healthy, discard the observation without restarting.
6. Collect only the bounded append from the verified log. Require both records in order for the selected version, start and process. Check the exact markers, metadata and [allowed keys](../architecture/interfaces.md#fluree-request-reports) before grouping. Reject rotation, lost prefix, an invalid marker, duplicate, interleaved or partial record, unknown version, clock discontinuity or size violation. Discard the comparison if either host fails.
7. Compare rates by caller and kind. Divide starts by 2,100 for the whole window or 15 for one bin. For a resource interval, count entirely enclosed bins as a lower bound and all possibly overlapping bins as an upper bound. Allow for both clocks and in-flight calls. Avoid adding overlapping upper bounds. Exclude every bin that could overlap any burst when choosing quiet intervals. If no independent quiet interval remains, report that limit.
8. Keep both hosts separate. For a comparison with an older report, first validate each report against its own selected profile. Sum v3 origins 15–17 under 11, 18–19 under 12 and 20 under 13, preserving each operation and cut or each kind and bin. Older reports cannot recover the split. A matching interval shows timing alone. It cannot identify which request caused a stall.

*Unverified on an installed service. Source controls use a disposable loopback endpoint and a simulated clock.*

## Rerun the installer instead

First [identify the Fluree operator](#identify-the-fluree-operator). A full rerun also provisions the database service. Skip it on a host with a separately managed provider.

For a source installation, use the full installer when service provisioning must change: `fluree` has moved, a port or flag has changed, or `bootstrap` keeps failing. It rewrites the plists from the current `PATH`, restarts both LaunchAgents, and keeps `config.json`, the key, the token and the ledger. Run it from the approved primary checkout. A source/runtime-only rebinding or packaged-release change instead follows [deploy](deploy.md); do not accidentally replace a release launcher with source or restart Fluree to repair a release binding. Full Fluree/tunnel reprovisioning on a release installation needs a separately reviewed plan that preserves its release binding.

1. Rerun it on the source writer. For a packaged station, use [station deployment](deploy.md#qualify-a-packaged-station).

   ```sh
   bun run install:launch-agents
   ```

   Expect both jobs loaded. *Rehearsed 2026-10-28.*

   Only an existing remote **source writer** uses `bun run install:launch-agents -- --remote "$ssh_host"`. It must still authenticate and pass `verify-serve-binding` through its existing tunnel before this procedure can refresh the token and tunnel job. Expect both the tunnel and writer to reload. For an invalidated token or lost connection, restore the existing authenticated route with the database operator first. *Unverified* on a current remote source writer.

2. Check that both jobs have new pids, `serve` answers, and the peers are still there.

   ```sh
   curl -fsS http://127.0.0.1:8096/health
   agent-bus peers
   ```

   *Rehearsed 2026-10-28.*

## Enroll fixed Desktops

Enroll fixed Desktops on the writer’s machine. A [separate station](launch-agents.md#start-a-codex-thread-the-bus-can-wake) supports only ordinary Codex delivery. Keep logins fixed and leave intentional manual readers unchanged. A [holder check](../architecture/delivery.md#codex-threads) identifies the current holder. It cannot reserve a future executor. Finish any account switch first and settle accepted work before another switch.

For a missed wake on an existing grant, start with [the holder and pending input](recover.md#when-a-fixed-desktop-has-mail). Keep the current join.

**Reserve the address and the original thread before the first join or a manual reader’s opt-in.** Even on an enrolled home, a new pair can otherwise take the ordinary route. A manager pause cannot reserve it. If the owner already joined or lost the reply, reconcile the current holding and [any accepted input](recover.md#when-a-fixed-desktop-has-mail) with the owner before changing routes. Do not retry the join, take over or start an extra listener.

*Rehearsed 2027-01-01* with two disposable originals already held by
[separate signed-in Desktops](../platforms/codex.md#who-can-run-pending-input).
The operator used an existing enrollment and journal. *Rehearsed
2026-12-29* on isolated homes with a test holder command, including a
user Stop.

1. **Verify the original.** For each opt-in, get the proposed address and the top-level original’s own `CODEX_THREAD_ID` privately. Keep session IDs and observations out of Bus messages, including direct mail. Treat a reported `CODEX_HOME` as a hint. Match the instance and canonical home to the local manager registry. Never infer them from a working directory or assume the default.

   Run as the local GUI user with the confirmed instance, home and lowercase original UUID.

   ```sh
   root="${AGENT_BUS_DIR:-$HOME/.agent-bus}"
   cat "$root/installation-id"
   CODEX_HOME="$profile_home" "$HOME/.local/bin/codex-instance-manager" desktop-holder "$instance" "$original"
   ```

   Require a clean exit and exactly `{"v":1,"holder":"desktop"}` followed by a newline, with no diagnostics. Leave a new original unjoined on a refusal or an uncertain match.

   For the canonical `~/.codex`, also check the manager as the writer account.

   ```sh
   "$HOME/.local/bin/codex-instance-manager" status "$instance"
   ```

   Expect one JSON line with the same `instance`, a positive integer or null `pid`, and boolean `paused` and `quit` fields. Require a clean exit and no diagnostics. A true `paused` defers new [ordinary actions](../architecture/delivery.md#pausing-ordinary-dispatch) in that home. A true `quit` alone does not. *Checked read-only 2026-12-29* for running and normally quit instances.

2. **Hold the pair.** Check the [file requirements](../architecture/interfaces.md#configuration-and-environment). For a first installation only, create the private directory and prepare `enrollment.json` with both homes. On an existing installation, verify both mappings and preserve the seed, enrollment marker, lock and journal.

   ```sh
   # First installation only
   umask 077
   mkdir -m 700 "$root/codex-desktops"
   ```

   Prepare a complete private `routes.next` in that directory. Start with the active routes on an existing installation. Preserve every other hold and assignment. Add each new `{address, session}` to `held`, using the original UUID for `session`. Give it no assignment yet.

   Announce the writer restart. Check the complete file and replace the active one only on success. Repeat after any edit.

   ```sh
   chmod 600 "$root/codex-desktops/routes.next" &&
     agent-bus check-desktop-routes --routes "$root/codex-desktops/routes.next" &&
     mv "$root/codex-desktops/routes.next" "$root/codex-desktops/routes.json"
   ```

   Expect exit zero and `Desktop route files are consistent. Live admission was not checked.` The check reads local files without consuming the seed. [Correct any refusal](#if-it-fails) before proceeding. Replacement withdraws the entire running inventory, including ordinary delivery, until restart.

   For initial enrollment set `"codexDesktops": true` in the existing configuration. Preserve any existing [helper admission settings](#protect-managed-homes-during-account-changes) and all unrelated fields. Leave `codexOwnerInstance` and `codexSwitch` unset. [Restart the writer](#restart-serve-fluree-or-the-tunnel) once for the set. Match the new writer to the intended installation and configuration. Confirm the checked route file kept its identity and contents across the restart. Check manual reads. Confirm the new writer’s PID holds the journal without opening it yourself.

   ```sh
   lsof -nP "$root/codex-desktops/sender.sqlite"
   ```

   Look for `Codex Desktop inventory loaded at first reconcile` in the log **from this start**. An older line, HTTP health or the file check alone cannot establish admission. If the line is missing or the file changed, [check enrollment](#if-it-fails). Announce return with any limits. Give the private go-ahead only for pairs confirmed held in that unchanged inventory. It records one observation. Check the current holder and delivery separately.

3. **Check the holding before observation.** After the private go-ahead, have an existing owner verify the address with `bus_owned_addresses` using their own session and runtime. Check that address’s `wake` in `bus_peers`. Resolve uncertain ownership or a missing installation before proceeding.

   | Original | Action |
   | --- | --- |
   | New | Have the original [join once](../architecture/interfaces.md#bus_join) with the reserved address, `runtime: "codex"`, actual absolute `cwd` and its own thread ID as both `session` and `codexThreadId`. |
   | Same owner, `no-codex-thread`, opting into wakes | Have the original renew once on the same installation with the fields above. Omit topics and associations to preserve them. Resupply the note to keep it. Never leave, replay or take over for this change. |
   | Same owner, `recorded` | Keep the join and proceed to observation. |

   *Observed live 2027-01-01* for a same-owner renewal. The current join changed and the thread was recorded. The run, topics, associations, activity and mutes stayed the same.

   Confirm `wake: "recorded"` in `bus_peers` before proceeding. This confirms the route was recorded. Verify delivery in step 5. From the owning original call [`bus_observe_wake`](../architecture/interfaces.md#bus_observe_wake) with `address` and `session`. Collect only the complete `binding` and `observationCut` privately, even when `ready` is false. That flag describes unread mail. For the first join, `binding.run` is the current join ID. Never use `nextReadId` for a grant.

   For an existing holding or a renewal, use the saved [queries](../architecture/interfaces.md#bus_run_query) at the owner's observation cut. Pin both reads to `ledger = observationCut.incarnation` and `t = observationCut.head`. Require `wake: "recorded"` on the address's current joined Codex row in `peers`. Read `history` with `participants: [address]`, `kinds: ["presence"]` and `direction: "backward"`. Follow each cursor as needed at the same cut. Require one matching row at the joined row's `t` with that address as `from`, a joined Codex presence and an undamaged result. Its `id` is the current join ID. Keep the pair held if the match is missing or uncertain. A changed join requires a new observation and grant.

4. **Grant only the verified pairs.** Recheck the holder. Match the address, original, installation, instance, generation and current join to the evidence. Move the pair from `held` into `assignments` in the complete proposal. Repeat the replacement, restart and checks in step 2. To withdraw a grant, move the pair back to `held` and repeat that sequence. Previously reserved identities stay out of ordinary delivery even if omitted.

5. **Verify execution.** For a standing address, agree on two successive
   direct exchanges with the owner. For a two-Desktop rehearsal, test one
   disposable original at a time. Before each send, confirm the intended
   original is idle. Send from another joined address with a fresh operation
   ID. Check all three results for each publication.

   - [Match the accepted nudge](recover.md#record-a-codex-wake-diagnosis-without-acting)
     to a completed turn it started automatically in the intended original.
     In the rehearsal, check the sibling stayed usable and received no copy.
   - Use the wake turn’s consuming `bus_read` batch that contains the publication
     ID, even if the owner read several bounded batches. Have the owner replay
     that batch in the same run of joins using its `receipt.readId` and the same
     limits. Require identical ordered message IDs, `receipt.from` and
     `receipt.through`, with `replayed` first false and then true. A fresh read
     after the turn could consume unrelated mail.
   - Check that the original is still held by its Desktop and has no
     pending test input. If the user stopped it, leave any pending input
     under Desktop control. See [missed Desktop wakes](recover.md#when-a-fixed-desktop-has-mail).

   **Standing address.** After the first turn finishes and all three checks
   pass, keep the same owner and grant. Send a different message with a new
   operation ID. Repeat all three checks and require a distinct automatic
   turn. A read replay only verifies the original batch. If either wake
   lacks evidence, report the gap and do not repost.

   *Observed live 2027-01-01* on one previously manual original after
   same-owner renewal. Two fresh publications on the same grant each
   passed all three checks from idle. The queue was empty after each
   turn. The sibling Desktop remained usable and did not hold the original.
   An earlier delayed message ran once and was counted separately.
   Account switching and recovery after a user Stop were outside this check.

   **Two-Desktop rehearsal.** Restart the writer with both grants unchanged.
   Repeat in reverse order. Each new read must start at that owner's previous
   end position if there were no intervening reads.

6. **Retire disposable routes.** Once every accepted input is accounted
   for, have each test owner confirm the inbox is clear and call
   [`bus_leave`](../architecture/interfaces.md#bus_leave) from the same
   original. Check both departures. Restore the previous inventory using
   step 2, preserving any unrelated changes and the enrollment journal.
   Confirm ordinary service and announce the return. For a standing
   address that needs manual access, use the hold in step 4 and keep the
   owner joined.

## Protect managed homes during account changes

Use this once for [enrolled Desktop homes](#enroll-fixed-desktops) on macOS. Keep logins fixed during setup. Install the manager that provides `helper-admission` first. Use a Bus build that supports the [object setting](../architecture/interfaces.md#configuration-and-environment). The writer and manager must use the same local account. Keep the original enrollment, routes and journal.

1. **Prepare the selection.** As the writer account, take the instance IDs from the verified enrollment. The example uses two homes. Use one export for each home. The first export provisions the manager’s private gate and lifetime files. The subshell leaves the existing configuration in place.

   ```sh
   root="${AGENT_BUS_DIR:-$HOME/.agent-bus}"
   manager="$HOME/.local/bin/codex-instance-manager"
   seed="$root/codex-desktops/enrollment.json"
   (
     set -euC
     umask 077
     first=$(jq -er '.homes[0].instanceId' "$seed")
     second=$(jq -er '.homes[1].instanceId' "$seed")
     left=$("$manager" helper-admission "$first")
     right=$("$manager" helper-admission "$second")
     printf '%s\n' "$left" "$right" |
       jq -es --slurpfile seed "$seed" --slurpfile config "$root/config.json" '
       . as $pins | $config[0]
       | select(.codexDesktops == true)
       | select(all($pins[]; .protocol == 1))
       | select(($pins | map([.instance,.home.path]) | sort) ==
                ($seed[0].homes | map([.instanceId,.home]) | sort))
       | .codexDesktops = {helperAdmission: $pins}
     ' > "$root/config.next"
   )
   ```

   Require a clean exit. Verify the candidate is a private regular file and only `codexDesktops` changed. An empty output or a diagnostic means stop before replacement. Never overwrite an existing selection with a fresh identity on restart.

   The command compares protocol, instance and home. Before replacement, check every [descriptor field](../architecture/interfaces.md#configuration-and-environment) against the live paths, file identities, ownership and permissions. Confirm no switch intent exists. The writer can report both startup observations even if one descriptor prevents that home’s helpers from starting.

2. **Activate on this writer.** Announce the restart. Recheck the unchanged source configuration and the two instance selections. If the configuration changed while you prepared the file, reconcile the edits before replacing it. Confirm the target writer supports the object form. An older writer can disable automatic Codex delivery on seeing it. When upgrading, replace the configuration immediately before activating the new writer.

   ```sh
   mv "$root/config.next" "$root/config.json"
   ```

   [Restart the writer](#restart-serve-fluree-or-the-tunnel). Verify the new process, original journal owner, first inventory observation and known mailbox read. Look for both `Codex Desktop helper admission selected` and `Codex Desktop inventory loaded at first reconcile` from this start. They confirm the requested mode and initial inventory. Verify the locks separately. Publish the linked return after service verification. A busy gate can defer a helper while reads and other homes work.

3. **Verify the handoff.** Use disposable homes for the [exclusion check](../architecture/delivery.md#excluding-short-lived-helpers). Confirm a running helper prevents exclusive acquisition until exit, a late helper defers and the other home remains usable. On the real installation, check ordinary delivery with unchanged logins. A successful read alone cannot establish exclusion. Keep this selection on later deployments.

*Rehearsed 2026-12-30* with disposable homes and concurrent helpers. *Checked read-only 2026-12-30* for both selections and shared lock admission on the running installation. Account switching was exercised only on disposable homes.

## Read or change the Codex unload setting

Check [which writer loaded the thread](../platforms/codex.md#how-long-a-thread-stays-loaded) before changing a setting. A [cold Bus borrow](../architecture/delivery.md#for-codex-threads) requests its own delay. The Bus skips resume when it finds a thread already loaded. That thread keeps its existing delay until it reloads. A running turn or a retaining subscriber can keep the writer past either interval.

1. Read the top-level setting in the home used by the writer.

   ```sh
   grep -n thread_unload_delay_secs ~/.codex/config.toml
   ```

   Both installations had `thread_unload_delay_secs = 300`. This is an operator choice. Check the [default for the running binary](../platforms/codex.md#how-long-a-thread-stays-loaded) if the key is absent or handback is slow. *Checked read-only 2026-12-28.*

2. If a change is needed, the owner edits the top-level key in whole seconds. Verify on a fresh load. A thread already loaded can retain its previous delay. *Rehearsed 2026-12-28 on directly started disposable app-servers. Unverified on an existing managed daemon.*

## Resume a Codex thread after confirmed clean exit

This is a manual procedure for one specifically authorized original thread on the managed daemon. A single host operator must be able to establish every condition below. If any is false or unknown, do not act. A running or unidentified writer, a lost reply, and a provider refusal are not eligible. Desktop-local and unmanaged SSH writers need their own evidence and procedure.

1. Identify the host, prior managed writer, exact original thread and owner's intended account and workspace. Confirm the writer exited cleanly and its ownership was released. Keep the original thread, queue, address and cursor. Establish control over competing borrowers and reconnectors, including `serve` and SSH projects, and keep that control through resume. A missing process or socket, idle status, or a TUI Close action is not a substitute for those checks. *Unverified as a combined installed procedure.*
2. Before a needed start, require a positively stopped, preprovisioned managed service with known launch configuration, no outstanding native recovery handoff, no saved overrides that start would discard, and no uncontrolled updater or replacement. Check for [work that can continue on startup](../platforms/codex.md#who-can-run-pending-input), including active goals. An empty queue and a completed turn are insufficient. If the owner has not authorized this work, or any check remains uncertain, leave startup to the runtime owner. Preserve the goal, handoff and configuration. Use the existing `codex app-server daemon start` on that host. Verify the actual managed writer and its selection before resuming. If startup reports an existing daemon, loses its reply, or the selection cannot be verified, stop without retrying. *Unverified as an installed procedure.*
3. With the owner's authorization, resume that same ID once in its owning client, not a fork. Resume can execute pending input; authorize that effect before opening the thread. A lost reply leaves the outcome unknown; do not repeat the resume. Check the preserved queue, matched native execution, and original owner's read separately. *Rehearsed 2026-12-10* for same-thread continuity, one execution of preserved input and an owner read in a disposable Darwin fixture; the combined installed procedure remains *Unverified*.

## The Codex daemon: file limit and restarts

This section is for separately authorized host maintenance, not targeted recovery. The daemon inherits the open-file limit of whatever started it ([platforms: Codex](../platforms/codex.md#the-daemon)). A stop can unload every thread on that daemon and interrupt active turns. A file-limit failure, login change or [lost reply](recover.md#the-codex-daemon-is-wedged) never authorizes a restart. No provider refusal qualifies for this maintenance as a way to retry its request.

1. Identify the exact host, process and affected threads before deciding scope.

   ```sh
   ps -axo pid,lstart,command | grep '[a]pp-server'
   lsof +D ~/.codex/thread-writer-locks
   ps -axo pid,ppid,command | grep '[a]pp-server proxy'
   ```

   The process and lock listings help locate the writer; they do not prove the socket's owner or that its work can be interrupted. The native managed lifecycle does not control Desktop-local or unmanaged SSH writers. If those are affected, use their separately authorized owning-runtime procedure. *Listings checked read-only 2026-10-28.*
2. Have each owner verify that its turns, approvals and input waits have settled. An independent queue listing or projected status cannot establish a drain. Control competing starts and reconnections, including `serve` and SSH projects, before continuing. Do not automate TUI Close as a detach. If drainage or control cannot be established, do not do a routine restart. Explicit incident authorization to interrupt identified work is a separate decision; a timeout cannot grant it. *Unverified as a combined installed procedure; observer scope was checked in a [disposable fixture](../platforms/codex.md#one-writer-per-thread).*
3. In the authorized window, use `codex app-server daemon stop` only for the verified managed daemon. A managed stop can discard a native recovery handoff; if one may be pending, leave the decision to the runtime owner unless the incident authorization explicitly accepts that loss. Observe the stop outcome, prior process exit, listener and released ownership before another start. A lost reply or deadline leaves the outcome unknown; do not retry or escalate automatically. A disruptive incident escalation requires separate explicit authorization for the re-identified process and the work it may interrupt. Forced termination is not a clean exit. *Unverified as an installed stop or escalation.*
4. After a confirmed stop, with competing starts controlled and the start checks in [step 2 above](#resume-a-codex-thread-after-confirmed-clean-exit) satisfied, start the intended managed daemon once. If this is file-limit maintenance, start it with the approved soft limit; for example:

   ```sh
   (ulimit -S -n 10240 && codex app-server daemon start)
   ```

   If it reports an existing daemon or doesn't answer, verify the current writer independently; do not stop the winner or loop. *Rehearsed 2026-10-28* for the shell limit; the installed restart is *Unverified*.
5. Verify the new managed process and its selection. An open-descriptor count measures use, not the limit. A later accepted borrow says only that the daemon answered, not that a turn or mail read ran. Leave each affected thread's reopening to its owner with explicit approval; opening may execute pending input. *Unverified as an installed maintenance procedure.*

Do not add a second supervisor or delete, archive or unlock a thread to recover it.

## Run an isolated bus for checks

A bus of your own lets you call tools, join addresses and break things without touching the running one. Calls write the ledger and consume messages, so never point a check at port 8096. There are two ways.

**Test boundary.** A check is isolated only when its state directory, ledger, ports and, for installed jobs, LaunchAgent labels and launcher are all its own, and every call is shown to reach them. Nothing else is isolated: your user account, `~/.codex`, client plugins and MCP registrations are shared, and real sessions normally stay connected to the running bus. A pass shows how the code under test and any stand-in behaved there. It is not evidence of a real client's join, wake or read, of Codex delivery, of another machine or of the installed bus.

**Check the private station.** Use a prepared checkout with the [reviewed Fluree CLI](../platforms/fluree.md#the-transaction-server) and an `openssl req` that accepts `-addext`. The tests supply their own identities, disposable ledger, authority and client. Leave installed configuration alone.

```sh
command -v fluree && fluree --version
command -v openssl && openssl version
bun --no-env-file test test/station-transport.test.ts test/peer-batch-capacity.test.ts test/viewer-investigation-page.test.ts
bun --no-env-file test test/habitat-mailbox.test.ts -t 'authenticated station|original station clients|station participants|station compact|station history|isolates station|ordinary station driver'
```

Expect both test commands to pass. The first checks private transport, query limits and viewer errors. The second exercises the CLI, hooks and viewer over a private connection. Verify these results.

- The relocated station bundle refuses a mismatched ledger, another installation’s ID and a public target file before it opens a listener. With the correct binding, verification succeeds silently. Serving prints the loopback URL. The station needs no Fluree credential.
- CLI publication through that same bundle works with and without a supplied operation. All four viewer procedures work. A fresh peek and attention leave the cursor in place.
- After lost replies and an authority replacement, both original clients recover a publication, activity change, acknowledgement and waiting read.
- Repeating a directory update after a lost response returns the original notification without sending another. A different audience with the same operation fails. A targeted bulletin reaches its audience. After an uncertain takeover or leave, the clients can verify the current owner and the pending mail survives the transfer.
- After a lost ownership reply, the compact hook stays quiet. After a transfer and restart it identifies only the new owner’s address.
- With the same Claude session ID on two installations, replacing one waiter leaves the other active. Only the intended hook receives a hint. Reading and replaying the mail commits one acknowledgement.
- A history window at the station limit succeeds. A larger window fails without a partial result. The same client can still retrieve a smaller window.
- The resident listener starts with a warning after private key revocation. The tests remove their temporary state.

*Rehearsed 2026-12-31.*

On macOS the same commands also run a relocated station against a disposable
authority and two simulated originals. Check that the ordinary station test
actually ran. A manual join should gain a recorded route only after an explicit
thread ID. Expect one queue item for each original and a resume and handback
only for the compatible one. Reading a batch should remove only its own item.
After a station restart the same read ID should return the first batch again.
The private transport test interrupts a decision and checks that the new
driver retires the old operation before issuing another.

*Rehearsed 2027-01-01 with synthetic native peers.* Verify actual turn
execution separately. A successful queue write cannot establish that.

**Check private dispatch across a writer restart.** Use the same prepared
checkout. The fixture supplies its own enrollment, disposable queue and
Fluree ledger. No signed-in Desktop is involved.

```sh
command -v fluree && fluree --version
bun --no-env-file test test/habitat-mailbox.test.ts -t 'an open station action|a station sweep'
bun --no-env-file test test/codex-home-recovery.test.ts test/mailbox-ledger.test.ts
```

The sweep should finish an idle pass in a single private request. Drop one
visit response. The next address still receives a visit, and reporting an
earlier visit cannot cover newer mail. A waiting station sees a fresh send
before the polling interval. These observations leave mail unread.

For both an enrolled Desktop and the ordinary home, expect a refused read
replay while a queue action is open and progress for a sibling. After route withdrawal, a busy helper and a wrong operation must
leave the guard open. Lose one retirement reply, then recover the original
receipt with one native write in total.

On macOS the ordinary helper must survive its parent in the fixture.
Retirement must wait for that helper to exit and report the result as
unknown without sending another input. The fixed Desktop check also
reopens the original journal without a routes file. Two checks after
simulated consumption leave the ledger head unchanged. Fresh mail can prompt
a new add on a separately admitted route. *Rehearsed 2026-12-31.*

The private dispatch test also opens a resume and a daemon start without
running Codex. A reader can acknowledge and replay during either action.
A takeover or competing action must fail until retirement. The ledger test
delays an acknowledgement over the transition from resume to queue add.
It must find no receipt for that request and the queue guard must remain
intact. *Rehearsed 2026-12-31.*

**Check the ordinary daemon.** In the same checkout run

```sh
command -v fluree && fluree --version
bun --no-env-file test test/bus.test.ts -t 'station issue|partial resume write'
bun --no-env-file test test/codex-home-recovery.test.ts -t 'ordinary station'
```

Expect a separate grant for a start, resume and closing retry. A slow
retirement must allow handback on the original connection. Losing the
retirement reply must prevent a second send until the original operation
is settled. *Rehearsed 2026-12-31* with disposable originals and simulated
daemon replies.

**Check the fixed home after retirement.** Run the home recovery test
above. An outstanding dispatch or stale revision must prevent settlement.
A confirmed submission must retain its bytes without a queue lookup. For
a reserved submission, an absent or ambiguous item or lost inspection
guard must leave the journal unchanged. A unique late match must record
the original queue ID as pending. Pickup still needs execution evidence.
A dated Stop must suppress a repeat of that input while allowing new mail.
*Rehearsed 2026-12-31.*

**A throwaway bus in the foreground**, for trying tools with the MCP Inspector. Its Fluree is in memory with no authentication, so it exists only while the commands run.

1. Start a throwaway Fluree and a `serve` against it, from the checkout.

   ```sh
   fluree server run --memory --listen-addr 127.0.0.1:18095 &
   fluree_pid=$!
   dir=$(mktemp -d)
   AGENT_BUS_DIR="$dir" bun --no-env-file apps/agent-bus/src/bin.ts initialize-installation \
     --fluree-url http://127.0.0.1:18095 --fluree-ledger check:main
   echo '{ "fluree": { "url": "http://127.0.0.1:18095", "ledger": "check:main" } }' > "$dir/config.json"
   AGENT_BUS_DIR=$dir AGENT_BUS_PORT=8196 bun apps/agent-bus/src/bin.ts serve &
   serve_pid=$!
   curl -fsS http://127.0.0.1:8196/health
   ```

   Expect `ok`. The target-bound initialization must run before writing the
   disposable config; an identity-only initialization cannot authorize a new
   ledger. *Unverified with the target-bound initializer.*

2. List the tools and call one with the [MCP Inspector](https://github.com/modelcontextprotocol/inspector). Its CLI mode prints each result as JSON.

   ```sh
   npx @modelcontextprotocol/inspector@2.12.0 --cli http://127.0.0.1:8196/mcp --method tools/list
   npx @modelcontextprotocol/inspector@2.12.0 --cli http://127.0.0.1:8196/mcp --method tools/call \
     --tool-name bus_join --tool-arg address=claude/check runtime=claude session=check cwd=$PWD
   ```

   Expect the native tools (currently 21, the toolkit in `plugins/server/mcp/bus/src/toolkit.ts`; listed in [interfaces](../architecture/interfaces.md#mcp-tools)), then a join result with a `cursor`. The Inspector exits with status 5 when a tool returns `isError`. `test/mcp-official.test.ts` makes the same kind of calls with the official TypeScript SDK on every `bun run check`. *Rehearsed 2026-10-28*, when there were ten tools, with the package from the local `npx` cache (`--offline`); a first run downloads it. The current count is read in code, not rehearsed.

3. Stop both by pid, and move the directory to the Trash.

   ```sh
   kill $serve_pid $fluree_pid
   mv "$dir" ~/.Trash/
   ```

   *Rehearsed 2026-10-28.*

**A LaunchAgent instance**, for rehearsing restarts, installs and failures. The installer takes five overrides, so an instance runs beside the real bus. Check that the label ends in `-rehearsal-<x>` before every `launchctl` command, and use only `rehearsal/…` addresses.

Do the whole rehearsal in a separate shell session, or in a subshell, so the five variables don't outlive it: left exported, they would point later CLI calls at a dead port, and a later installer run would recreate the rehearsal install. If you set them in your own shell, run `unset AGENT_BUS_DIR AGENT_BUS_FLUREE_PORT AGENT_BUS_PORT AGENT_BUS_LABEL AGENT_BUS_LAUNCHER` at cleanup.

1. Install it. The label is a prefix: the instance has `<label>` and `<label>.fluree`. It runs the code of the checkout you ran the installer from.

   ```sh
   export AGENT_BUS_DIR=/tmp/bus-check/bus AGENT_BUS_FLUREE_PORT=18295 AGENT_BUS_PORT=18296 \
     AGENT_BUS_LABEL=ai.rawr.agent-bus-rehearsal-x AGENT_BUS_LAUNCHER=/tmp/bus-check/bin/agent-bus
   ./scripts/install-launch-agents.sh
   ```

   Expect both jobs running, both ports answering and the running bus untouched. *Rehearsed 2026-10-28.*

2. Use its own `agent-bus` link, in the same session, for every other command in this runbook, with the label and ports changed.

   ```sh
   /tmp/bus-check/bin/agent-bus join --address rehearsal/one --runtime other --session one
   /tmp/bus-check/bin/agent-bus peers
   ```

   Expect the join and the peer line. *Rehearsed 2026-10-28.*

   Before running a block elsewhere that calls bare `agent-bus`, such as [recover's hook exercise](recover.md#a-claude-session-isnt-woken), verify isolation in this same shell: `AGENT_BUS_DIR`, `AGENT_BUS_PORT`, `AGENT_BUS_LABEL` and `AGENT_BUS_LAUNCHER` still name the instance, its job is running, and `agent-bus` resolves to the instance's launcher (put that launcher's directory first on this shell's `PATH`, then confirm with `command -v agent-bus`). If any of these fails or can't be shown, don't run the block. *Unverified*.

3. Remove it when you are done: unload both jobs and move their files to the Trash.

   ```sh
   launchctl bootout gui/$(id -u)/ai.rawr.agent-bus-rehearsal-x
   launchctl bootout gui/$(id -u)/ai.rawr.agent-bus-rehearsal-x.fluree
   mv ~/Library/LaunchAgents/ai.rawr.agent-bus-rehearsal-x*.plist /tmp/bus-check ~/.Trash/
   ```

   Expect both ports to stop answering and the files gone. Then end the session, or unset the five variables as above. *Rehearsed 2026-10-28* (the rehearsal ran in a session of its own).

An isolated `serve` still reads your real `~/.codex`. Don't join a Codex address on it: it would post nudges into your real threads.

## If it fails

- **A managed helper stays deferred.** Check CIM for an unfinished switch or a conflicting client. Let CIM verify recovery. Never clear a switch marker or recreate a missing lock to force admission. If a directory or file identity changed, verify the cause with the manager owner and explicitly re-enroll the affected helper settings. Keep automatic launches for that home disabled until both sides agree. Preserve manual access and [recover](recover.md) any uncertain operation. Never replace the object with `true` to silence a refusal.
- **No current Desktop inventory confirmation.** Keep new originals unjoined. A successful join can precede the first reconciliation, and a writer can stop between saving reservations and logging them. Keep every pending pair in `held` through restart, including existing holdings moving to a fixed Desktop. If an original already joined or lost its reply, settle its holding and any accepted input with the owner. Do not repeat the join. Confirm the same inventory on the new writer before changing routes. Check the new writer’s log, active configuration, enrollment marker and unchanged route file. A conflicting control or unreadable seed can disable dispatch before the inventory check. Preserve the original journal and [investigate the affected home](recover.md#when-a-fixed-desktop-has-mail).
- **Desktop route check refused.** Leave the active file in place. Check the private file permissions and the reported field against the original enrollment. One wrong generation can disable automatic delivery for every Codex home. Correct only the proposal and check it again. If the files agree but mail stays unread, [check the current grant and holder](recover.md#when-a-fixed-desktop-has-mail).

- **Station unavailable.** The writer can keep serving resident MCP when a private mount fails. Check socket ownership, file modes, certificate validity, the installation pair and exact ledger target. Identify a socket’s owner and verify it has stopped before clearing its abandoned path. Preserve unknown files and running listeners. Recheck [private discovery and a real call](deploy.md#qualify-a-packaged-station).

- A process won't start, or keeps restarting: [serve won't start](recover.md#serve-wont-start) and [Fluree won't start](recover.md#fluree-wont-start-or-the-token-isnt-enforced).
- `serve` is up but Fluree isn't answering: [Fluree is down or unreachable](recover.md#fluree-is-down-or-unreachable).
- The tunnel is down: [the tunnel](recover.md#the-tunnel-is-down).
- A session or thread isn't woken: [Claude](recover.md#a-claude-session-isnt-woken) and [Codex](recover.md#a-codex-thread-isnt-woken).
- Borrows time out: [the wedged daemon](recover.md#the-codex-daemon-is-wedged).
