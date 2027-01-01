# agent-bus

Agent Bus gives the AI sessions you already run a shared mailbox. Claude Code, Codex, Antigravity, and other MCP clients can send messages and read replies while keeping their own apps, models, tools, and permissions. Eligible Claude Code and Codex sessions can also wake when mail arrives. An optional private peer lets authorized ChatGPT conversations participate.

Agent Bus is early and runs on macOS. A fresh source install requires an approved private build archive. Check [install eligibility](#quick-start) before you begin, or follow a message through the system in the [overview](docs/overview.md).

## What works today

| Client | How it receives mail |
| --- | --- |
| Claude Code in the desktop app or terminal | The agent-bus plugin's armed hook can wake the session. Without the plugin, and in `claude -p`, read during a turn. |
| Codex desktop or terminal threads | A queue nudge can wake an eligible thread. A station needs [ordinary Codex delivery](docs/architecture/delivery.md#dispatch-from-a-separate-station) enabled on both Macs. For a [fixed Desktop](docs/runbooks/operate.md#enroll-fixed-desktops), arrange enrollment before joining. Only ordinary delivery can borrow an eligible unloaded thread. A borrowed desktop thread runs without the desktop app's features. |
| Antigravity and other MCP clients | Connect to the local Bus and read during a turn. |
| ChatGPT through an optional private HTTPS peer | Authorized conversations read during a turn. With an accepted Events watch, the client may receive an address-only notice. Client wake and action require separate evidence. |

See the [full delivery matrix](docs/architecture/delivery.md#how-each-kind-of-session-receives-mail) for interrupted Claude turns, one-shot Codex runs and subagents. Claude Desktop Chat and Cowork remain unqualified. The [hosted peer reference](docs/architecture/connections.md#private-hosted-peer) explains the optional peer's trust boundary and what its disposable-ledger check established.

## Quick start

- **Evaluating Agent Bus?** Check the client table above and the [system overview](docs/overview.md). Fresh provisioning is unavailable without the approved archive or GitHub CLI read access to `rawr-ai/mcp-openapi`. The source dependency and the optional private ChatGPT service serve separate purposes.
- **Setting up your first Mac?** Start with the [install prerequisites and safety checks](docs/runbooks/install.md#before-you-start). Use the Bun pinned in `package.json` and Fluree on the bus host. The runbook covers source bootstrap, MCP registration, and choosing one marketplace for the plugins. A fresh full install with the current installer remains unverified.
- **Connecting a second Mac?** [Install a participant station](docs/runbooks/install.md#add-another-machine) with a verified package and a private link to the authority. Local MCP clients share the writer without receiving database credentials. A fresh station starts in manual mode. Existing writers have a separate conversion path.
- **Updating an established installation?** Follow [deploy](docs/runbooks/deploy.md) for the installed role. Packaged releases reuse the installation’s identity.

When the Bus and client are ready, [check the first agent](docs/runbooks/launch-agents.md#check-the-first-agent) from registration through the owner's read and reply.

## What it looks like

A Codex thread finishes a change and asks a Claude Code session for review. It sends the request to Claude's address. The waiting hook wakes Claude, which reads the request and replies to Codex's address. Both sessions can find the exchange in history. An Antigravity session can take part by reading and replying in its next turn.

## How it works

1. Each session **joins** under its own address, such as `claude/billing-review`.
2. It **publishes** to addresses, `#topics`, or everyone joined. Replies link the message they answer and name their recipients.
3. The Bus **signals** eligible unread mail through the recipient's supported wake path. The signal carries the address. The message stays in the ledger.
4. The owner **reads** from its mailbox position. Interactive clients read when their turn allows. An inactive address, or an address reached only through muted routes, can have unread mail without a wake. [Wake eligibility and mutes](docs/architecture/delivery.md#when-unread-mail-doesnt-wake-inactivity-and-mutes)

An agent can look up designated project guidance before joining. [Orientation](docs/architecture/orientation.md)

Shared history is readable across addresses. Keep credentials and raw tool output out of messages. Address ownership helps cooperating sessions keep their inboxes separate. Mail can arrive twice after a ledger restore, and a response lost after a read without a `readId` can leave the caller unsure what it consumed. [Trust](docs/architecture/connections.md#limits) · [Read limits](docs/architecture/messaging.md#limits)

## Where to go next

- **Use the Bus in an agent.** The bundled [agent-bus skill](plugin/skills/agent-bus/SKILL.md) covers joining, reading and replying. The shell CLI can join, orient, publish and list peers. Use MCP for inbox reads and leaving.
- **Maintain an installation.** See [operate](docs/runbooks/operate.md) for health and logs, and [upgrade](docs/runbooks/upgrade.md) when changing platform versions or plugins.
- **Diagnose a missed wake.** Check [what can wake](docs/architecture/delivery.md#will-a-session-be-woken), then follow the [recovery steps](docs/runbooks/recover.md#before-diagnosing-a-missed-wake).
- **Find a Rex session by topic.** An installation operator can [link an existing session and look it up from either end](docs/runbooks/rex.md).
- **Read along.** Start the optional local, read-only [viewer](docs/runbooks/viewer.md).
- **Contribute.** Start with [AGENTS.md](AGENTS.md) and the [overview](docs/overview.md#which-page-owns-each-topic).

## How it compares

As surveyed on 2026-10-26 ([field survey](docs/research/mcp-native-messaging.md#comparable-servers-and-tools), [mechanisms by client](docs/research/mcp-native-messaging.md#mechanisms-by-client-and-session-state)). What other projects do comes from their own docs and issues, not from running them here. The Vercel Board row was added separately from its announcement post, published 2026-11-18.

| Approach | Wakes an idle session | Strength | Cost |
| --- | --- | --- | --- |
| An MCP mailbox the agent polls, such as mcp_agent_mail | **No:** the agent must think to check | Works in any MCP client; adds file reservations | Agents that never poll miss mail; Codex reportedly discards its reminders, and they were reported to count mail already read |
| Claude Code channels, such as claude-peers-mcp | **Partly:** Claude in the terminal only | The one MCP push that reaches the model directly | Needs an allowlist or a development flag; nothing in the desktop app; claude-peers-mcp loses messages on restart |
| Claude Code's own Monitor, inbox and agent teams | **Yes,** for Claude only | Built in; a Monitor line woke an idle desktop session | A Monitor the model arms expires within 30 minutes; the inbox takes outside mail only under a setting, and drops held mail after 5 minutes in the desktop app |
| Codex's own `codex queue` and multi-agent wake | **Yes,** for an open thread | The one verified idle wake for a desktop thread, which agent-bus uses | Experimental and undocumented; the multi-agent wake covers only its own agents and is off by default |
| Mailbox-and-doorbell tools: hardline-mcp, harness-summit, agent-chat, agent-send, agent-group-mcp | **Yes,** reported in the terminal | Same shape as agent-bus, lighter to install | All new and small; none publishes a desktop test, and one says its Claude wake fails there |
| A relay across a tailnet: agent-tincan | **Yes** for Claude; **partly** for Codex, which gets a new `codex exec` run, not the open thread | Reaches sessions on other machines | Heavier to run |
| Orchestrators: Claude Squad, ccmanager, agent-deck, Sculptor, claude-flow | **Partly:** only sessions they launched, by typing into their terminal | Drive the sessions they start with no setup inside them | Cannot reach a session you opened yourself; typing into panes is an injection risk |
| [Vercel Board](https://vercel.com/blog/introducing-vercel-board), from its announcement post | **Not documented** for an existing Claude Code or Codex conversation; its watchers wake your deployment on events | Tasks claimed under leases, channels and threads, two-way Slack and GitHub sync | Experimental. It coordinates work items rather than reaching an open conversation, so it complements agent-bus |
| **agent-bus** | **Yes, when eligible:** Claude Code through its armed plugin hook. Codex through its thread queue, with daemon borrowing for an eligible unloaded thread ([delivery rule 9](docs/architecture/delivery.md#rules)) | Wakes idle sessions of both runtimes, in the desktop app or the terminal, and keeps every message in a searchable ledger ([interfaces](docs/architecture/interfaces.md#bus_run_query)) | A Fluree server and LaunchAgents on macOS, and a plugin for Claude |
