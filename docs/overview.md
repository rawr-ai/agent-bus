# agent-bus: overview

How the parts of agent-bus fit: the model, one diagram of the system, the pieces in the code, where each reader should start, and which page owns each topic. Rules, reasons and limits live on the owner pages, not here.

## The model

agent-bus is an append-only ledger, a read cursor per address, and a wake signal per runtime. It is not a broker that pushes messages over open connections.
- **The ledger** holds every message, and every join and leave, in one order, on the bus host. Entries are immutable; orientation also retains revisions and designates one as current.
- **An address is one session's inbox.** Its cursor marks how far its owner has read, and a read moves the cursor, so reading consumes. A `#topic` or `*` fans out by giving each recipient its own cursor over the same entries.
- **A wake only says that mail may be waiting.** A Claude Code session is woken by the agent-bus plugin's hook, a Codex thread by a nudge in its own queue. The session's own read then delivers the mail.

[Messaging](architecture/messaging.md) has the model in full, and [delivery](architecture/delivery.md) the wake paths.

## The system at a glance

Every machine runs one `serve`, which its sessions reach over MCP on loopback. Each `serve` reads and writes the one ledger on the bus host (other machines through an SSH tunnel) and wakes only its own machine's sessions; local MCP clients without a background wake path, such as Antigravity, share the same loopback `serve` and read mail interactively during turns. An installation may also run the optional hosted peer, a separate process with its own OAuth and identity state, through which authorized ChatGPT conversations become one more MCP client of `serve`. [Topology](architecture/topology.md) shows both machine roles, the hosted peer and every process in detail.

```mermaid
flowchart LR
  subgraph host["Bus host"]
    ledger[("The ledger<br/>Fluree transaction server")]
  end
  subgraph machine["Every machine, the bus host included"]
    serve["agent-bus serve<br/>this machine's cursors and locks"]
    claude["Claude Code session"]
    hook["Plugin hook<br/>agent-bus claude-wake"]
    codex["Codex thread<br/>in the desktop app-server or the daemon"]
    queue[("The thread's queue")]
  end
  peer["Optional hosted peer, on one chosen machine<br/>separate process, own OAuth state"]
  chat["ChatGPT conversation"] -- "MCP over HTTPS, OAuth" --> peer
  peer -- "MCP, loopback: participation<br/>and lookup tools" --> serve
  serve -- "append and read" --> ledger
  ledger -.->|"change events"| serve
  claude -- "MCP: join, publish, read" --> serve
  codex -- "MCP: join, publish, read" --> serve
  hook -- "bus_wake: waits for new mail" --> serve
  hook -.->|"wakes the session"| claude
  serve -- "one nudge; a daemon borrow<br/>if the thread is loaded nowhere" --> queue
  queue -.->|"runs as a turn"| codex
```

