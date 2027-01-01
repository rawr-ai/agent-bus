# Install

Use this to set up the bus host, add another machine, and register the MCP server and the Claude, Codex and Antigravity plugins. Upgrading an existing install is in [upgrade](upgrade.md); putting a new version into service is in [deploy](deploy.md).

Each step's expected result ends with how it was verified ([runbook shape](../../AGENTS.md#page-shapes)). The rehearsals ran on a disposable instance with its own directory, ports and LaunchAgent labels (the overrides in the installer's header), which behaves as the default install does. The commands here use the default values.

Earlier full-install rehearsal marks refer to the previous installer. The managed launcher's narrow runtime update, old-symlink adoption and complete cohort rollback were *Rehearsed 2026-11-02* under disposable launchd jobs ([deploy](deploy.md)); a fresh full install with the revised installer remains *Unverified* on launchd.

## Before you start

**A fresh source install needs macOS, the Bun pinned in `package.json`, and access to the approved private build archive.** If you lack the archive or read access to `rawr-ai/mcp-openapi`, use the [overview](../overview.md) to evaluate the system. The archive is a source dependency. Running the private ChatGPT peer is a separate choice. A fresh full install with the current installer remains *Unverified* on launchd.

Choose the path for this Mac.

- **First bus host.** This Mac runs Fluree and the Bus writer that acts as the authority. Source bootstrap binds the managed launcher to the approved clean, detached checkout and an exact Bun executable.
- **Second Mac.** Prefer an [enrolled station](#add-another-machine). The packaged installer supports converting an existing managed installation. A Mac without an owned launcher and job has no direct station bootstrap command.
- **Updating an existing role.** Use [packaged deployment](deploy-activate.md#deploy-a-packaged-release) for a writer or [station qualification](deploy.md#qualify-a-packaged-station) for a station. Preserve the installation’s original identity and rollback material.

1. For a fresh writer, [check prerequisites](#check-the-prerequisites) and [verify job absence](#check-for-an-existing-job) before installing. A station conversion requires the existing job.
2. [Install the authority](#install-on-the-bus-host) or [connect the second Mac](#add-another-machine).
3. [Check MCP registration](#register-the-mcp-server) for each runtime. Add missing entries manually only for standalone clients.
4. [Choose one plugin distribution owner](#select-the-plugin-marketplace), then follow the instructions for [Claude Code](#install-the-claude-plugin), [Codex](#install-the-codex-skill-plugin), or [Antigravity](#install-the-antigravity-skill-plugin).
5. [Check the first agent](launch-agents.md#check-the-first-agent) for registration, join, and delivery.

What each machine needs:

| Needs | On | Why |
| --- | --- | --- |
| macOS and `bun`, at the version pinned in `package.json` | Every machine | The managed launcher runs the selected role with Bun. It selects `bun` on `PATH`, or an absolute executable supplied with `--bun` |
| GitHub CLI (`gh`) signed in with read access to `rawr-ai/mcp-openapi`, or the approved archive | Every source install | See the [private archive procedure](qualify-private-peer.md#before-you-start). |
| The `fluree` CLI on `PATH` | The bus host and any machine running database-backed checks | Only the bus host runs the shared server. Tests start disposable servers locally. |
| `~/.local/bin` on your shell's `PATH` | Every machine | `agent-bus` is the managed launcher there |
| The Claude Code CLI, `claude` | Machines with Claude sessions | Registers the MCP server and installs the plugin |
| The Codex CLI, `codex`. The ChatGPT desktop app for desktop threads | Machines with Codex threads | `codex` registers the MCP server. `serve` posts nudges through the pinned Codex CLI distributed with the Bus |
| The Antigravity CLI, `agy` | Machines with Antigravity sessions | Registers the user-scope MCP server and installs projected skill plugins |
| A private forward to the enrolled authority socket | Participant station | The [station link](operate.md#connect-a-station) carries authenticated Bus calls. It needs no Fluree credentials. |
| An SSH alias with key authentication and `scp` | [Remote writer attachment](#attach-a-remote-writer) only | The source installer copies a Fluree token and maintains the database tunnel without prompts (`BatchMode`). |

For a station, first check [ordinary Codex delivery](../architecture/delivery.md#dispatch-from-a-separate-station). Both installations must opt in. The station uses the local account’s default Codex home. Fixed Desktop and switch enrollments cannot select this route. Preserve existing home protections and have the operator resolve any conflict.

For the resident writer, check these Codex prerequisites.

- **A queue-capable Codex CLI, run by the user who owns the thread, with that user's Codex home, on the machine that owns it.** For a desktop SSH project that machine is the SSH host. `serve` runs the Bus release’s pinned Codex CLI by default (`serve --codex` replaces it), with no `PATH` fallback ([why](../architecture/delivery.md#the-codex-wake)).
- **A Codex daemon, for borrows.** `serve` runs `codex app-server daemon start` when nothing listens on the daemon's socket, which needs a managed daemon package, or an invoking CLI that can install one. How the daemon starts, which one a desktop SSH project keeps running, and how it updates are in [platforms: Codex](../platforms/codex.md#the-daemon).
- **A daemon whose login is the one its turns should run under.** It keeps the login it started with, so after the owner changes the Codex login, restart it ([recover](recover.md)).

### Check the prerequisites

Run on the machine you are installing:

```sh
bun --version
command -v claude codex
echo "$PATH" | tr ':' '\n' | grep -x "$HOME/.local/bin"
```

Expected: the Bun version pinned in both `engines.bun` and `packageManager` in `package.json`, a path for each CLI you will use, and `~/.local/bin` echoed back. Fix anything missing first. *Checked read-only 2026-10-28* for the prerequisite commands. The two-pin requirement is read in the current installer.

On the bus host, and in any shell that will run the full `bun test` suite, `bun run check`, `bun run ci` or `bun run qualify:fluree`, also run:

```sh
command -v fluree
fluree --version
```

Expect the local CLI path and the [reviewed Fluree version](../platforms/fluree.md#the-transaction-server). These commands check the CLI, not the running service. *Checked read-only 2026-10-28* for the version and *2026-12-29* for both commands. Without `fluree` on `PATH`, the bus host installer [exits with status 1](#if-it-fails). *Rehearsed 2026-10-28*.

For Antigravity, also confirm that `command -v agy` returns the client path. If you obtain the archive through GitHub, confirm that `gh` is available and has repository read access. See the [archive procedure](qualify-private-peer.md#before-you-start) for the approved archive alternative. These extra prerequisite checks are *Unverified* here as part of a full install sequence.

### Check for an existing job

Before treating an absent serve plist as a fresh installation, also establish
that no job with that label remains loaded. A job can outlive the plist used to
load it; the installer's on-disk check alone does not detect that case. On the
machine and GUI domain being installed, inspect without printing the job:

```sh
label="${AGENT_BUS_LABEL:-ai.rawr.agent-bus}"
if job=$(LC_ALL=C launchctl print "gui/$(id -u)/$label" 2>&1); then
  echo "STOP: same-label job is loaded"
else
  rc=$?
  absent=$(printf 'Bad request.\nCould not find service "%s" in domain for user gui: %s' "$label" "$(id -u)")
  if [ "$rc" -eq 113 ] && [ "$job" = "$absent" ]; then
    echo "same-label job is not loaded"
  else
    echo "STOP: cannot establish job absence"
  fi
fi
```

Proceed only on `same-label job is not loaded`. Otherwise identify and preserve
the existing job and original installation state; do not initialize a new
identity or boot it out. This is an operator check, not an atomic exclusion of a
concurrent load. *Unverified as an installed first-install sequence.*

## Install on the bus host

State lives in `~/.agent-bus`. An isolated bus for checks, which moves it with the installer's overrides, is in [operate](operate.md).

1. **Install the dependencies** from the checkout. See the [private archive procedure](qualify-private-peer.md#before-you-start).

   ```sh
   bun --no-env-file run bootstrap:private-artifact
   bun install --frozen-lockfile
   ```

   The frozen install prints Bun's package summary and clones Effect's source into `.repos/effect` on the first run (the `prepare` script). A rerun reports no changes. The selected cohort's cold frozen install and existing-vendor update were *Rehearsed 2026-11-02*. Deployment may skip development-only vendor preparation. See [deploy](deploy.md).

2. **Run the installer:**

   ```sh
   bun run install:launch-agents
   ```

   To bind a particular executable, pass `-- --bun /absolute/path/to/bun`. Its version must match both Bun fields in `package.json`, as checked above.

   Expected on a first install, in about a second, with full paths:

   ```text
   created the Fluree signing key in ~/.agent-bus/fluree-key.json
   created the Fluree token in ~/.agent-bus/fluree-token
   loaded ai.rawr.agent-bus.fluree; log: ~/.agent-bus/fluree.log
   bus store: agent-bus:main at http://127.0.0.1:8095
   loaded ai.rawr.agent-bus; log: ~/.agent-bus/agent-bus.log
   ```

   The installer reserves a first-create grant for the new identity, exact
   origin and ledger. `serve` spends it once only after positively observing the
   target absent; the provider's conflict-safe creation must win. An already
   present target, spent-but-uncertain grant or mismatched proof refuses instead
   of attaching or retrying creation. Preserve the evidence and use
   [recovery](recover.md), rather than reinitializing the identity. Then the
   registration commands, which the next sections cover. The managed launcher's
   narrow update was *Rehearsed 2026-11-02* on a disposable installation; a
   fresh full installation with the revised installer remains *Unverified* on
   launchd.

3. **Check what it created:**

   ```sh
   ls -l ~/.local/bin/agent-bus ~/.agent-bus
   cat ~/.agent-bus/config.json
   ls ~/Library/LaunchAgents | grep ai.rawr.agent-bus
   ```

   | Created | Where | Note |
   | --- | --- | --- |
   | The launcher | `~/.local/bin/agent-bus`, a managed executable | What the hook and `serve` run; it binds exact Bun and canonical source with `--no-env-file`. The installer checks minimal-environment execution, adopts its old source symlink, accepts its own release launcher, and refuses foreign files, symlinks or modified wrappers |
   | The signing key | `~/.agent-bus/fluree-key.json`, mode 0600 | The key the Fluree server trusts tokens from |
   | The token | `~/.agent-bus/fluree-token`, mode 0600 | The bearer token for Fluree's data and admin APIs. It has no subject and lasts 520 weeks ([connections](../architecture/connections.md#limits)) |
   | `config.json` | `~/.agent-bus/config.json` | `{ "fluree": { "url": "http://127.0.0.1:8095", "ledger": "agent-bus:main" } }`, written only if absent. `serve` won't start without it |
   | Native delivery identity | `~/.agent-bus/installation-id`, mode 0600 | Initialized before the first config is written. Keep it with this installation; never copy it to another machine |
   | Serving binding | `~/.agent-bus/.serve-binding-v1`, mode 0600 | Pins this installation to its verified ledger history. No credentials. Restore it with the identity, never from another installation |
   | The Fluree project and storage | `~/.agent-bus/fluree/` | The ledger lives here |
   | Two LaunchAgents | `~/Library/LaunchAgents/ai.rawr.agent-bus.fluree.plist` and `ai.rawr.agent-bus.plist` | `RunAtLoad` and `KeepAlive`; `serve` runs the managed launcher with `serve`, so a `.env` file in the state directory is not loaded |

   Expected: the launcher names the selected executable and checkout, the key and token show `-rw-------`, `config.json` names port 8095, and both plists are listed. Both servers listen on loopback only. New launcher and plist: *Rehearsed 2026-11-02* through the disposable runtime update, not a fresh full installation.

4. **Check that both LaunchAgents run:**

   ```sh
   launchctl print gui/$(id -u)/ai.rawr.agent-bus | grep -E 'state =|pid ='
   launchctl print gui/$(id -u)/ai.rawr.agent-bus.fluree | grep -E 'state =|pid ='
   ```

   Expected: `state = running` and a `pid` for each. *Rehearsed 2026-10-28, checked read-only 2026-10-28*

5. **Check health and the log's start line:**

   ```sh
   curl -fsS http://127.0.0.1:8096/health
   curl -fsS http://127.0.0.1:8095/health
   tail -n 3 ~/.agent-bus/agent-bus.log
   ```

   Expected: `ok` from `serve`; `{"status":"ok", …}` from Fluree; and a log line `INFO (#…): Listening on http://127.0.0.1:8096`, which `serve` prints once it serves. Reading logs is in [operate](operate.md). *Rehearsed 2026-10-28, checked read-only 2026-10-28*

6. **Check that the token is enforced.** Before starting `serve`, the installer requires a 401 response without the token and a 200 response with it. It makes up to 75 attempts if the status codes differ from that pair. A curl failure stops the installer immediately. For a manual check, pipe the header to curl through standard input to keep the token out of the process list.

   ```sh
   probe=http://127.0.0.1:8095/v1/fluree/exists/agent-bus%3Amain
   curl -s -o /dev/null -w 'no token: %{http_code}\n' "$probe"
   curl -s -o /dev/null -w 'bad token: %{http_code}\n' -H 'Authorization: Bearer x.y.z' "$probe"
   printf 'Authorization: Bearer %s\n' "$(cat ~/.agent-bus/fluree-token)" |
     curl -s -o /dev/null -w 'token: %{http_code}\n' -H @- "$probe"
   ```

   Expect `no token: 401`, `bad token: 401` and `token: 200`. See [recovery](recover.md#fluree-wont-start-or-the-token-isnt-enforced) for other results. *Rehearsed 2026-12-31* with system curl in sh and zsh against a disposable loopback endpoint.

   The installer's own refusal was rehearsed too: with a server that doesn't enforce the token already on the port, it printed "does not enforce the bus token (without: 200, with: 200)" after 33 s, exited 1 and left `serve` unloaded.

7. **Check the command line:**

   ```sh
   agent-bus --version
   agent-bus peers
   ```

   Expected: `agent-bus v…`, then the joined peers (none on a fresh bus). A failure here means the launcher or `serve` is broken. New launcher: *Unverified* live.

### Rerun the installer

For an existing bus, [identify the Fluree operator](operate.md#identify-the-fluree-operator) first. Do not use the full installer to update `serve` on a host with a separately managed provider. Follow [deployment](deploy.md) for application changes.

A full rerun keeps the key, token, `config.json`, `installation-id` and messages, but rewrites both plists and restarts both servers. When a same-label serve plist exists, the installer requires it to identify the exact requested state-root spelling and a valid `installation-id` in that root before initializing anything. Its format check does not prove that a valid UUID is the original: compare it with the independently retained identity before proceeding. A foreign, unreadable or differently attributed plist is a conflict, not evidence of a fresh installation; preserve it for inspection. With that attributed plist, an empty or missing root is refused rather than assigned a new identity. Restore a lost identity from that installation's backup; a nonempty pre-identity root cannot be upgraded directly by the current initializer. See [identity recovery](recover.md#the-installation-identity-is-missing-or-invalid). Inspect installer changes before choosing it: for a runtime-only change use the narrow procedure in [deploy](deploy.md), which does not restart Fluree or the tunnel. `serve`'s memory is lost on restart, which costs at most one extra wake per address ([topology](../architecture/topology.md#where-state-lives)). The retained-job and identity refusals are fixture-tested; live *Unverified*.

```sh
bun run install:launch-agents
```

Expected: the two `loaded …` lines and no `created …` line; the same checksums for `fluree-key.json`, `fluree-token` and `config.json` (`shasum`); new process ids; every earlier message still readable. A "Fluree events disconnected, reconnecting" warning in `serve`'s log during the restart is expected. The current full installer is *Unverified* on launchd.

## Register the MCP server

Register the local `/mcp` endpoint of the selected writer or station on the machine running the session. Use the verified job’s port (8096 by default). Keep the private station socket and Fluree endpoint out of client settings.

**Habitat-managed clients.** The [curated marketplace](#select-the-plugin-marketplace) declares the loopback MCP URL for Habitat to apply to each selected client home. Skip the manual additions below. Verify the configured URL against the running server. If the port differs, resolve it with the configuration owner before continuing. Do not add a second registration.

**Standalone clients.** Register the endpoint once per runtime that lacks it. Substitute the actual port in these commands.

```sh
claude mcp add --scope user --transport http agent-bus http://127.0.0.1:8096/mcp
codex mcp add agent-bus --url http://127.0.0.1:8096/mcp
agy mcp add --type http agent-bus http://127.0.0.1:8096/mcp
```

**Both paths.** Check each configured runtime with its read-only command.

```sh
claude mcp get agent-bus
codex mcp get agent-bus
agy mcp list
```

Expected: `Status: ✔ Connected` and the URL for Claude Code; `enabled: true` and the URL for Codex; `agent-bus` with `http://127.0.0.1:8096/mcp` in `~/.gemini/config/mcp_config.json` for Antigravity (registering in user scope rather than a plugin-bundled `mcp_config.json` avoids `<plugin>_<server>` name prefixing and keeps the server visible in `agy mcp list`; [platforms: Antigravity](../platforms/antigravity.md#mcp-client-and-transport)). A session picks the server up when it next starts. The Claude and Codex `get` commands: *Checked read-only 2026-10-28*. *Observed live 2026-11-05:* the Claude `add` above registered the endpoint; the subsequent `get` reported `Status: ✔ Connected`, and the next client connection exposed the bus tools. *Observed live 2026-11-30:* the Antigravity `add` and `list` commands registered `agent-bus` in `~/.gemini/config/mcp_config.json` and negotiated Streamable HTTP with `serve`. The Codex `add` has not been run; its syntax is from `codex mcp add --help`: *Unverified*

## Select the plugin marketplace

MCP registration exposes tools and the skill resources to supporting clients; it does not install the native hooks or establish that a client loads the skill. Choose one plugin distribution owner for the machine before installing native plugins:

- **Curated `rawr-hq` marketplace.** Habitat applies `agent-bus@rawr-hq` for Claude Code and Codex and `~/.gemini/config/plugins/agent-bus` for Antigravity through `habitat agent plugins sync --channel current-main`. Skip the standalone setup below. Hooks use the managed `~/.local/bin/agent-bus` launcher. [Publish the native skill](deploy-activate.md#publish-the-native-skill) when its source, skill or hook manifests change.

  Set `CODEX_BIN` to the native executable for the selected Codex client. Check the applicable homes with `claude plugin list`, `"$CODEX_BIN" plugin list --marketplace rawr-hq --json` and `agy plugin list`. Release status covers Claude and Codex registration topology only. If an old standalone source remains, have the configuration owner reconcile declared sources, installed plugins, hook approvals and links before removal. Preserve referenced files and recovery material. An empty install list alone cannot establish that the directory is unused. *Checked read-only 2026-12-27* after the configuration owner removed the old registrations. The managed hooks and endpoints still matched. Deleting the old source is a separate decision.

- **Standalone source or release marketplace (when `rawr-hq` is not used):** choose the marketplace for the installed binding. For a source bootstrap, from the approved checkout:

```sh
MARKETPLACE_ROOT="$PWD"
BUS_PLUGIN_ROOT="$PWD/plugin"
```

For a release, after deploy has verified the new server and selected its plugin link:

```sh
MARKETPLACE_ROOT="$HOME/.local/share/agent-bus/marketplace"
BUS_PLUGIN_ROOT="$MARKETPLACE_ROOT/plugin"
```

The release marketplace root must be a real directory, not a symlink; only its `plugin` link moves. Inspect each client's marketplace list first. If `agent-bus` already names this root, leave it registered and use the steady-state update below. If it names a foreign or uncertain source, stop. *Unverified as this exact shell procedure; source and release registration/refresh mechanisms have been exercised in the disposable client rehearsal and paired activation.*

### Switch an owned standalone marketplace

Use this procedure only for the first switch from source to release or its source rollback. Keep the current client configuration and ownership record. Skip removal for first installs, routine updates and managed `rawr-hq` installations. On rollback use the recorded primary root directly. Keep the release link pointed at a versioned plugin.

**Claude Code.** In the intended client home and project, inspect the old directory source and installed plugins, including disabled entries. *Rehearsed 2026-12-27* in disposable homes.

```sh
claude plugin marketplace list --json
claude plugin list --json
```

Check `extraKnownMarketplaces` in the user settings and each relevant project's `.claude/settings.json` and `.claude/settings.local.json`. A single marketplace listing can represent several declarations. Stop if the old directory has another owner, any scope is uncertain or another plugin uses it.

- If only the user declaration remains and no plugin uses it, skip the uninstall.
- If the only install is `agent-bus@agent-bus` in user scope, preserve its data directory and verify removal as follows. [The data flag does not cover saved options or secrets](../platforms/claude-code.md#plugins).

```sh
claude plugin uninstall agent-bus@agent-bus --scope user --keep-data &&
  claude plugin list --json
```

**Stop on any failure or remaining install from this source.** Record the original absolute directory and its resolved plugin target before removing the user declaration. Run the removal from a new empty directory outside the home and every project. [A successful command can leave the old marketplace listed](../platforms/claude-code.md#plugins).

```sh
(
  set -eu
  neutral=$(mktemp -d /tmp/agent-bus-marketplace.XXXXXXXX)
  trap 'rmdir "$neutral"' EXIT
  cd "$neutral"
  claude plugin marketplace remove agent-bus --scope user --json
  claude plugin marketplace list --json
  claude plugin list --json
)
```

Before adding a replacement, verify that `agent-bus` is absent from both `extraKnownMarketplaces` in the user settings and `plugins/known_marketplaces.json` under `${CLAUDE_CONFIG_DIR:-$HOME/.claude}`. Repeat both list commands from the intended project. The old source and its installs must be absent, with saved data and unrelated selections unchanged. If the results differ, [reconcile the two records](#if-it-fails). *Rehearsed 2026-12-27* with disposable homes.

**Codex.** Set `CODEX_BIN` to the native executable checked in [the Codex section](#install-the-codex-skill-plugin). In the intended home remove only the verified standalone registration.

```sh
"$CODEX_BIN" plugin remove agent-bus@agent-bus --json &&
  "$CODEX_BIN" plugin marketplace remove agent-bus --json
```

After successful removal, install from `MARKETPLACE_ROOT` and check the selected directory and plugin in each client as described below. *Unverified* as an end-to-end manual switch. Native remove and add were rehearsed in disposable clients.

## Install the Claude plugin

Skip this section when `rawr-hq` owns plugin distribution (`agent-bus@rawr-hq`): Habitat already installs and enables `agent-bus@rawr-hq` ([above](#select-the-plugin-marketplace)), and adding `agent-bus@agent-bus` alongside it creates a duplicate registration that `release.js status` refuses.

On standalone marketplace installations (`agent-bus@agent-bus`), Claude sessions are woken by the agent-bus plugin. Install it once per machine, after the server, from [the selected marketplace](#select-the-plugin-marketplace). When that exact root is already registered in user scope, run only the install command.

```sh
claude plugin marketplace add "$MARKETPLACE_ROOT" --scope user &&
  claude plugin install agent-bus@agent-bus --scope user
```

Check:

```sh
claude plugin marketplace list
claude plugin list
```

Expected: marketplace `agent-bus` names the selected root and `agent-bus@agent-bus` is enabled; for a release, its version equals the selected release id. Sessions get the plugin when they next start, or with `/reload-plugins` (loaded-session behavior is bounded by [platforms: Claude Code](../platforms/claude-code.md#plugins)). The original source list commands were *Checked read-only 2026-10-28*; release configured agreement was *Checked read-only 2026-11-11*. This does not establish fresh skill loading or wake in every client.

Check that the installed copy holds the skill as well as the manifest, in the newest cache directory (read-only):

```sh
cache=~/.claude/plugins/cache/agent-bus/agent-bus
newest=$cache/$(claude plugin list | awk '/agent-bus@agent-bus/{f=1} f&&/Version:/{print $2; exit}')
ls "$newest/.claude-plugin/plugin.json" "$newest/skills/agent-bus/SKILL.md" "$newest/skills/agent-bus/references"
```

Expected: the manifest and `SKILL.md` listed, then the same reference files as the selected tree's `skills/agent-bus/references/` (currently six: `activity.md`, `addressing.md`, `orientation.md`, `queries.md`, `refusals.md` and `runtimes.md`); the directory is the one named by the `Version` that `claude plugin list` shows. Don't pick the newest directory by time: an update writes an `.orphaned_at` marker into the old one, which makes it the newest. A plugin installed before the skill shipped has only the manifest, and `ls` says `No such file or directory` for the skill until the plugin is updated. *Rehearsed 2026-10-28* on a copy of `plugin/` laid out as the cache, when the references were `queries.md` and `runtimes.md`; the live cache was made before the skill shipped and correctly lacked it (*Checked read-only 2026-10-28*). The six-file list is read from the tracked tree, *Unverified* against a cache.

What to know about it:
- **The plugin is hook manifests and the agent skill:** `plugin/.claude-plugin/plugin.json` (three async wake arming events and synchronous compact recovery) and `plugin/skills/agent-bus/`. Claude Code maintains a cache copy; local-marketplace skill loading can also name its source ([platforms: Claude Code](../platforms/claude-code.md#plugins)). Refresh a changed skill through the native client rather than assuming cache or loaded-session adoption.
- **Its hooks run the managed launcher:** `claude-wake` for mail and `compact-context --runtime claude` for ownership context. The launcher selects source or a release; a newly started hook uses that binding, while an already-waiting hook keeps its loaded code until it rearms ([delivery](../architecture/delivery.md#claude-code-sessions)).
- **Both commands use the managed launcher's exact Bun**, not the `PATH` inherited from Claude Code.
- **It needs the same `AGENT_BUS_PORT` as `serve`,** or neither set.
- **Deploy `serve` before the plugin,** so the hook finds `bus_wake` ([deploy](deploy-activate.md#when-the-plugin-changed)).

### After a change to the plugin

The package now includes native compact-only ownership recovery for Claude and Codex. Claude retains the existing three async wake arming events; Codex selects `plugin/.codex-plugin/plugin.json` with only its synchronous compact hook. Both invoke the managed launcher's `compact-context --runtime` command. Deploy the server/CLI before refreshing plugin caches, so the new lookup and command exist.

After owner-controlled activation, start an owned native session with its normal settings and installed plugins. In Codex use `/hooks` to review and trust the exact new compact hook; installation alone is not trust. Join an assigned disposable address and drain its own inbox, then use one manual `/compact` and a neutral continuation. Inspect that session's native record for the compact boundary and complete shipped hook context with its own address and cwd: Codex marks it as `hooks.additional_context` with hook provenance; Claude records `hook_success` for `SessionStart:compact`. Verify that the session uses current guidance through `bus_orient` with absolute cwd without rejoining or reading another inbox. Remembered identity or a successful lookup alone does not prove hook delivery. Keep Claude's existing async wake hooks in the composition; test a subsequent independently sent message without a check-mail prompt when qualifying the wake. Leave the assigned address and close only that owned session. Do not exclude user settings, use strict MCP isolation, or bypass hook trust. Preserve the prior source/dependency/plugin cohort and exact trust-change provenance for rollback. Expected: complete native hook context and assigned-address continuity, with the separately tested Claude wake. *Rehearsed 2026-11-05* in owned root-session CLI trials with normal settings; automatic compaction, children and multiple holdings were not qualified. The [Codex](../platforms/codex.md#hooks) and [Claude Code](../platforms/claude-code.md#hooks) pages record the exact limits.

For source, a change under `plugin/` or `.claude-plugin/` needs this; for a release, refresh after every selected link change, even when the skill text is unchanged:

```sh
claude plugin marketplace update agent-bus
claude plugin update agent-bus@agent-bus
```

Then repeat the cache check above and compare the complete copy with `BUS_PLUGIN_ROOT`; the directory must hold `skills/agent-bus/SKILL.md` and `references/`. Sessions get the change when they next start, or with `/reload-plugins`: `claude plugin update --help` says a restart is required to apply it. *Unverified as this revised operator sequence; paired release inventory agreement does not prove a running session refreshed.*

## Install the Codex skill plugin

Skip this section when `rawr-hq` owns plugin distribution (`agent-bus@rawr-hq`): Habitat already converges `agent-bus@rawr-hq` into the Codex home ([above](#select-the-plugin-marketplace)), and adding `agent-bus@agent-bus` alongside it creates a duplicate registration that `release.js status` refuses.

On standalone marketplace installations (`agent-bus@agent-bus`), install the complete plugin for each Codex home on each machine that runs bus participants, from [the selected marketplace](#select-the-plugin-marketplace). Use the native executable for the client being configured; the desktop bundle's path is shown below. Check its help before proceeding rather than assuming the shell's `codex` is the same executable ([platforms: Codex](../platforms/codex.md#the-bundled-cli-and-private-app-servers)).

```sh
CODEX_BIN=/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex
"$CODEX_BIN" plugin --help
"$CODEX_BIN" plugin marketplace list --json
```

Expected: native plugin commands and the configured marketplaces. If `agent-bus` already names `MARKETPLACE_ROOT`, skip the next `marketplace add`; otherwise follow the ownership and first-migration checks above. These commands use the current user's Codex home; when configuring another home, pass its explicit `CODEX_HOME` consistently. *Checked read-only 2026-11-01* on both machines for source; release inventory agreement *Checked read-only 2026-11-11*.

```sh
"$CODEX_BIN" plugin marketplace add "$MARKETPLACE_ROOT" --json
"$CODEX_BIN" plugin add agent-bus@agent-bus --json
"$CODEX_BIN" plugin list --marketplace agent-bus --json
```

Expected: `agent-bus@agent-bus` is installed and enabled from `BUS_PLUGIN_ROOT`, at the release id when release-bound. Native `plugin add` also refreshes an existing copy and is the steady-state Codex update after a release link changes. *Observed live 2026-11-01* for source installation and repair; release inventory agreement *Checked read-only 2026-11-11*.

Check the installed files and fresh skill discovery separately. [Codex can report an empty version directory as installed](../platforms/codex.md#what-a-codex-plugin-can-carry). Select the cache by version, not by `source.path`, which names the marketplace source. Run this in Bash or Zsh:

```sh
(
set -eo pipefail
version=$("$CODEX_BIN" plugin list --marketplace agent-bus --json | bun --no-env-file -e '
const result = await Bun.stdin.json();
const rows = result.installed.filter(entry => entry.pluginId === "agent-bus@agent-bus");
const [plugin] = rows;
if (rows.length !== 1 || plugin.installed !== true || plugin.enabled !== true ||
    typeof plugin.version !== "string" || !plugin.version) {
  throw new Error("Expected one installed, enabled agent-bus@agent-bus with a version");
}
console.log(plugin.version);
')
installed="${CODEX_HOME:-$HOME/.codex}/plugins/cache/agent-bus/agent-bus/$version"
skill="$installed/skills/agent-bus/SKILL.md"
ls "$installed/.claude-plugin/plugin.json" "$skill" "$installed/skills/agent-bus/references"
diff -r "$BUS_PLUGIN_ROOT" "$installed"
"$CODEX_BIN" debug prompt-input | EXPECTED="$skill" bun --no-env-file -e '
import { realpathSync } from "node:fs";
const files = [];
for (const { text } of (await Bun.stdin.json()).flatMap(m => m.content ?? [])) {
  if (!text?.startsWith("<skills_instructions>")) continue;
  const roots = new Map();
  for (const [, id, dir] of text.matchAll(/^- `(r\d+)` = `(.+)`$/gm)) roots.set(id, dir);
  for (const [, file] of text.matchAll(/^- agent-bus:agent-bus: \(file: (.+)\)$/gm)) {
    const path = file.replace(/^(r\d+)\//, (_, id) => roots.get(id) + "/");
    if (!path.startsWith("/")) throw new Error("Unresolved skill path");
    files.push(realpathSync(path));
  }
}
if (files.length !== 1 || files[0] !== realpathSync(process.env.EXPECTED)) {
  throw new Error("Expected exactly one agent-bus:agent-bus entry from the installed cache");
}
console.log("agent-bus:agent-bus", files[0]);
'
)
```

Expected: the installed manifest and skill, all six references, no output from `diff`, then `agent-bus:agent-bus` and the resolved path to the installed `SKILL.md`. The check expands the prompt's skill root key before comparing paths. It does not save the prompt or call a model. If any step fails, do not accept the installation on the strength of the inventory alone. *Rehearsed 2026-12-29* in disposable homes.

A shell installation does not refresh the plugin set of an already-loaded desktop or daemon thread ([platforms: Codex](../platforms/codex.md#how-codex-finds-skills-and-shows-them-to-the-model)). Do not restart another owner's session to force it. Tell active participants where to read the updated skill and references now; normal later loads pick up the installed plugin.

## Install the Antigravity skill plugin

Antigravity has no user-managed Git marketplace CLI and expects `plugin.json` at the plugin root rather than `.claude-plugin/` or `.codex-plugin/` ([platforms: Antigravity](../platforms/antigravity.md#plugins-and-hooks)). On machines managed through `rawr-hq`, `habitat agent plugins sync --channel current-main` projects the root `plugin.json` and `skills/agent-bus/` tree and installs it into `$HOME/.gemini/config/plugins/agent-bus` via `agy plugin install`. Check the installed plugin read-only:

```sh
agy plugin list
ls ~/.gemini/config/plugins/agent-bus/plugin.json ~/.gemini/config/plugins/agent-bus/skills/agent-bus/SKILL.md ~/.gemini/config/plugins/agent-bus/skills/agent-bus/references
```

Expected: `agent-bus` listed as installed and enabled, with root `plugin.json`, `SKILL.md` and the six `references/` files present. The Agent Bus plugin for Antigravity ships no background wake or compact hook ([delivery](../architecture/delivery.md#antigravity-sessions)).

*Verified live 2026-11-30:* projected directory installation and `agy plugin list`. *Checked read-only 2026-12-29:* after managed Habitat sync, each of the two Antigravity profiles showed one enabled `agent-bus` skill. All seven skill files matched the published files on both profiles. *Unverified:* pickup by already-running conversations.

## Add another machine

Keep one writer on the bus host. The second Mac runs a **participant station**. Its clients, hooks and viewer use local MCP. The station forwards calls to the authority over a private link. The authority owns the ledger connection. An unavailable authority leaves the station unable to serve mail.

**Check for an existing installation first.** The [installer](../../scripts/install-launch-agents.sh) supports a packaged role change with an existing owned launcher, LaunchAgent and original `installation-id`. It has no fresh station setup command. If those are missing, stop here. Preserve any existing state and follow [identity recovery](recover.md#the-installation-identity-is-missing-or-invalid) for a damaged installation. The `--remote` procedure below prepares a writer with database access.

1. [Connect a station](operate.md#connect-a-station) with the operator. Confirm the two distinct installation identities, private forward and approved ledger target. Decide whether to enable ordinary Codex delivery. Claude hooks work independently of this choice.
2. [Qualify a packaged station](deploy.md#qualify-a-packaged-station) in isolation. Before changing roles, verify the package and expect `verify-station-binding` to exit silently with status 0. It checks the private link without starting the local listener. Use the [held binding procedure](deploy.md#bind-a-release-while-serve-is-held) with `--role station --bind-only` for an approved conversion. Keep the previous writer package and its recovery evidence for rollback.
3. After activation, check that `status` reports `station` for both `launcherRole` and `serveRole`. Check the local MCP release ID and compare the ledger in `bus_queries` with the enrolled incarnation. Expect saved queries and no raw `bus_query`. Run the Fluree and `/health` checks on the writer. For Codex delivery, check both claim tools on the running station as described in [station qualification](deploy.md#qualify-a-packaged-station).
4. [Register local MCP](#register-the-mcp-server), [select the plugin marketplace](#select-the-plugin-marketplace) and [check the first agent](launch-agents.md#check-the-first-agent). Verify wake and reply separately for each intended native client.

*Unverified as a complete installed conversion.* The [isolated checks](operate.md#run-an-isolated-bus-for-checks) use disposable identities and simulated native peers. They do not establish signed-in delivery on either Mac.

### Attach a remote writer

Use these source installer commands only for an explicitly authorized additional writer. This grants direct access to the shared database. The machine runs its own `serve` and an SSH tunnel to the bus host’s Fluree server on the same local port. Attachment alone requires no local Fluree CLI. Run every step on the additional writer.

A fresh writer can attach to a ledger born with the current ownership era. An existing migration that introduced the era after the first commit supports only its identified installations. Preserve its evidence and identity if attachment is refused. See [paired transition requirements](deploy-transitions.md#import-file-positions-into-the-ledger).

The operator explicitly authorizes the new installation against an independently
observed existing-ledger pin. A prepared identity or working SSH tunnel is not
an existing-store authorization. This path does not create a remote ledger or
grant rights over another installation's imported holdings. Never copy a
binding or regenerate the identity of an established installation.

1. **Prepare the approved canonical checkout, check [the prerequisites](#check-the-prerequisites) and install the dependencies.** See the [private archive procedure](qualify-private-peer.md#before-you-start).

   ```sh
   bun --no-env-file run bootstrap:private-artifact
   bun install --frozen-lockfile
   ```

   Expect Bun's frozen install summary. *Unverified*.

2. **Check that SSH works without prompts,** with the alias you will give the installer, as the account that owns `~/.agent-bus` on the bus host:

   ```sh
   ssh -o BatchMode=yes <ssh host of the bus host> ls .agent-bus/fluree-token
   ```

   Expected: the file name, with no password or host-key prompt. *Unverified*

3. **Prepare the remote attachment without starting serve:**

   ```sh
   bun run install:launch-agents -- --remote "$ssh_host" --prepare-attachment
   ```

   Expected: a local identity, mode-0600 token copied from the bus host,
   authenticated tunnel, and config, but no serve launcher or job is started or
   bound. Preparation refuses an existing config; do not remove it to repeat
   provisioning. Locate the prepared root privately and have Release Operations
   authorize its exact installation UUID and independently observed ledger pin.
   *Unverified as an installed procedure.*

4. **Bind the independently approved installation and store, then activate:**

   ```sh
   "$approved_bun" --no-env-file --config=/dev/null apps/agent-bus/src/bin.ts bind-existing-ledger \
     --expected-installation "$approved_installation" \
     --expected-incarnation "$approved_incarnation" \
     --expected-head "$approved_head" --expected-commit "$approved_cid"
   "$approved_bun" --no-env-file --config=/dev/null apps/agent-bus/src/bin.ts verify-serve-binding
   ./scripts/install-launch-agents.sh --runtime-only --bun "$approved_bun"
   ```

   The approved checkout is the retained source checkout. Expect `serve-binding-v1`
   from the read-only verification and a running native job after activation.
   On a refusal, preserve the root for [recovery](recover.md#the-serving-binding-is-refused).
   Do not repeat an uncertain attachment under a different pin. *Unverified as
   an installed procedure.*

5. **Check it:**

   ```sh
   launchctl print gui/$(id -u)/ai.rawr.agent-bus.tunnel | grep -E 'state =|pid ='
   launchctl print gui/$(id -u)/ai.rawr.agent-bus | grep -E 'state =|pid ='
   curl -fsS http://127.0.0.1:8096/health
   curl -fsS http://127.0.0.1:8095/health
   agent-bus peers
   ```

   Expected: both agents `running`, `ok`, a Fluree status through the tunnel, and the same peers as on the bus host. The token check in step 6 of [Install on the bus host](#install-on-the-bus-host) works unchanged through the tunnel. *Unverified*

6. **Verify the [MCP registration](#register-the-mcp-server) and [plugin selection](#select-the-plugin-marketplace)** for the chosen installation path. Then [check the first agent](launch-agents.md#check-the-first-agent) on this machine.

### `bun` on the other machine's remote shell

The other machine's non-interactive SSH `PATH` may lack `bun`, so a command run over SSH can fail to find it. Use the approved absolute executable path. The installer accepts `--bun` explicitly and records its resolved path in the launcher. See also [recover](recover.md). *Unverified* for the selected runtime on the other machine.

## If it fails

| What you see | What it means and what to do |
| --- | --- |
| The installer cannot inspect the job or reports that launchd did not unload it | It has not started a replacement for that label. Follow [the job replacement checks](deploy-activate.md#if-it-fails) before retrying. |
| `fluree is not on PATH; install the Fluree CLI (docs/runbooks/install.md), then rerun`, exit status 1 | `fluree` isn't on `PATH` (bus host). Check with `command -v fluree`, fix the `PATH`, rerun. *Rehearsed 2026-10-28* |
| Claude uninstall fails or another scope still declares the marketplace | Stop before removing the marketplace. Check the [standalone owner](#switch-an-owned-standalone-marketplace) in that project. Dropping `--scope user` can remove a project's plugin and data. *Rehearsed 2026-12-27* in disposable homes. |
| The user declaration is gone but the old directory still appears in Claude’s known inventory or listing | Recheck the [standalone scope and installs](#switch-an-owned-standalone-marketplace). Only for the same verified directory and plugin target with no installs or other declarations, set `OLD_ROOT` to the recorded original directory. In a fresh neutral directory run `claude plugin marketplace add "$OLD_ROOT" --scope user --json`. Verify that only the original user declaration returned, then repeat the scoped removal and both inventory checks there. If the source or ownership changed, leave it for the configuration owner. Never edit the inventory by hand. *Rehearsed 2026-12-27* in disposable homes. |
| `Refusing foreign launcher …` | A foreign file, symlink or modified wrapper occupies the launcher path. Establish ownership before moving it aside; the installer will not overwrite it. Fixture-tested; live *Unverified*. |
| `Selected runtime cannot run …` | The selected executable or source cannot run under a minimal environment. Check the exact pin and frozen dependency install before retrying. *Unverified* live. |
| Established state has no matching config, installation identity or binding | Restore the original attributed files. Do not retry as a new installation or create a target. Fixture-tested; live *Unverified*. |
| `The existing serve LaunchAgent cannot be attributed …` | The same-label plist is foreign, unreadable, malformed or names a different state-root spelling. Preserve the job and its plist; identify their owner and the intended original installation before retrying. Fixture-tested; live *Unverified*. |
| `The owned serve LaunchAgent requires its original valid installation-id` or `… missing installation root` | The attributed installation's identity or state is missing or unsafe. Restore that installation's own retained state, not a newly initialized identity. Fixture-tested; live *Unverified*. |
| A runtime-only update fails after replacing a file | Launcher and plist replacement are atomic individually, not together. Inspect both and the job; rerun the qualified installer or follow [deploy rollback](deploy.md). *Unverified* on launchd. |
| `The Fluree server at … does not enforce the bus token` | Another server holds the Fluree port. Find it with `lsof -nP -iTCP:8095 -sTCP:LISTEN`, stop it by its pid, rerun. *Rehearsed 2026-10-28* |
| `Nothing answers at … ; see <log>` | A server didn't come up within 20 s. Read the log it names ([operate](operate.md)) |
| `could not copy the token from <host>` | The `scp` failed or the file isn't a token. Repeat step 2 of [Attach a remote writer](#attach-a-remote-writer) |
| Station binding or role check fails | Keep the original identity and launcher. Follow [station qualification and recovery](deploy.md#qualify-a-packaged-station) before resuming the job. *Unverified* on an installed station. |
| Installed, but sessions aren't woken or a Codex thread is stuck | Start [before diagnosing a missed wake](recover.md#before-diagnosing-a-missed-wake) |
