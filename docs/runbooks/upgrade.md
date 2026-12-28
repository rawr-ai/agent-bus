# Upgrade

Use this after upgrading Bun, Codex, Claude Code, Antigravity, Fluree or the agent-bus plugin: what to recheck, and how running sessions pick up new guidance. Installed versions and the findings to recheck are in [platforms](../platforms/README.md). Putting a new agent-bus version into service is in [deploy](deploy.md).

Each step's expected result ends with how it was verified ([runbook shape](../../AGENTS.md#page-shapes)). The upgrade itself is the owner's act: nothing here installs a new Codex, Claude Code or Fluree. Steps that only read were run on the bus host on 2026-10-28; steps that depend on what an upgrade changes are *Unverified* until one has been followed through, and the guidance section is still to be qualified.

## Before you start

The findings register in [platforms](../platforms/README.md#version-sensitive-findings) names, for each finding, what could make it stale in its "Recheck when" column. After an upgrade, recheck the rows that name what you upgraded. This lists them (the pattern is the part to change):

```sh
rows() { sed -n '/^## Version-sensitive findings/,/^## How claims/p' docs/platforms/README.md |
  awk -F'|' -v w="$1" '/^\| / && NR>4 && $(NF-1) ~ w {print "-" substr($2,1,60) " => " substr($(NF-1),1,70)}'; }
rows 'Codex|daemon|desktop app is|bundled CLI'
rows 'Claude Code'
rows 'Antigravity|agy'
rows 'Fluree'
rows 'Bun'
```

Run it from the repo root. Expected: the rows whose recheck conditions match each pattern; the number changes as findings are added. *Checked read-only 2026-10-28*

When a recheck changes a finding, edit the platform page that owns it (its claim, its basis and the version it was observed on), the findings row, and the installed-versions table; this page doesn't change.

## After upgrading Bun

Put the selected host Bun first on `PATH`. Check its revision and digest on each machine, then run `bun run qualify:toolchain` and `bun run check` in the development worktree. Recheck [Bun behavior](../platforms/bun.md), including adapter parity, child runtime selection and the previous Claude hook against the new writer. *Rehearsed 2026-12-26* with disposable hooks and a bundled writer.

For packaged installs, [build and verify a new release](deploy-activate.md#deploy-a-packaged-release) with the selected host executable. The release pins Bun by identity. Keep the executable at its stable host path and verify the active launcher and process after deployment. A separately deployed private peer keeps its own runtime pin. For source installs keep the matching locked dependencies with the selected executable. *Checked read-only 2026-12-26* against the installed launcher and both available host runtimes.

## After upgrading Codex (CLI or desktop app)

Dependabot checks the pinned stable `@openai/codex` dependency daily and opens a PR. CI checks the candidate's version and protocol and runs a queue round trip on an unloaded disposable thread. A sealed Bus release carries the verified native package. Activate it through [deploy](deploy.md) to move the helper. A desktop update changes the desktop separately. The daemon is a separate process that can run a different version. Check all of them.

1. **Read what is installed now:**

   ```sh
   "$(agent-bus codex-path)" --version
   codex --version
   /Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex --version
   defaults read /Applications/ChatGPT.app/Contents/Info.plist CFBundleShortVersionString
   codex app-server daemon version
   ps -axo pid,lstart,command | grep -E 'app-server( .*)? --listen unix://' | grep -v grep | cut -c1-120
   ```

   Expected: the default Bus helper; the CLI on `PATH`; the desktop’s bundled CLI; the desktop app's version; JSON whose `cliVersion`, `managedCodexVersion` and `appServerVersion` say which versions the CLI, the managed package and the running daemon are; and the daemon's process with its start time. Compare each with the installed-versions table. The daemon's version may lag the CLI's: a managed daemon updates itself ([platforms: Codex](../platforms/codex.md#the-daemon)), and an SSH-started one never does (inferred). *Checked read-only 2026-10-28*

2. **List the findings to recheck** with the command in [Before you start](#before-you-start), pattern `Codex|daemon|desktop app is|bundled CLI`. Rerun each experiment its row names or links, on throwaway threads. The queue methods are experimental and the register says to retest them after every Codex upgrade, and CI qualifies the unloaded queue. In the live retest, look for `Codex wake attempt for <address>` in `serve`'s log, a matching nudge turn in the throwaway thread, and the owner's read of the test mail ([delivery](../architecture/delivery.md#codex-threads)). *Unverified*

   For the macOS handback check, use the repository’s installed dependencies. Set `daemon_binary` and `desktop_binary` to the absolute paths identified in step 1. The pinned source helper runs first. Each process hands off to the next binary in the list, wrapping to the first.

   ```sh
   bun --no-env-file scripts/qualify-codex.ts "$daemon_binary" "$desktop_binary"
   ```

   Expect an owner-scope check, one handback result per binary and the pinned version confirmation. The next process must read one item on the unloaded thread with the same two distinct IDs and text, delete it and see an empty queue. A competing writer must acquire the original thread after ordinary and lost-reply cleanup. A separate subscriber must keep its writer until it unsubscribes. *Rehearsed 2026-12-28 on disposable app-servers.*

   When replacing the packaged helper, supply the old and staged executables as well. This order checks both directions by version. It uses both the pinned source helper and the staged copy. Check the staged version and digest against the release manifest first.

   ```sh
   bun --no-env-file scripts/qualify-codex.ts \
     "$old_helper" "$staged_helper" "$daemon_binary" "$desktop_binary" \
     "$staged_helper" "$desktop_binary" "$daemon_binary"
   ```

   Expect the same checks for all eight handoffs. Keep the desktop UI, live wake delivery and unattended daemon startup as separate observations. *Rehearsed 2026-12-28 with a sealed helper and private homes.*

3. **Verify delivery after activating the new Bus release.** Its next post and removal use the release’s pinned helper ([topology](../architecture/topology.md#processes)). Watch its log for new warnings:

   ```sh
   tail -n 50 ~/.agent-bus/agent-bus.log
   ```

   Expected: `Codex wake attempt …` lines, no run of `Codex wake step failed …` or `Could not nudge …`. Their meanings are in [operate](operate.md). *Unverified*

4. **Separate automatic updates from operator maintenance.** A managed daemon can restart itself on an update and reload threads under the global unload delay, not a borrow's 5 s ([platforms: Codex](../platforms/codex.md#how-long-a-thread-stays-loaded)). A login change or timed-out reply does not authorize an operator restart. A stop can interrupt active work and discard saved turn recovery. Use [operate](operate.md#the-codex-daemon-file-limit-and-restarts) only for separately authorized host maintenance. `codex app-server daemon update` also exists (`--help` says it may interrupt running work); it wasn't tried. *Unverified*

5. **Check for file-limit failures after a daemon start.** The daemon inherits the limit of whatever started it. Look for `Too many open files` in its log. An open-descriptor count does not establish the process's limit. See [file-limit maintenance](operate.md#the-codex-daemon-file-limit-and-restarts). *Unverified*

## After upgrading Claude Code

The terminal CLI and the desktop app's bundled copy are separate installs.

1. **Read what is installed now:**

   ```sh
   claude --version
   defaults read /Applications/Claude.app/Contents/Info.plist CFBundleShortVersionString
   ls ~/Library/Application\ Support/Claude/claude-code/
   claude plugin list
   ```

   Expected: the terminal version; the desktop app's version; one directory per bundled Claude Code version the app keeps (the running sessions use one: see `ps` in [platforms](../platforms/README.md#installed-versions)); and the agent-bus plugin enabled, with the commit its cache copy was made from. Compare with the installed-versions table. *Checked read-only 2026-10-28*

2. **List the findings to recheck** with the command in [Before you start](#before-you-start), pattern `Claude Code`. The hook rows (`asyncRewake`, `timeout`, `claude -p`) are what the wake depends on, so recheck those first. Each was verified live on a throwaway session, so a recheck starts one. No script does this. *Unverified*

3. **Let sessions load the hook again.** Claude Code loads a session's hooks when the session starts ([platforms: Claude Code](../platforms/claude-code.md#plugins)), so a session started before the upgrade keeps the hook it began with. Restart long-running sessions you rely on being woken. The load-at-start rule is verified live in the platform page; after an upgrade, *Unverified*

4. **Check the plugin cache.** Claude Code keeps a copy under `~/.claude/plugins/cache/<marketplace>/agent-bus/<version>`: `rawr-hq` when managed through Habitat (`agent-bus@rawr-hq`), or `agent-bus` for the standalone marketplace (`agent-bus@agent-bus`). After an upgrade, `claude plugin list` should still show the installed `agent-bus` plugin enabled. If its hook manifest or skill changed, follow [When the plugin changed](deploy-activate.md#when-the-plugin-changed); if a standalone release link moved, update it as [After a change to the plugin](#after-a-change-to-the-plugin) says. Select the cache from the reported version, not directory time; run install's [cache check](install.md#install-the-claude-plugin) when using the standalone marketplace. On standalone `agent-bus@agent-bus`, the source cache layout was *Checked read-only 2026-10-28* and release inventory agreement *Checked read-only 2026-11-11*; `agent-bus@rawr-hq` cache layout and behavior after a new platform upgrade remain *Unverified*

## After upgrading Antigravity

1. **Read what is installed now:**

   ```sh
   agy --version
   agy mcp list
   agy plugin list
   ```

   Expected: the `agy` CLI version; `agent-bus` registered at `http://127.0.0.1:8096/mcp` in `~/.gemini/config/mcp_config.json`; and the `agent-bus` plugin installed under `~/.gemini/config/plugins/agent-bus`. Compare with the installed-versions table in [platforms](../platforms/README.md#installed-versions). *Checked read-only 2026-11-30*

2. **List the findings to recheck** with the command in [Before you start](#before-you-start), pattern `Antigravity|agy`. Recheck user config resolution (`$HOME/.gemini/config/` and whether `ANTIGRAVITY_GEMINI_DIR` still leaves `PluginsManager.resolveConfigDir` unchanged), Streamable HTTP tool discovery against `serve`, root `plugin.json` validation (read-only `agy plugin validate --strict --json <projected-dir>`), hook lifecycle capabilities (including whether an asynchronous idle wake or compact-recovery hook was added), and UI worktree path behavior ([platforms: Antigravity](../platforms/antigravity.md)). *Unverified* for an upgrade.

## After upgrading Fluree

[Identify the Fluree operator](operate.md#identify-the-fluree-operator) first. For a separately managed installation, qualify the actual server build and use the manager's approved upgrade and restart procedure in place of step 4.

For routine checks, put the [reviewed transaction server release](../platforms/fluree.md#the-transaction-server) on `PATH`. For a new candidate, use its bundled documentation and review its [conditional update path](../platforms/fluree.md#conditional-updates) before changing the version and source revision together in [the qualifier](../../scripts/qualify-fluree.ts). Run the tests and qualification against that same candidate.

1. **Read the docs for what changed,** at least on indexing, tokens and authentication, and the event stream:

   ```sh
   fluree --version
   fluree docs search "data-auth-mode"
   fluree docs search "events-auth-mode"
   fluree docs get indexing-and-search/fulltext.md
   ```

   Expected: the new version in each result's header (`docs v…`) and the pages the platform page cites ([platforms: Fluree](../platforms/fluree.md)). Look for changed defaults for authentication, CORS and indexing, because the installer's flags and the findings depend on them. *Checked read-only 2026-10-28*

2. **Run the qualification.** The test starts a disposable file store on a loopback port assigned by the OS. After each start, it checks the supervised child’s listener with `lsof` before, between and after the authentication probes. These are point-in-time checks. The qualifier closes its request path during a restart and reopens it only after the checks pass.

   ```sh
   bun run qualify:fluree
   ```

   Expect exit status 0 with `PASS` results for search, authenticated restart, delivery, pinned history and guarded writes. During lag the first subject may have zero or one match, and its shared term may have one or two. Once covered, require one and two respectively at the original commit. A later subject must match during lag. The event-stream reconnect warning during restart is expected. Investigate any `FAIL` against the [Fluree platform findings](../platforms/fluree.md) before upgrading the live server. *Rehearsed 2026-12-28.*

3. **Check first-index timing separately.** The qualifier starts the search comparison on a ledger with bodies already indexed. On a [fresh isolated bus](operate.md#run-an-isolated-bus-for-checks), publish one message with distinct terms in its body and subject. Record the commit. Search for each term separately with `bus_history` immediately and again after five seconds. Check history without `query` to confirm the message is present. Compare the provider’s `index-t` with the commit before interpreting a miss. If the index is behind, send more disposable messages and check both terms again after it catches up. Both must match. If a miss persists, preserve the [evidence for the earlier unresolved gap](../platforms/fluree.md#full-text-search) before restarting. *Unverified* for an upgrade with both terms on a fresh ledger.

4. **Restart the live server on the new binary.** If the `fluree` on `PATH` is the same file as before, restart just Fluree ([operate](operate.md#restart-serve-fluree-or-the-tunnel), step 2). If the binary moved, or the installer's flags changed, rerun the installer, which rewrites the Fluree plist from the `fluree` on `PATH` and restarts both servers ([operate](operate.md#rerun-the-installer-instead)). The key, token and messages survive either way, and the installer re-applies the authentication flags. Then repeat the health and token checks of [install](install.md#install-on-the-bus-host) (steps 4 to 6). The Fluree restart and the installer rerun, with the key, token and messages kept and the token check passing, were *Rehearsed 2026-10-28* ([operate](operate.md#restart-serve-fluree-or-the-tunnel), [install](install.md#rerun-the-installer)); with a new binary, *Unverified*

## After a change to the plugin

The agent-bus plugin includes hook manifests (Claude Code and Codex) and the `agent-bus` skill. When `rawr-hq` owns plugin distribution (`agent-bus@rawr-hq`), follow [When the plugin changed](deploy-activate.md#when-the-plugin-changed). For standalone release deployment (`agent-bus@agent-bus`), select the verified cohort's stable marketplace link only after its server checks, then refresh both native clients even when the underlying skill text is unchanged. The one-time marketplace migration is separate from this steady-state update ([install](install.md#select-the-plugin-marketplace)). For source, update changed plugin content after deploying `serve`. Refresh the Codex plugin separately on each participating home as [install](install.md#install-the-codex-skill-plugin) describes; an installed copy does not refresh a loaded thread's MCP schemas.

```sh
claude plugin marketplace update agent-bus
claude plugin update agent-bus@agent-bus
claude plugin list
```

Expected: `agent-bus@agent-bus` enabled at the selected version. An owner can restart their session or use `/reload-plugins` when supported; do not restart another owner's session. Hooks run the source or release selected by `~/.local/bin/agent-bus`, so a newly started hook follows a launcher change without a plugin text change, while waiting hooks retain loaded code. Native reload behavior is bounded by [platforms: Claude Code](../platforms/claude-code.md#plugins). *Observed live 2026-11-02:* native refresh on both hosts produced complete Claude and Codex plugin copies byte-equal to deployed source; paired release inventory agreement was *Checked read-only 2026-11-11*. Neither proves every already-loaded session refreshed.

## Refreshing guidance in running sessions

Changing what agents are told doesn't change what a running session already holds. Six surfaces carry guidance ([interfaces](../architecture/interfaces.md#instructions-and-wake-texts) says what each owns); each reaches a session by its own route. This is the state of knowledge today, and the *Unverified* routes are to be qualified. Do not treat a shell plugin installation or `/reload-plugins` as refreshing the separately registered agent-bus MCP endpoint: its instructions and schemas are connection-time surfaces, and a loaded thread may still hold their earlier versions.

| Guidance | Where it lives | Reaches a running session | To get it into one |
| --- | --- | --- | --- |
| The MCP instructions (the minimum protocol) | `instructions` in `apps/agent-bus/src/listener.ts`, sent when a client connects | Only on a new connection. A long-running Claude Code session kept the instructions it connected with, and still showed retired ones after a deploy (observed, [platforms: Claude Code](../platforms/claude-code.md#plugins)) | Deploy `serve` first ([deploy](deploy.md)): a client reads the text of the `serve` it connects to. **Claude Code:** restart the session; reconnecting the agent-bus server with `/mcp` should do it without a restart (*Unverified*). **Codex:** start a new thread, or restart the app; whether a thread can reconnect without that isn't recorded (*Unverified*) |
| Tool descriptions, parameter descriptions and bounds, result fields | The schemas and declarations in `packages/protocol/src/` and `plugins/server/mcp/bus/src/toolkit.ts`, listed when a client connects | The same moment as the instructions. A Codex thread keeps the tool list it connected with ([platforms: Codex](../platforms/codex.md#thread-ids-and-codex_thread_id)); a session holding an older list calls the tools by it, and `serve` checks each call against its current schemas (read in `plugins/server/mcp/bus/src/index.ts`, *Unverified* live) | As above |
| The Claude wake text | `formatWake` in `apps/agent-bus/src/claude.ts`, printed by the hook process from the code it loaded when it started | Only from a hook started after the deploy. A hook already waiting keeps the code it loaded, and a restart of `serve` makes that same process retry, so its next wake can still carry the old text (read in `apps/agent-bus/src/claude.ts`) | Deploy the approved source or release binding ([deploy](deploy.md)). A new hook starts at the session's next arming point, a start or the end of a turn, and its `bus_wake` call ends the older one ([delivery](../architecture/delivery.md#claude-code-sessions)). An idle session's hook is replaced only when it next takes a turn; only its owner may choose to restart it |
| A Codex nudge's text | [`formatNudge`](../../services/bus/src/service/modules/wake/model/policy/codex.ts) in the wake policy, posted into a thread's queue | Not for a nudge already queued: it is reused unchanged, and runs or is removed with its old text. A change reaches a thread with its next new nudge ([delivery](../architecture/delivery.md#codex-threads)) | Nothing to do. The text's first sentence (`nudgeHead`) must stay the same, because the deliverer recognises waiting nudges by it |
| The `agent-bus` skill | `plugin/skills/agent-bus/`, carried in installed plugins and published as server resources | **Claude Code:** after the plugin updates, in a session started afterwards; pickup by an already-running session is unverified ([platforms: Claude Code](../platforms/claude-code.md#plugins)). **Codex:** native installation and fresh prompt discovery of `agent-bus:agent-bus` are qualified ([platforms: Codex](../platforms/codex.md#what-a-codex-plugin-can-carry)). A shell installation does not refresh an already-loaded desktop or daemon thread's plugin set; cross-process refresh remains unverified ([skill loading](../platforms/codex.md#how-codex-finds-skills-and-shows-them-to-the-model)). **Antigravity:** startup skill listing, on-disk `SKILL.md` reads and unverified mid-session catalogue refresh are bounded by [platforms: Antigravity](../platforms/antigravity.md#plugins-and-hooks). **Hosted:** one fresh conversation showed the same-plugin skill in Sources and an existing conversation reported reading `SKILL.md`; [client evidence](../platforms/mcp-openapi.md#direct-host-and-http-admission) records the limits | **Curated `rawr-hq`:** follow [When the plugin changed](deploy-activate.md#when-the-plugin-changed). **Standalone Claude Code:** `claude plugin marketplace update agent-bus`, then `claude plugin update agent-bus@agent-bus`, then a new session ([After a change to the plugin](#after-a-change-to-the-plugin)). **Standalone Codex:** follow [Install the Codex skill plugin](install.md#install-the-codex-skill-plugin), including the complete installed-copy and fresh prompt discovery checks. **Hosted:** [update the existing workspace plugin's skill](deploy-hosted-guidance.md#update-the-existing-hosted-plugins-skill) and check the intended client. Tell active participants where to read the updated skill and references; do not restart another owner's session to force it |
| CLI help | `apps/agent-bus/src/bin.ts` | At once, in the next command | Deploy |

To see what a freshly connecting client gets, ask `serve` for its instructions. This is a new connection, which is what a restarted session makes:

```sh
curl -s -X POST http://127.0.0.1:8096/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"check","version":"1"}}}' |
  grep -o '"instructions":"[^"]\{0,120\}'
```

Look for the opening words `Agent Bus: Join once with bus_join at your own address`. Compare them with the instructions a running session reports. *Rehearsed 2026-12-23* on a disposable loopback port. *Unverified* for sessions already connected during an upgrade and for client reconnection without a restart.

## If it fails

| Symptom | Fix |
| --- | --- |
| A recheck no longer holds | Don't change this runbook. Update the platform page's claim and register row, then decide whether the architecture page that rests on it changes (the register's "Described in" column names it) |
| `bun run qualify:fluree` prints a `FAIL` | The new Fluree breaks a claim the bus relies on. Don't rerun the installer on it; reinstall the previous binary, or stay on it and record the finding in [platforms: Fluree](../platforms/fluree.md) |
| `Codex wake step failed …` after a Codex or desktop update | [Operate](operate.md) for the log's meaning, [recover](recover.md) for a wedged daemon or a stuck thread |
| Borrowed turns run as an earlier user | Restart the daemon: [recover](recover.md) |
| Sessions aren't woken after a Claude Code upgrade | Restart them so the hook loads again, check `claude plugin list`, then [recover](recover.md) |