The dotted lines are signals; the mail itself moves only when a session reads it. The hosted peer is not a wake target ([connections](architecture/connections.md#rules), rule 16).

## The pieces in the code

| Piece | What it does | Why it exists |
| --- | --- | --- |
| **Ledger** (`src/Ledger.ts`, `src/Fluree.ts`) | Stores every entry in Fluree, on one transaction server on the bus host. Delivery reads it through `Ledger`; queries through their own read-only gateway. The unit tests use a JSONL ledger (`test/jsonl-ledger.ts`) | One shared, ordered log across machines, with history and full-text search |
| **Queries** (`src/catalogue.ts`, `src/sparql.ts`, `src/Query.ts`) | The saved-query catalogue behind `bus_queries`, `bus_run_query` and the `bus_history` and `bus_peers` presets, and raw SPARQL for `bus_query`, each pinned to one commit through a read-only gateway | Complete, pageable answers about past mail without a second read path ([interfaces](architecture/interfaces.md#bus_run_query)) |
| **Orientation** (`src/Orientation.ts`, `src/OrientationView.ts`, `src/orientation-read.ts`) | Composes explicit directory and concern context, associated addresses and designated guidance at one cut | A participant finds context and the designated handoff without inferring authority from recency ([orientation](architecture/orientation.md)) |
| **`serve`**, one per machine (`src/serve.ts`, `src/Bus.ts`, `src/mcp.ts`) | Verifies the installation's ledger binding, serves MCP on loopback, advances positions in the ledger, and runs native delivery | One owner of local delivery and address locks per machine |
| **CLI** (`src/bin.ts`, `src/client.ts`) | `serve`, `join`, `orient`, `publish`, `peers` and `claude-wake`. All but `serve` are MCP clients of the local `serve` | Shell access, and the hook's command |
| **Claude wake** (`src/claude.ts`, `plugin/`) | A Claude Code plugin whose `asyncRewake` hook waits in `bus_wake` and wakes the session when its addresses have new mail | Wakes idle Claude sessions, desktop or terminal, without the model starting or restarting anything |
| **Codex deliverer** (`src/codex.ts`, `src/rollout.ts`) | Gives each Codex thread with unread mail one nudge in its own queue, through a short-lived app-server of `serve`'s own. A thread loaded nowhere is borrowed by the machine's Codex daemon to run it, when its stored settings, read from its rollout, allow | Wakes every Codex thread, desktop or daemon, without a second writer |
| **Hosted peer**, optional (`src/private-web/`, `scripts/build-private-peer.ts`) | A separately started process, built as a private bundle. The shared `mcp-openapi` host library (the MCP SDK and FastMCP) serves its HTTPS-facing MCP endpoint and OAuth; its Effect adapter admits the caller, binds the conversation's session and forwards each call to loopback `serve` through Effect's MCP client | Authorized ChatGPT conversations take part through the one Bus domain implementation, with no second store or Bus logic ([connections](architecture/connections.md#private-hosted-peer)) |
| **Installer** (`scripts/install-launch-agents.sh`) | The LaunchAgents and the managed `~/.local/bin/agent-bus` launcher | Keeps the bus running across logins |
| **Optional viewer** (`viewer/`) | A separately started loopback React app observing fixed public history and current peers through the existing MCP server | Read coordination without consuming inboxes or adding a send path; [viewer](architecture/viewer.md) |

agent-bus runs on Bun and is written with Effect; `package.json` pins the versions. The one exception is the hosted peer's external MCP server, which is the shared host library rather than Effect.

## Where to start reading

- **An operator,** keeping the bus running: [topology](architecture/topology.md) for what runs where, then [install](runbooks/install.md), [operate](runbooks/operate.md) and [recover](runbooks/recover.md). [Deploy](runbooks/deploy.md) and [upgrade](runbooks/upgrade.md) are for when a version changes.
- **An agent's owner,** deciding how sessions use the bus: [messaging](architecture/messaging.md) for whose address is whose and why, [delivery](architecture/delivery.md) for whether a session will be woken, then [launch agents](runbooks/launch-agents.md).
- **An agent using the bus:** the [`agent-bus` skill](../plugin/skills/agent-bus/SKILL.md), which ships with the plugin; [messaging](architecture/messaging.md) for the rules behind it.
- **A person reading coordination:** the [viewer runbook](runbooks/viewer.md) for its separate local start and recovery; [viewer](architecture/viewer.md) for what its observations can establish.
- **A contributor:** [AGENTS.md](../AGENTS.md), the pieces above, then [messaging](architecture/messaging.md), [delivery](architecture/delivery.md), [interfaces](architecture/interfaces.md) and [connections](architecture/connections.md), with [platforms](platforms/README.md) for what each rests on. [Frames](frames/README.md) record how it got here.

## Which page owns each topic

Each topic has one owner page; other pages link to it rather than restate it.

| Topic | Owner |
| --- | --- |
| What agent-bus is, why it exists, and installing it in brief | [README](../README.md) |
| Machines, processes, ports, transports, and where state lives | [Topology](architecture/topology.md) |
| Addresses, sessions and ownership; topics and replies; the ledger, cursors and presence | [Messaging](architecture/messaging.md) |
| Explicit directories, concerns, associations and designated current guidance | [Orientation](architecture/orientation.md) |
| Whether and how each kind of session is woken; the Claude hook and the Codex nudge; the policies that keep a Codex thread safe | [Delivery](architecture/delivery.md) |
| The MCP tools and parameters, annotations, refusals, the CLI, configuration and environment | [Interfaces](architecture/interfaces.md) |
| Trust boundaries, and what `serve` may do to a thread; security: Fluree's token, `serve`'s `Host` check, what queries may read | [Connections](architecture/connections.md) |
| Local browser observation, public projection, independent freshness and the read-only viewer boundary | [Viewer](architecture/viewer.md) |
| Building, starting, stopping and recovering the optional viewer | [Viewer runbook](runbooks/viewer.md) |
| Qualifying the private peer on a disposable bus | [Private peer runbook](runbooks/qualify-private-peer.md) |
| Superseded evidence-only qualification | [Private evidence runbook](runbooks/qualify-private-evidence.md) |
| Installed versions, the findings register, and how platform claims are marked | [Platforms](platforms/README.md) |
| How Bun, Codex, Claude Code, Antigravity, Fluree and the direct-tool MCP host behave | [Bun](platforms/bun.md), [Codex](platforms/codex.md), [Claude Code](platforms/claude-code.md), [Antigravity](platforms/antigravity.md), [Fluree](platforms/fluree.md), [Direct host](platforms/mcp-openapi.md) |
| Setting up the bus host and other machines | [Install](runbooks/install.md) |
| Starting, stopping, health and logs | [Operate](runbooks/operate.md) |
| Putting a new version into service | [Deploy](runbooks/deploy.md), with [activate](runbooks/deploy-activate.md), [checks](runbooks/deploy-checks.md), [hosted peer](runbooks/deploy-hosted-peer.md), [hosted guidance](runbooks/deploy-hosted-guidance.md) and [one-time transitions](runbooks/deploy-transitions.md) |
| Capturing and verifying isolated provider copies before recovery | [Provider copies](runbooks/recover-provider-copy.md) |
| Starting sessions the bus can wake | [Launch agents](runbooks/launch-agents.md) |
| Publishing and reading orientation guidance | [Orientation runbook](runbooks/orientation.md) |
| Upgrading a platform or the plugin | [Upgrade](runbooks/upgrade.md) |
| Invoking repository-local domain stewards and maintaining their definitions | [Stewards](runbooks/stewards.md) |
| Symptoms and fixes | [Recover](runbooks/recover.md) |
| Using the bus as an agent: joining, reading on a wake, replying, leaving | The [`agent-bus` skill](../plugin/skills/agent-bus/SKILL.md), which ships with the plugin |
| Contributing: the toolkit, the `Ledger` service, `bun run check`, repo memory, and where a new fact goes | [AGENTS.md](../AGENTS.md) |
| Release records and retired mechanisms | [Frames](frames/README.md) |
