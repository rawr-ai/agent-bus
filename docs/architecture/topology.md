# Topology: machines, processes and stores

Find the process, socket, or state that owns a part of Agent Bus. See [connections](connections.md) for trust, [delivery](delivery.md) for wakes, and [operate](../runbooks/operate.md) for health and logs.

## What it does

### Two machine roles

One Fluree ledger holds the shared history. Each Bus machine runs one local `serve`.

- **The bus host** runs the Fluree transaction server that holds the ledger, and its own `serve`.
- **Every other Bus machine** runs its own `serve` and forwards the Fluree port through SSH to the bus host.

Sessions and participant commands use their machine’s `serve` through MCP (rule 1). [Installation commands](interfaces.md#the-cli) can separately verify the selected history.

```mermaid
flowchart TB
  subgraph host["Bus host"]
    fluree["Fluree server<br/>127.0.0.1:8095"]
    ledger[("Ledger agent-bus:main<br/>~/.agent-bus/fluree/storage")]
    serveA["agent-bus serve<br/>127.0.0.1:8096"]
    stateA[("~/.agent-bus<br/>config.json, installation-id,<br/>.serve-binding-v1, Fluree credentials")]
    clientsA["Claude and Codex sessions,<br/>CLI, wake hooks"]
  end
  subgraph other["Other machine"]
    tunnel["SSH tunnel<br/>127.0.0.1:8095"]
    serveB["agent-bus serve<br/>127.0.0.1:8096"]
    stateB[("~/.agent-bus<br/>config.json, installation-id,<br/>.serve-binding-v1, fluree-token")]
    clientsB["Claude and Codex sessions,<br/>CLI, wake hooks"]
  end
  clientsA -- "MCP, loopback HTTP" --> serveA
  clientsB -- "MCP, loopback HTTP" --> serveB
  serveA -- "loopback HTTP: data with token,<br/>event stream" --> fluree
  serveB -- "loopback HTTP" --> tunnel
  tunnel -- "SSH local forward" --> fluree
  fluree --- ledger
  serveA --- stateA
  serveB --- stateB
```

A message sent on one machine is one ledger commit. Fluree's event stream, through the tunnel for the other machine, tells every `serve` that something changed. Each `serve` selects its own joins for wake as described in [delivery](delivery.md#rules).

### Inside one machine

The [installation service](../../services/installation/src/client.ts) owns binding, attachment and first use. The writer opens the existing ledger once. Its [Fluree provider](../../resources/store/providers/fluree/index.ts) checks the expected binding on that opening before any listener starts. The [Bus service](../../services/bus/src/client.ts) builds its mailbox and activity stores once on the verified opening. Its first guarded operation can reuse the [immutable ownership history](../../resources/store/providers/fluree/era.ts) while checking the current snapshot again.

The writer gives each plugin a separate client. [Local MCP](../../plugins/server/mcp/bus/src/index.ts) receives the interactive operations. [Reconciliation](../../plugins/server/local/reconcile/src/index.ts) receives only `wake.reconcile`, the [paired API](../../plugins/server/api/paired/src/index.ts) only `wake.scan` and the [local switch API](../../plugins/server/api/switch/src/index.ts) only `wake.switchHome`. The Bus service selects the exact procedures for each plugin. Habitat builds the client from that selection. A new procedure stays private until the service includes it.

The plugin supplies its actor when it calls `withInvocation`. The service copies the actor at that point and checks it on each privileged operation. Reusing or changing the caller’s object cannot change the role of a bound client. The paired listener verifies the signed request and the switch listener restricts access to its local socket.

On an explicitly configured [station socket](interfaces.md#private-station-reads), the same MCP plugin receives the verified installation for this request. A station is the machine where the participant runs. The resident station runs beside the writer. The service checks the join separately. It shares one address lock and one record of holding changes across stations. Open waits and hook observations belong to the requesting station. The authority schedules visits by installation. The Claude hook runs on the requesting station.

The optional [participant station](../../apps/agent-bus/src/participant-station.ts) serves the [station tools](interfaces.md#private-station-reads) over loopback, including the ownership lookup used by both compact hooks. The authority projects its existing tools for that installation and checks each invocation. The station owns local client sessions and calls the authority over a stateless connection. Its CLI and viewer calls share the resident query pool and retained rankings. It holds one private MCP client and the tool descriptions for the lifetime of its loopback listener. The authority owns the writer, the ledger binding and the decision to accept each request. The station can survive a compatible authority replacement at the same binding. During an outage the station cannot answer from local state. Deployments still use the resident path by default.

On a separately enrolled Mac, the [station driver](../../apps/agent-bus/src/station-driver.ts)
serves the default Codex home. It runs one pull loop alongside the local MCP
listener. The [station service](../../services/station/src/client.ts) owns the
native intent, execution and proof that each attempt ended. The authority owns
eligibility, address exclusion and the ledger. Only [private dispatch](interfaces.md#private-station-dispatch)
can authorize a native action. Fixed Desktop execution stays with the resident.

A remote working directory has no meaning on the writer's filesystem. A private join omits origin. When a resident request uses an existing join, the service looks up its stored path only if the join belongs to this installation.

The four clients share one writer. The [coordination provider](../../resources/coordination/providers/memory/index.ts) supplies one object per writer. The service uses that object to share the mailbox locks, wake evidence, ranked query state and native switch binding across clients. Clients sharing it must use the same store and native provider.

The [local host](../../apps/agent-bus/src/local-host.ts) binds HTTP before attempting the optional private sockets. A socket conflict leaves HTTP available. The resident and station HTTP listeners drain concurrently. The paired scanner must finish cleanup before the provider releases the store.

Each machine runs the clients its users need. A desktop SSH project opens a Codex thread on the SSH host through Codex's own proxy. The thread then reaches the remote machine's local Bus.

```mermaid
flowchart TB
  cc["Claude Code session<br/>desktop app or terminal"] -- "child process" --> hook["claude-wake hook<br/>~/.local/bin/agent-bus"]
  cli["agent-bus CLI<br/>join, publish, peers"]
  interactive["Antigravity or other interactive MCP client"]
  app["ChatGPT desktop app"] -- "stdio" --> desk["Codex desktop app-server<br/>Local threads"]
  tui["codex TUI"] -- "unix socket" --> daemon["Codex daemon<br/>TUI and SSH-project threads"]
  remote["The other machine's<br/>desktop app"] -- "SSH" --> proxy["codex app-server proxy"]
  proxy -- "unix socket" --> daemon
  serve["agent-bus serve<br/>127.0.0.1:8096"]
  cc & hook & cli & interactive & desk & daemon -- "MCP, loopback HTTP" --> serve
  serve -- "stdio: thread/queue/list, add, delete,<br/>thread/read" --> own["serve's Codex app-server<br/>one per post or removal"]
  serve -- "daemon control socket: borrow" --> daemon
  codexhome[("~/.codex<br/>rollouts, state_5.sqlite,<br/>queue_1.sqlite, thread-writer-locks/")]
  desk --- codexhome
  daemon --- codexhome
  own -- "storage: queue reads, inserts<br/>and deletes" --> codexhome
```

The transports, in short:
- **Loopback HTTP:** every MCP call to `serve` (`/mcp`), and `serve`'s calls to Fluree (directly on the bus host, through the tunnel elsewhere).
- **stdio:** the desktop app to its own app-server, and `serve` to the short-lived app-server it starts each time it posts a Codex nudge or removes one.
- **Unix socket:** the `codex` TUI and `codex app-server proxy` to the Codex daemon's control socket, `~/.codex/app-server-control/app-server-control.sock`. `serve` also connects to it, briefly, to borrow a thread ([delivery](delivery.md#codex-threads)).
- **SSH tunnel:** another machine's `serve` to the bus host's Fluree (`ssh -N -L 127.0.0.1:8095:127.0.0.1:8095`).
- **SSH proxy:** the desktop app's SSH project, which runs `codex app-server proxy` on the SSH host and so reaches that host's daemon. It is Codex's own connection, not the bus's; the bus only sees the thread as a daemon thread on the SSH host.
- **Hosted peer:** where one is connected, MCP over HTTPS from the client to an HTTPS front its installation owns, then loopback HTTP to the peer, and from the peer one more loopback MCP exchange with `serve` (next section).

### The optional hosted peer

An installation may run one more process beside `serve`: the private hosted peer, which lets authorized interactive ChatGPT conversations take part in the bus. It is a separate process with its own authentication and state, not part of `serve`, and the public installer neither installs nor starts it. Who may use it, what it exposes and how it binds a conversation to an address are in [connections](connections.md#private-hosted-peer); the tools it projects are in [interfaces](interfaces.md); what has been observed of its host is in [platforms](../platforms/mcp-openapi.md).

```mermaid
flowchart LR
  chat["ChatGPT conversation"] -- "MCP over HTTPS,<br/>OAuth bearer token" --> front["HTTPS front<br/>owned by the installation"]
  subgraph machine["The machine that runs the peer"]
    subgraph peerproc["Hosted peer process (apps/private-peer/)"]
      host["Shared mcp-openapi host library<br/>MCP SDK and FastMCP, OAuth"]
      adapter["Peer adapter, written with Effect<br/>identity, grants, projected tools"]
      client["Effect MCP client<br/>fresh per call, checks the Bus version"]
      host --> adapter --> client
    end
    pstate[("Private files named by its configuration<br/>configuration, principal grants,<br/>session key, OAuth token storage")]
    serve["agent-bus serve<br/>Effect MCP server, loopback, no OAuth"]
  end
  front -- "loopback HTTP" --> host
  client -- "MCP, loopback HTTP" --> serve
  peerproc -. "HTTPS: OAuth flow and<br/>token holder lookup" .-> idp["Identity provider"]
  peerproc --- pstate
  serve -- "append and read" --> ledger[("The ledger")]
```

- **Process ownership.** The [private entry](../../apps/private-peer/src/main.ts) loads the pinned HTTP host and owns process signals. The [Habitat app](../../apps/private-peer/server.ts) selects one [profile](../../apps/private-peer/runtime/profiles/peer.ts). Both profiles acquire identity and loopback forwarding. Only Events opens the existing [SQLite watch store](../../resources/watches/providers/sqlite/store.ts), before identity discovery. The [hosted service](../../services/hosted/src/service/modules/access/model/policy/authority.ts) decides when a ticket can be reused, replaced or resolved. The provider serializes observations and checks the revision before committing a replacement. The host owns OAuth, routes, skills, tool dispatch and Events transport. Shutdown waits for the host to drain before releasing its resources. A recorded provider close failure makes the process fail.
- **One Bus domain implementation.** The peer holds no Bus logic and no store access. Each admitted call becomes an ordinary MCP exchange with the machine's `serve`, which applies the same ownership, cursors and locks as for a local session.
- **The external MCP server is the host library, not Effect.** The shared `mcp-openapi` library, built on the MCP SDK and FastMCP, owns the public MCP endpoint, HTTP admission and the OAuth flow. The [app](../../apps/private-peer/src/tools.ts) projects the hosted tools and [Events](../../apps/private-peer/src/events.ts). The [hosted service](../../services/hosted/src/client.ts) determines which arguments must come from the verified conversation and checks watch evidence ([connections](connections.md#rules)). The [loopback provider](../../resources/forwarding/providers/loopback/client.ts) checks the writer version and required capabilities before dispatch through Effect’s MCP client. `serve` itself is Effect's MCP server on loopback, with no OAuth.
- **A shared library, not a shared process.** Other products build their own hosts from the same library; each runs in its own process with its own configuration and OAuth state. Nothing the peer holds is shared with them or with `serve`.
- **Separate identity state.** The peer's configuration, principal grants, conversation session key and OAuth token storage are private files that its configuration names. They are not part of `~/.agent-bus`'s own state, `serve` never reads them, and a Bus release or rollback does not carry them ([deploy](../runbooks/deploy-hosted-peer.md#when-a-hosted-peer-is-connected)).

### Processes

The table shows installer defaults. Another service manager can run Fluree on the same endpoint with a different job and volume. That manager controls the process, resource limits and restart policy. [Identify the Fluree operator](../runbooks/operate.md#identify-the-fluree-operator) before changing the service.

| Process | Runs on | Started by | Reached over | Log |
| --- | --- | --- | --- | --- |
| Fluree server | Bus host | LaunchAgent `ai.rawr.agent-bus.fluree` | HTTP, `127.0.0.1:8095` | `~/.agent-bus/fluree.log` |
| SSH tunnel | Other machines | LaunchAgent `ai.rawr.agent-bus.tunnel` | Listens on `127.0.0.1:8095` | `~/.agent-bus/tunnel.log` |
| `agent-bus serve` | Every Bus machine | LaunchAgent `ai.rawr.agent-bus`, through the managed `~/.local/bin/agent-bus` launcher | HTTP, `127.0.0.1:8096` (`/mcp`, `/health`) | `~/.agent-bus/agent-bus.log` |
| `serve`'s Codex app-server | Every machine serving Codex peers (the Bus release’s pinned CLI by default; `serve --codex` replaces it) | `serve`, on every attempt that reaches the post (whether or not it adds a nudge) and on every removal; ended before the address's lock is released | stdio | Into `serve`'s log, on failure |
| `claude-wake` hook | Every machine | Claude Code, in the background at `SessionStart`, `Stop` and `StopFailure` | Calls `serve` over HTTP | Its nudge goes to the session; nothing is logged |
| `agent-bus join`, `publish`, `peers` | Any machine | A shell | Calls `serve` over HTTP | — |
| Codex desktop app-server | Every machine with the desktop app | The ChatGPT desktop app | stdio, from the app | The app's logs |
| Codex daemon | Any machine with Codex | Codex itself ([how](../platforms/codex.md#the-daemon)), or `serve` when it borrows a thread and finds none; nothing starts it at boot | The control socket | Codex's own log ([platforms: Codex](../platforms/codex.md#the-daemon)) |
| Hosted peer (optional) | The machine its installation chooses, beside that machine's `serve` | The installation's own service, from a private bundle (`scripts/build-private-peer.ts`); not the public installer | HTTP on a configured loopback port; reachable from outside only by whatever HTTPS front the installation puts before it | Its service's own log |
| Viewer (optional) | The machine running the local viewer and its upstream `serve` | The operator, in the foreground or as a separate viewer LaunchAgent | Browser HTTP on loopback. The viewer reaches `serve` over MCP | [Viewer runbook](../runbooks/viewer.md) |

Each LaunchAgent keeps its process alive (`KeepAlive`, restarted at most every 10 s) and sets `AGENT_BUS_DIR` and `AGENT_BUS_PORT`. `scripts/install-launch-agents.sh` writes them ([install](../runbooks/install.md)). The managed `~/.local/bin/agent-bus` launcher binds the repository-pinned host Bun to either the canonical checkout’s entry point or an immutable release’s bundled CLI and sealed configuration. Application updates reuse that executable. Both the hook and the `serve` LaunchAgent invoke it; [deploy](../runbooks/deploy.md) changes that binding without moving the store. How to restart a process and read its log is in [operate](../runbooks/operate.md).

### Where state lives

| State | Where | Written by | What it is |
| --- | --- | --- | --- |
| The ledger | The server's registered storage volume. The installer defaults to `~/.agent-bus/fluree/storage` with the project in `~/.agent-bus/fluree/.fluree` | The Fluree server, for every machine's `serve` | Every message and presence entry, append-only, in ledger `agent-bus:main`. [Messaging](messaging.md) gives its model |
| Mailbox positions | The ledger | The installation holding each address | The latest start or acknowledgement for each exact address, in the same history as its presence and mail ([messaging](messaging.md#rules)) |
| Serving binding | Each machine: `~/.agent-bus/.serve-binding-v1` | First creation, explicit attachment, or a verified upgrade handoff | Exact identity, target, incarnation, ownership era and native history anchor for `serve`; it never advances with mailbox writes. Retained predecessor fences and transition proofs are operator evidence, not startup state |
| [Rex links](messaging.md#local-rex-links) | Optional, `rex/links.sqlite` under this machine’s Bus directory | Installation service | Enrollment, active pairs and retired operations. The original directory and file identity, installation and ledger incarnation must still match. Owner-only modes 0700 and 0600. No second mailbox or resident process. |
| Native delivery identity | Each machine: `~/.agent-bus/installation-id` | The initialization command | Random identity initialized once and retained across restarts. Keep it with that installation's state and do not copy it to another installation |
| `config.json` | Each machine: `~/.agent-bus/config.json` | The installer, only when absent | The Fluree URL and ledger. `serve` won't start without it |
| `fluree-token` | Each machine: `~/.agent-bus/fluree-token`, mode 0600 | The installer; copied over `scp` to other machines | The bearer token for Fluree's data and admin APIs |
| `fluree-key.json` | Bus host: `~/.agent-bus/fluree-key.json`, mode 0600 | The installer | The key the Fluree server trusts tokens from |
| The launcher | Each machine: `~/.local/bin/agent-bus` | The installer | Managed executable binding source or one exact release; used by the hook and `serve` |
| Releases | Each machine: `~/.local/share/agent-bus/releases/<id>/` | The release builder; copied intact to another machine | Read-only manifest, runtime, bundles, installer and versioned plugin; no store, configuration or credentials |
| Release bindings | Each machine: `~/.local/share/agent-bus/bindings/` | The installer and release tool | Retained previous launcher/viewer bindings and any unfinished viewer-start marker |
| Release marketplace | Optional, each machine: `~/.local/share/agent-bus/marketplace/` | The release tool, when plugins are not distributed through `rawr-hq` | A real directory with a `plugin` symlink to the selected release; absent when clients install `agent-bus@rawr-hq` instead |
| The plugin | Each machine: Claude Code's, Codex's and Antigravity's plugin directories | Each client's native plugin command or Habitat sync | Hook manifests (Claude Code and Codex) and the agent skill, from `rawr-hq`, source or the selected release; installed equality does not prove adoption by a running session |
| `serve`'s memory | Each machine | `serve` | Address locks, hook observations, waiters, last-call information, empty-scan hints, and the [native wake state](delivery.md#rules). It also holds search rankings for later pages until their 10-minute expiry. A restart clears this state. Unread mail can wake again and held search cursors are refused. See [search limits](interfaces.md#limits) |
| Hosted peer state | The machine that runs the peer, at private paths named by its configuration | The operator and private host | Configuration, principal grants, conversation session key, OAuth token storage, and optional Events and watch state. See [hosted admission](connections.md#private-hosted-peer) and the [Events state contract](interfaces.md#hosted-events) |
| Viewer observations | The local viewer and browser | The viewer process and browser | Bounded query results and current reading state. The browser persists only its appearance preference. See [viewer](viewer.md#rules) |
| Codex state | The default `~/.codex` and any [explicitly enrolled Desktop homes](interfaces.md#configuration-and-environment) on that installation | The Codex app-servers; `serve`'s app-server only lists, adds to and deletes its own nudges from the queue, and reads a thread's record | Rollouts, the thread index, the queue and the writer locks. [Platforms: Codex](../platforms/codex.md#what-codex-keeps-where) describes them |

`~/.agent-bus` is `AGENT_BUS_DIR` when that is set, and `serve`'s port is `AGENT_BUS_PORT` (8096 by default).

## Rules

1. **One `serve` per machine.** It is the only running service that reads or writes the store for that machine's sessions, and it keeps the locks and empty-scan hints. Sessions, ordinary CLI calls, the Claude hook and any hosted peer are MCP clients of it and never open the store.
2. **One ledger, on one Fluree transaction server on the bus host.** Every machine's `serve` writes to it over HTTP. Other machines run no Fluree.
3. **Servers listen on loopback only.** Fluree is on `127.0.0.1:8095` and `serve` on `127.0.0.1:8096`. Nothing listens on a network address. A hosted peer also binds loopback only; any external HTTPS front is the installation's own, not installed by the bus.
4. **Another machine reaches Fluree only through an SSH tunnel,** on the same local port, so its `config.json` names the same URL as the bus host's.
   An optional [private wake scan](delivery.md#reusing-a-native-mailbox-scan) uses a separate Unix socket forward to the existing writer on the bus host. The only operation is a pinned read. Neither an MCP tool nor a general query endpoint is exposed. The two writers authenticate the request and its response with a dedicated shared key bound to the build, installation pair, ledger and incarnation. A fresh nonce and the request's receipt basis bind each reply to one attempt.
5. **Native queues and hooks stay local to their installation.** The wake-selection rule is in [delivery](delivery.md#rules).
6. **The ledger is the Bus's durable message store.** Mailbox positions, wake state and held search rankings carry no message text. A held ranking stores entry ids, scores and node names. Each page reads its messages from the ledger, and a client such as the viewer can hold bounded query results.
7. **`serve` and the hook use the same managed launcher.** Source and runtime changes are controlled together at deploy ([deploy](../runbooks/deploy.md)). A release binds exact immutable files, not a moving `current` link. Already-running hooks retain their loaded code and runtime until they rearm; keep every release still named by a process, binding or rollback record.
8. **Each ledger instance contains its own mailbox positions.** A replaced history does not inherit them ([messaging rule 11](messaging.md#rules)).
9. **A named ledger is not an authorized store.** Before listening, `serve` checks the installation identity and exact configured target against its serving binding, opens the ledger existing-only, and verifies the incarnation, active ownership era and exact historical commit. It never treats missing evidence as a new installation. Installation checks existence, creates and reopens through the same store adapter. Only a current-format exclusive targeted first-create reservation permits one conflict-safe create. A failed existence check leaves the reservation unspent. An explicit answer that the target exists spends the reservation without attaching. Older unspent grants do not carry forward. New attachments to existing history require an independent anchor and explicit operator action. An already verified native era-1 bootstrap can carry forward its original incarnation.

## Why

- **One ledger on one transaction server.** The server orders every commit, so all machines share one log and a cursor is the last commit `t` read. Internal readers use commit history; queries read a pinned commit through a read-only gateway ([interfaces](interfaces.md#bus_queries)). The other machine needs only a tunnel.
- **One `serve` per machine.** Locks, hints and the marks of what was last woken live in the process. The ledger fences conflicting acknowledgements, not duplicate local nudges, so the design still has one.
- **Loopback and a tunnel.** Nothing needs to listen beyond its own machine, so nothing does. SSH authenticates the other machine, and the Fluree token still applies on top ([connections](connections.md)).
- **One explicit installed binding.** Source installation supports bootstrap and development; a release removes the running bus's dependence on a checkout or its dependencies. Both use one launcher, independent of ambient `PATH`. Release verification anchors the complete cohort to an externally recorded manifest digest, not merely to its own claims.
- **Keep a single mailbox store.** Local installation records, including Rex links, cannot serve mail. Once every machine ran on Fluree, a fallback store doubled what had to stay correct, for a fallback nothing used. JSONL stays only as test support (see Limits).

## Limits

| Gap | Status |
| --- | --- |
| Unit tests run on a JSONL ledger, plus the Fluree suites when the `fluree` CLI is installed. Fluree is also covered by `bun run qualify:fluree` and live use | **Accepted** |
| Nothing but the port a `serve` binds keeps a second one off a machine: another `serve` on a different `AGENT_BUS_PORT` against the same ledger would have its own locks and marks | **Known limit** (inferred from the code) |
| A restart clears native wake state, so eligible unread mail can wake again. It also ends held search rankings, whose next pages are then refused | **Accepted** |
| A binding change reaches newly started hooks immediately and `serve` only at its restart; waiting hooks retain their loaded cohort | **Known limit** |
| Launcher, viewer and plugin selection are separate changes; failure between them can leave split bindings | **Known limit**; inspect per-surface agreement and restore one reviewed cohort ([deploy](../runbooks/deploy-activate.md#release-rollback-and-partial-failure)) |
| A normal serving binding proves a history floor, not that a restored copy has every later commit | **Known limit**; deliberate restore also verifies the last independently known cut and checks pending mail and acknowledgements ([recovery](../runbooks/recover.md)) |

## Rests on

- [Fluree: the transaction server](../platforms/fluree.md#the-transaction-server) (one server orders the commits; restart and catch-up) and [the event stream](../platforms/fluree.md#the-event-stream) (what wakes each `serve`).
- [Codex: the app-servers on a machine](../platforms/codex.md#the-app-servers-on-a-machine), [what Codex keeps where](../platforms/codex.md#what-codex-keeps-where), [the daemon](../platforms/codex.md#the-daemon) and [SSH projects](../platforms/codex.md#across-machines-ssh-projects).
- [Bun: runtime and TOML](../platforms/bun.md) (runtime selection and parsing behavior).
- [Claude Code: hooks](../platforms/claude-code.md#hooks) and [plugins](../platforms/claude-code.md#plugins) (where the hook runs and what a plugin copies).
- [Owned direct-tool MCP host](../platforms/mcp-openapi.md#direct-host-and-http-admission) (the hosted peer's host library, as observed).

## History

- [Station delivery](../frames/station-delivery.md) runs the station beside its native consumer.

- [Fixed station dispatch](../frames/station-dispatch.md) records the split between local execution and shared authority.

The frames that made these choices are indexed in [frames](../frames/README.md):

- [One authority, local execution](../frames/one-authority.md) compares this installation with a proposed replacement. The two writers remain in service during development.
- [Station read](../frames/station-read.md) records a disposable authority update and lost-reply check.
- [Participant station](../frames/station-client.md) records the independent client, binding and two-machine check.
- [Station queries](../frames/station-queries.md) records a viewer and CLI sharing a writer with resident clients.
- [Station writes](../frames/station-writes.md) compares session ownership and checks lost write replies against durable receipts.
- [Habitat private peer](../frames/habitat-peer.md) records process isolation and shutdown checks.
- [Stable native delivery](../frames/stable-native-delivery.md): explicit initialization and retained local installation identity.
- [Mailbox transition retirement](../frames/mailbox-transition-retirement.md): ledger-backed startup binding and separate recovery freshness.
- [Release packaging](../frames/release-packaging.md): immutable source-independent cohorts and retained source rollback.
- [simplification-pass](../frames/simplification-pass.md): Fluree as the only production store, JSONL as test support.
- [one-codex-route](../frames/one-codex-route.md): one `serve` per machine, and `serve` no longer connecting to the daemon to deliver.
- [claude-wake](../frames/claude-wake.md) and [finish-swap](../frames/finish-swap.md): the hook, the launcher link and the one-file plugin.
- [codex-wake](../frames/codex-wake.md): the two Codex app-servers on a machine, and SSH projects.
- [agent-bus-toolchain-upgrade](../frames/agent-bus-toolchain-upgrade.md): the managed runtime binding and its qualification.
- [search-retained-selection](../frames/search-retained-selection.md): search rankings held in `serve`'s memory for a traversal's later pages.
- [private-chatgpt-web-mcp](../frames/private-chatgpt-web-mcp.md) and [hosted-chatgpt-peer](../frames/hosted-chatgpt-peer.md): the hosted peer as a separate process that forwards to loopback `serve`.
