# Activate a release or source version

Bind the launcher, serve, viewer and plugins to a reviewed packaged release or source commit. Use this page for rollback and the shared hosted skill branch. The [deploy directory](deploy.md) has the prerequisites. Verification is in [deploy checks](deploy-checks.md), and the coordinated rebind is in [hosted peer](deploy-hosted-peer.md).

## Before you start

Start with [deploy's prerequisites](deploy.md#before-you-start). For an ordinary upgrade or source rollback, run the [binding preflight](deploy.md#check-a-paired-admission-target). For the first successor to an established paired R1 installation, follow [retirement](deploy-transitions.md#retire-paired-mailbox-evidence).

## Deploy a packaged release

**If this change affects an installed ChatGPT Business connection,** complete the [hosted tools baseline](deploy-hosted-peer.md#accept-hosted-tools-in-work) before activation in step 3 or any earlier binding or catalogue change. Follow that procedure's hold and scoped-repair conditions.

This lane needs an established installation and its valid delivery identity. First provisioning still follows [install](install.md). The release carries its own runtime, bundles and installer; the destination needs no build, dependency install or checkout change. Retain previous releases, runtimes, source dependencies and recorded launcher/viewer bindings for rollback. Never edit a sealed release or remove one named by a running process or rollback record.

The binding mechanism, source/release transitions and complete rollback have been rehearsed under disposable launchd jobs. These newly written manual steps remain *Unverified as an exact operator sequence*; their individual mechanisms have qualification and rehearsal coverage. Do not equate that with live client proof. *Observed live 2026-11-11:* both installations' CLI/server/plugin bindings agreed on one release; the existing viewer on one installation agreed too. A fresh native desktop session there loaded the skill and handled an independently sent idle wake/read, and its viewer rendered six pinned rows. An existing Claude session on the other installation handled its installed-hook wake/read; a [fresh interactive CLI session](../platforms/claude-code.md#plugins) later loaded the skill and handled an idle wake/read there too; **a fresh desktop Code-tab session there remains Unverified.** This is not a claim that all release checks are complete.

1. **Pin and bootstrap-check the artifact.** Build from the reviewed commit in a development worktree if needed, using the approved Bun first on `PATH`:

   ```sh
   "$approved_bun" --no-env-file scripts/release.ts build \
     --bun "$approved_bun" --out "$releases" --commit "$candidate"
   ```

   Record the printed id and manifest digest in the release decision. Copy the complete read-only directory, preserving modes. Set `R` to its absolute destination root and `D` to that externally recorded digest, not a freshly trusted value read from the candidate. Before executing any bundled code, use system tools:

   ```sh
   ls -ld "$R" "$R/runtime" "$R/app" "$R/manifest.json" \
     "$R/runtime/bun" "$R/app/release.js" "$R/app/bunfig.toml" \
     "$R/app/install-launch-agents.sh"
   shasum -a 256 "$R/manifest.json"
   grep -A1 -E '"path": "(runtime/bun|app/release.js|app/bunfig.toml|app/install-launch-agents.sh)"' "$R/manifest.json"
   shasum -a 256 "$R/runtime/bun" "$R/app/release.js" \
     "$R/app/bunfig.toml" "$R/app/install-launch-agents.sh"
   ```

   Expected: manifest digest equals `D`, and each listed file hash equals its entry in that anchored manifest; root, runtime, app and bootstrap files are real directories/regular files, not links. Stop on any mismatch before running them. Then verify the complete cohort:

   ```sh
   "$R/runtime/bun" --no-env-file --config="$R/app/bunfig.toml" \
     "$R/app/release.js" verify "$R" --expect "$D"
   ```

   Expected: exit 0 and `ok: true`; exact file set, hashes, modes, runtime and embedded release identities match.

2. **Preserve and inspect the previous cohort.** Record the launcher binding, the previous release's `commit` from its `manifest.json` (or, when leaving a source binding, the deployed source commit), owned `serve` plist/process, stable marketplace and client versions, any installed viewer and its previous plist, plus state/configuration identity. Use the status command in step 5 and the existing health/query/delivery checks before changing anything. Keep the source primary detached and unchanged for a release activation. Stop on foreign ownership or an unknown binding. *Checked read-only 2026-11-11* for the paired activation's release agreement; a new candidate still needs its own baseline.

3. **Bind the launcher and restart only `serve`:**

   ```sh
   /bin/sh "$R/app/install-launch-agents.sh" --release "$R" --expect "$D"
   ```

   Expected: launcher selects R's own Bun, sealed config and `app/cli.js`; the existing owned serve plist, Fluree, tunnel, configuration, credentials and identity remain unchanged. Release mode cannot combine with `--bun`, `--remote` or `--runtime-only`. Run the restart, query-tools and end-to-end checks in [deploy checks](deploy-checks.md) before advancing guidance. If first upgrading hostname routing, use [the paired transition](deploy-transitions.md#switch-to-stable-native-delivery), not independent restarts.

4. **Move an existing viewer, and update plugins when applicable:**

   ```sh
   "$R/runtime/bun" --no-env-file --config="$R/app/bunfig.toml" \
     "$R/app/release.js" viewer "$R" --expect "$D"
   ```

   Expected: an owned viewer keeps its port, environment and logs and runs R's viewer; an absent viewer stays absent.

   - **When `rawr-hq` owns plugin distribution (`agent-bus@rawr-hq`):** skip `release.js plugin`. Do **not** create `~/.local/share/agent-bus/marketplace`: hooks already invoke `~/.local/bin/agent-bus` (updated in step 3), and creating the standalone marketplace directory beside `agent-bus@rawr-hq` clients causes `release.js status` to report a conflicting marketplace (`agree: false`). Set `previous` to the commit recorded in step 2 (the previous release's `manifest.json` `commit`, or the deployed source commit when leaving a source binding) and `candidate` from R's `manifest.json` `commit` field, then check the full delta (`git diff --name-only "$previous" "$candidate" -- plugin/ .claude-plugin/`), not only the last commit: if `plugin/` or `.claude-plugin/` changed across that delta, follow [When the plugin changed](#when-the-plugin-changed) after every `serve` fronting the ledger and any [connected hosted peer](deploy-hosted-peer.md#when-a-hosted-peer-is-connected) pass their checks (only the named hosted release owner's verified cut, capped at what every native `serve` fronting the ledger supports, advances `release/hosted`; a native-only deploy or an installation with no hosted peer of its own leaves `release/hosted` unchanged and uses the held-skill or manifest-only lane).
   - **When the standalone release marketplace owns plugin distribution (`agent-bus@agent-bus`):** repoint `~/.local/share/agent-bus/marketplace/plugin` and refresh clients:

     ```sh
     "$R/runtime/bun" --no-env-file --config="$R/app/bunfig.toml" \
       "$R/app/release.js" plugin "$R" --expect "$D" \
       --marketplace "$HOME/.local/share/agent-bus/marketplace"
     ```

     Expected: the real marketplace directory's `plugin` link names R. Use [first marketplace migration](install.md#select-the-plugin-marketplace) once when leaving source; otherwise use [the steady-state refresh](#when-the-plugin-changed). Never replace a foreign job or marketplace.

5. **Verify agreement and real behavior on every affected installation.** Use absolute native client executable paths for the intended client homes:

   ```sh
   "$R/runtime/bun" --no-env-file --config="$R/app/bunfig.toml" \
     "$R/app/release.js" status --claude "$CLAUDE_BIN" --codex "$CODEX_BIN"
   agent-bus --version
   ```

   Expected: JSON `agree: true`, launcher, `serve` and any configured viewer name R with no pending viewer start, CLI reports R's embedded identity, and Claude/Codex plugins agree under one coherent topology: either `marketplace: "absent"` (or `"excluded"` with `--marketplace none`) with one enabled `agent-bus@rawr-hq` registration per non-excluded client at one shared version, or `marketplace: "release"` naming R with one enabled `agent-bus@agent-bus` registration per non-excluded client at R's id. **Status exit 0 alone is not success, and `status` checks Claude/Codex registration topology only** — it does not verify projected file bytes, the approved `rawr-hq` immutable tag, or Antigravity plugins; compare installed plugin/skill contents or tag selection separately when `plugin/` changed ([When the plugin changed](#when-the-plugin-changed)). Missing inspection is unknown, not absence; use `none` only to exclude an intentionally unused client (or `--marketplace none` alongside excluded clients). Repeat health/query/delivery checks, real owned native wake/read and fresh skill discovery, and an existing viewer's pinned real-data check. Installed agreement alone proves none of those. Record results individually, including missing proof. *Checked read-only 2026-11-11* for paired standalone release agreement; `rawr-hq` status agreement is unit-tested in `test/release-status.test.ts` and *Unverified* live until cutover completes.

### Release rollback and partial failure

The guarded routine rollback is only to a previously verified target that
understands the same serving binding and current ledger. A conditional R1
rollback needs the original admission evidence and
[separately qualified recovery](recover.md#the-serving-binding-is-refused).
Do not use a file writer, overwrite a binding or roll back the ledger.

Verify the previous release against its retained external digest before using it. Review overlap compatibility: waiting hooks and loaded guidance from the newer release must work with or be refused safely by the older server, which must decode newer stored entries and retain public-query guarding. Include any [connected hosted peer](deploy-hosted-peer.md#when-a-hosted-peer-is-connected) in the rollback record, holding its attributed host stopped before a downgrade when the previous Bus cannot satisfy its contract. On downgrade, move guidance first according to the recorded plugin topology: on standalone `agent-bus@agent-bus` installations, select the previous release's marketplace link and refresh clients (and when a connected hosted peer's marketplace vendors the skill separately, also follow step 4 of [advancing the hosted skill branch](#advance-the-hosted-skill-branch)); on `rawr-hq`-managed installations (`agent-bus@rawr-hq`), where native and hosted clients share `rawr-hq`'s vendor lock, keep `~/.local/share/agent-bus/marketplace` absent and follow step 4 of [advancing the hosted skill branch](#advance-the-hosted-skill-branch) — leave `release/hosted`, `rawr-hq` and `agent-bus@rawr-hq` unchanged when the previous Bus supports the current guidance and hooks, or otherwise revert the `rawr-hq` vendor/manifest merges made after the previous release newest first, bump the plugin version forward, publish the new immutable tag and `current-main` selection, converge `claude`, `codex` and `agy` homes via `habitat agent plugins sync --channel current-main`, and rewind `release/hosted` under lease before downgrading `serve` (never create a standalone marketplace beside `agent-bus@rawr-hq`). Then restore/rebind an existing viewer, and bind the launcher to the previous release. Use the ordinary installer only for same-format rollback; otherwise follow the held binding above. Repeat step 5 and all applicable checks. Keep newer release files while an old process still uses them. The source → release A → B → A → source mechanism is rehearsed for standalone plugins; live rollback and `rawr-hq` rollback remain *Unverified*.

Run [the target's binding check](deploy.md#check-a-paired-admission-target) before the preceding guidance-first sequence, not only before rebinding the launcher. A failed or unavailable check leaves the entire cohort unchanged.

To return to a source that proves the same binding, move client plugins first according to the recorded topology: on standalone `agent-bus@agent-bus` installations, migrate the clients back to the recorded primary marketplace using [install's remove-and-add procedure](install.md#select-the-plugin-marketplace), not a release marketplace link pointed at an unversioned source plugin; on `rawr-hq`-managed installations (`agent-bus@rawr-hq`), keep `~/.local/share/agent-bus/marketplace` absent, do not add the primary checkout as a second marketplace, and follow the same step-4 `rawr-hq` rollback rule above (leave a compatible `rawr-hq` projection in place, or revert newer `rawr-hq` vendor/manifest merges, bump the version forward, publish/sync the rollback tag and rewind `release/hosted` under lease before downgrading `serve`). Restore the viewer with the trusted release tool's `viewer-restore --from "$record"`, using its recorded source plist. Restore the approved clean, detached source and frozen dependencies with its exact Bun as in [the source lane](#deploy-a-new-version), then use the retained upgraded installer:

```sh
AGENT_BUS_REPO="$primary" /bin/sh "$R/app/install-launch-agents.sh" \
  --runtime-only --bun "$previous_bun"
```

Expected: source launcher, server, viewer and source plugins match the recorded previous cohort; state and delivery identity remain intact. Verify those identities and behavior through the source lane: release status's `agree` is release-specific and is not a source-success criterion. An older installer may refuse the release launcher, so do not substitute it. The manual sequence's shared verification mark above applies; this is not live rollback evidence.

If a same-format step fails, inspect `status` per surface and re-run only the failed owned step for the named target, or restore every changed surface in downgrade order. For a cursor-format transition failure, keep the writer held and use [the recovery specific to its cursor phase](recover.md#cursor-format-transition-refused). An unfinished viewer start leaves a marker and the viewer stopped: re-run `viewer` or `viewer-restore`, never remove the marker to claim success. If no coherent state can be restored, disable and boot out only the positively identified owned serve/viewer jobs (`launchctl disable gui/$(id -u)/<label>`, then `launchctl bootout gui/$(id -u)/<label>`). They stay stopped across login; enable and bootstrap only after reviewed repair. A held failure is not successful rollback. *Unverified for live recovery; split-binding recovery and guarded stop were exercised in the disposable rehearsal.*

## Deploy a new version

**If this change affects an installed ChatGPT Business connection,** complete the [hosted tools baseline](deploy-hosted-peer.md#accept-hosted-tools-in-work) before activation in step 4 or any earlier binding or catalogue change. Follow that procedure's hold and scoped-repair conditions.

This is the supported **source-binding lane**, including source rollback. For an installation already bound to a package, use [the release lane](#deploy-a-packaged-release) instead; do not advance its retained primary merely to activate a release.

Use the [same binding preflight](deploy.md#check-a-paired-admission-target) in a separate checkout
before switching the primary. An incompatible source target is not a valid rollback.
Do not bypass the current guarding installer.

1. **Identify the primary explicitly** from the deployment record, not from `readlink`: the launcher may be a regular managed file. In that checkout record `git status --short --branch`, `git rev-parse HEAD`, `git rev-parse HEAD^{tree}`, the running `serve` process and its launcher/runtime binding. Stop if the tree is dirty, attached to a branch, or its identity differs from the approved record. Preserve both old source and exact runtime for rollback. *Observed live 2026-11-05* on both machines.

2. **Check the existing service** with [the query tools' check](deploy-checks.md#query-tools), [the restart check](deploy-checks.md#check-that-serve-restarted) and [the end-to-end check](deploy-checks.md#check-the-bus-end-to-end) on each machine. Record results and arrange an owned real Claude participant for the later wake check. The query check was *Checked read-only 2026-11-02* on both installed endpoints after activation; the preceding release used the containment check instead. The end-to-end command was *Observed live 2026-11-01*.

3. **Review, merge and pin the candidate.** Coordinate the release decision with the accountable deployment owner, verify the intended PR sequence merged through Graphite, fetch remote `main`, and confirm the reviewed candidate is on it and descends from the recorded previous commit. Compare its exact commit and tree with the release decision, and inspect the full delta before activating. A newer remote head is not automatically the reviewed candidate. Routine release decisions may be made by agents through their review loops; no standing human prompt is required. *Observed live 2026-11-02.*

4. **Activate the pinned source only in a clean, detached primary**, after the reviewed compatibility and rollback rehearsal. Set `candidate` to the exact approved commit and `previous` to the recorded deployed commit:

   ```sh
   git merge-base --is-ancestor "$previous" "$candidate"
   git merge --ff-only "$candidate"
   git rev-parse HEAD HEAD^{tree}
   ```

   Expected: the ancestry check succeeds, fast-forward succeeds, and both printed identities match the reviewed release decision. Stop on any mismatch. *Observed live 2026-11-05* on both machines' clean, detached primaries; a live rollback (step 8) remains *Unverified*.

5. **Install the reviewed locked dependencies with the approved absolute Bun executable**, after checking its version and identity. If the target requires a private archive, follow the [private archive procedure](qualify-private-peer.md#before-you-start) before the frozen install.

   ```sh
   "$approved_bun" --no-env-file run bootstrap:private-artifact
   ```

   The bootstrap in this deployment lane is *Unverified*. Then install the frozen dependencies.

   ```sh
   "$approved_bun" install --frozen-lockfile --ignore-scripts
   "$approved_bun" install --cwd runtime/codex --frozen-lockfile --ignore-scripts  # on revisions with runtime/codex
   ```

   Expected: the locked install completes without changing the lockfile. The development-only Effect vendor preparation is not needed by the running server. A frozen-lockfile mismatch is a failure, not permission to update the lock. *Rehearsed 2026-11-02* for both selected and previous cohorts on the disposable installation.

6. **Apply the reviewed service change.** Do not use this restarting lane to cross the cursor format boundary. On the first upgrade from hostname routing, use [the cohort procedure](deploy-transitions.md#switch-to-stable-native-delivery) instead of restarting the machines separately. Otherwise, if only source changed and the existing launcher and service configuration remain correct, restart just `serve` with `launchctl kickstart -k gui/$(id -u)/ai.rawr.agent-bus`. If the runtime binding changes, use the retained, qualified upgraded installer, not the old whole installer:

   ```sh
   AGENT_BUS_REPO="$primary" "$retained_installer" --runtime-only --bun "$approved_bun"
   ```

   Here `primary`, `retained_installer` and `approved_bun` are absolute paths recorded in the decision. This mode updates the launcher and restarts `serve`, not Fluree, the tunnel or credentials. It keeps an existing owned `serve` plist unchanged and waits on that job's own port; it refuses another shape under the label, or an `AGENT_BUS_PORT` or `AGENT_BUS_DIR` that disagrees with the job's. Inspect other installer changes individually: run a full installer only when separately justified and approved, because it reprovisions service configuration and restarts Fluree or the tunnel. *Rehearsed 2026-11-02* on the disposable installation: old symlink adoption, exact managed arguments and unchanged Fluree, configuration and credentials.

7. **Verify the activated pair on each machine.** Confirm exact source commit and tree, installed dependency and Bun identities, launcher contents, LaunchAgent arguments, and the running process entrypoint and start time. Run the restart, query tools and end-to-end checks, then verify a real Claude wake through an owned participant. Do not restart another owner's session to force its hook to rearm. Refresh the plugin only if its source changed ([When the plugin changed](#when-the-plugin-changed)). Record every result and its basis; a stand-in hook or a health response alone is insufficient. *Observed live 2026-11-02:* identities, query checks and controlled delivery passed on both; real wakes passed with independent observation on one and a correlated participant receipt on the other.

8. **On failure, restore the complete approved previous state.** This source rollback is same-format only: if the target is legacy and the current format is exact, keep `serve` stopped for forward repair or a separately verified packaged transition. Use only a previous source that refuses or validates queries and preserves public response projection; hold and repair forward if that is not possible. When `rawr-hq` owns plugin distribution (`agent-bus@rawr-hq`), move guidance first before downgrading `serve`, following the step-4 `rawr-hq` rollback rule in [Release rollback and partial failure](#release-rollback-and-partial-failure). Confirm the primary is clean and detached, switch it explicitly to the recorded previous commit, verify its commit and tree, stage any [private archive pinned by that target](qualify-private-peer.md#before-you-start), and use its exact old Bun to install its frozen dependencies. Run the retained upgraded installer with `AGENT_BUS_REPO="$primary" --runtime-only --bun "$previous_bun"`. Repeat the identity, query tools, delivery and real-wake checks. Do not use `git reset --hard`, rely on a mutable `PATH`, or run the old whole installer against the new managed launcher. On standalone source installations (`agent-bus@agent-bus`), refresh a changed plugin after restoring the checkout. *Rehearsed 2026-11-02*, with the containment check in place of the query tools check: complete source/dependency/runtime rollback under launchd at the same disposable canonical path, with a waiting candidate hook waking against the old server. A live-primary rollback remains *Unverified*.

## Inactivity and mutes: every `serve` first

Do-not-disturb is honoured per machine, because each `serve` wakes only its own joins ([delivery](../architecture/delivery.md#when-unread-mail-doesnt-wake-inactivity-and-mutes)). A `serve` from before `bus_activity` ignores command nodes and wakes its joins as it always did, which errs toward contact and loses nothing. So the release that brings `bus_activity` has no write-order prerequisite, but its guidance does:
1. Deploy and check every `serve` that fronts the shared ledger, following the lanes above and [deploy checks](deploy-checks.md).
2. Only then refresh the plugin (next section) and the Codex skill, whose guidance tells agents to go inactive instead of leaving. Until every `serve` runs the release, don't promise do-not-disturb to anyone.

Rolling back to an earlier release from the orientation release onwards is allowed: addresses read as active and unmuted there, and the command nodes stay in the ledger. Rolling forward again restores activity and mutes from them, unless a leave, takeover or another session's join has reset the address since. Rollback targets from before the orientation release are unverified. Never add a message `kind` to carry activity: an earlier `serve` fails to decode the whole read window that holds it.

## When the plugin changed

A change under `plugin/` or `.claude-plugin/` across the full deployed-to-candidate delta (`git diff --name-only "$previous" "$candidate" -- plugin/ .claude-plugin/`, with `previous` set to the deployed release or source record's commit rather than `HEAD~1`) isn't delivered by a source fast-forward or launcher swap. Verify the new `serve` first, so it already has the commands and tools the new hook or skill expects.

On installations where `rawr-hq` owns plugin distribution (`agent-bus@rawr-hq`):
- **When the `release/hosted` gate is open (this deployment is the named hosted release owner's, its [hosted transition](deploy-hosted-peer.md#when-a-hosted-peer-is-connected) has passed its client check, and every native `serve` fronting the ledger already runs at or past the target cut; [advancing the hosted skill branch](#advance-the-hosted-skill-branch) remains authoritative for the shared `rawr-ai/agent-bus` ref):** advance `refs/heads/release/hosted` to that verified cut — never past what every native `serve` fronting the ledger supports ([every `serve` first](#inactivity-and-mutes-every-serve-first)), and never past the hosted peer's `expectedBusVersion`. Run `vendors update --source agent-bus` in `rawr-hq` on every advance, because its lock names the commit (see [step 3](#advance-the-hosted-skill-branch)); because `vendors update` copies only the skill, also make a reviewed edit to `rawr-hq`'s `.claude-plugin/plugin.json` and `.codex-plugin/plugin.json` manifests whenever hooks changed, and bump the plugin version. Then publish the new immutable tag and `current-main` selection in `rawr-hq`, and converge `claude`, `codex` and `agy` homes with `habitat agent plugins sync --channel current-main`.
- **Otherwise the `release/hosted` gate is closed (for example, a native-only deploy while the hosted peer or another native `serve` fronting the ledger remains on an older Bus, or an installation with no hosted peer of its own — `release/hosted` is a shared repository ref consumed by hosted workspaces and `rawr-hq`, so a machine or ledger lacking its own bridge must leave `release/hosted` unchanged; a separate source repository with no hosted consumers is outside this runbook):** do **not** advance `release/hosted`. If only the skill changed, skip `vendors update` and skip publishing a new `rawr-hq` skill-vendor tag, keep native clients on the existing `release/hosted`-pinned skill projection (confirming the new native `serve` honors that prior guidance), and record the intentional guidance lag in the deployment record until every `serve` and the hosted release reach the cut. If a native hook manifest changed while `release/hosted` stays held, author a manifest-only edit in `rawr-hq` and bump the plugin version without moving `release/hosted` or running `vendors update`, publish the new immutable tag and `current-main` selection, converge homes, and record the held skill pin.
- **Verify projections separately from `status`:** compare the installed plugin versions and projected skill/hook files against the approved `rawr-hq` tag across `claude plugin list`, `"$CODEX_BIN" plugin list --marketplace rawr-hq --json` and `agy plugin list` (`release.js status` verifies Claude/Codex registration topology only, not projected file bytes, tag equality or Antigravity). *Unverified as an end-to-end `agent-bus@rawr-hq` sync.*

On standalone marketplace installations (`agent-bus@agent-bus`), first select the verified release's stable marketplace link in the release lane above. After the [one-time marketplace migration](install.md#select-the-plugin-marketplace), the native refresh commands are the same for source and release bindings:

```sh
claude plugin marketplace update agent-bus
claude plugin update agent-bus@agent-bus
claude plugin list
```

Expected: `claude plugin list` shows `agent-bus@agent-bus` enabled at the selected version. Sessions get the change when they next start, or with `/reload-plugins`. A source-only code change needs no plugin refresh; every release link change does, because its manifests carry that release's identity. *Done 2026-10-29* for the source docs-consolidation deploy; release inventory agreement *Checked read-only 2026-11-11*.

Then check that the installed copy holds what the selected source or release's `plugin/` holds, the hooks manifest and the agent skill, in the cache directory named by its reported version (read-only):

```sh
cache=~/.claude/plugins/cache/agent-bus/agent-bus
newest=$cache/$(claude plugin list | awk '/agent-bus@agent-bus/{f=1} f&&/Version:/{print $2; exit}')
ls "$newest/.claude-plugin/plugin.json" "$newest/skills/agent-bus/SKILL.md" "$newest/skills/agent-bus/references"
```

Expected: the manifest and `SKILL.md` listed, then the same reference files as the selected tree's `skills/agent-bus/references/` (currently six: `activity.md`, `addressing.md`, `orientation.md`, `queries.md`, `refusals.md` and `runtimes.md`); the directory is the one named by the `Version` that `claude plugin list` shows. Don't pick the newest directory by time: an update writes an `.orphaned_at` marker into the old one, which makes it the newest. A cache made before the skill shipped has only the manifest, and `ls` then says `No such file or directory` for the skill: update the plugin. *Rehearsed 2026-10-28* on a copy of `plugin/` laid out as the cache, when the references were `queries.md` and `runtimes.md`; the live cache, made before the skill shipped, correctly lacked it (*Checked read-only 2026-10-28*). The six-file list is read from the tracked tree, *Unverified* against a cache.

Also refresh the Codex plugin on every machine and Codex home with participants, following [the native installation and discovery check](install.md#install-the-codex-skill-plugin). MCP registration exposes the skill resources but does not install native hooks or establish that Codex loads them. Notify active participants of the changed guidance and its source path; do not equate an installed cache with a refresh of already-loaded threads. *Observed live 2026-11-01:* native refresh repaired a manifest-only installation on one machine and installed the missing plugin on the other. Source equality and fresh prompt discovery were *Checked read-only 2026-11-01* on both.

## Advance the hosted skill branch

A workspace marketplace can vendor `plugin/skills/agent-bus` with Habitat's `vendors update` instead of copying it by hand. It tracks `refs/heads/release/hosted`, which names the newest release whose guidance the hosted peer supports. Guidance therefore reaches the hosted client only with a server that can honor it. Tracking `main` would let guidance land first. The marketplace's vendor lock admits one exact commit of this branch, so the branch and the lock move together.

The hosted release is the source commit in the release record for the Bus that the hosted peer's selected source binds to (its `expectedBusVersion`). It is not `main`, the local primary, or the other machine's release. Adopting a marketplace for the first time means authoring its source, provenance, lock and release-input records by hand, because Habitat has no bootstrap command. The marketplace's own README records its update invocation. Steps 1 and 2 and the rewind in step 4 run in a `rawr-ai/agent-bus` checkout whose `origin` is that repository; step 3 and the rest of step 4 run in the marketplace repository.

1. **Create the branch once, at the commit the lock admits.** With approval, set `release_commit` to the marketplace lock's `admitted.sourceCommit`, which must be the hosted release:

   ```sh
   (
   set -eu
   : "${release_commit:?set release_commit first}"
   commit=$(git rev-parse --verify "$release_commit^{commit}")
   test -n "$commit"
   rc=0
   git ls-remote --exit-code origin refs/heads/release/hosted >/dev/null || rc=$?
   if [ "$rc" -ne 2 ]; then
     echo 'release/hosted exists or the remote is unreachable; use step 2 or retry.' >&2
     exit 1
   fi
   git push origin "${commit}:refs/heads/release/hosted"
   test "$(git ls-remote origin refs/heads/release/hosted | cut -f1)" = "$commit"
   )
   ```

   Expected: the branch exists at exactly that commit. Creating it from `main` or a newer release would put it past the lock, so the first update would author changes instead of converging. Protect the branch against deletion where the repository settings allow. If you also block force-pushes, allow the release operator to bypass the block, because the rollback in step 4 needs one. *Rehearsed 2026-11-30 against a disposable bare remote under zsh and bash:* an unset or empty commit, a second creation and an unreachable remote were refused. Creating the live branch is *Unverified*.

2. **Advance it after each hosted transition.** After the named hosted release owner records a passing [hosted transition](deploy-hosted-peer.md#when-a-hosted-peer-is-connected), including [protocol and member acceptance](deploy-hosted-peer.md#accept-hosted-tools-in-work) for a connected ChatGPT Business plugin, and every native `serve` fronting the ledger is verified to support that cut ([every `serve` first](#inactivity-and-mutes-every-serve-first)), set `release_commit` to the owner's recorded served cut and fast-forward the branch to it, never past it. Hold the branch while a required check is pending, failed or unverified:

   ```sh
   (
   set -eu
   : "${release_commit:?set release_commit first}"
   commit=$(git rev-parse --verify "$release_commit^{commit}")
   test -n "$commit"
   git fetch origin refs/heads/release/hosted
   git merge-base --is-ancestor FETCH_HEAD "$commit"
   git push origin "${commit}:refs/heads/release/hosted"
   )
   ```

   Expected: the ancestry check succeeds and the push fast-forwards. If the branch is already at that commit, the push prints `Everything up-to-date` and nothing else changes. A failed check stops the block before the push. Never force-push this branch outside the rollback in step 4. *Rehearsed 2026-11-30 against a disposable bare remote under zsh and bash:* fast-forward, an up-to-date rerun, and refusal of a backward, unset or empty commit. A live advance is *Unverified*.

3. **Author the marketplace change.** On a new branch of the marketplace repository, run `habitat agent plugins vendors update --source agent-bus`. Pass the marketplace's recorded content workspace, repository identity and content authority, its remote URL, the new branch's ref, its `HEAD` commit and tree, and its release-input path. Every flag is required, and a stale commit or tree is refused as `LocalDrift`. Expected: any advance authors a reviewable change, even when the skill bytes are unchanged, because the lock names the commit. The update rewrites the vendored skill directory on every advance and lists it among its changed paths, so judge the change from `git diff`. When the skill bytes are unchanged, only `.habitat/release-input.json` and the source, provenance and lock records under `vendor/` differ. When skill files differ, also bump the plugin's `.codex-plugin/plugin.json` version, which the update never edits. Review and merge each change: skipping one leaves the lock behind the branch. Then sync and reread the plugin as described in [the hosted plugin update](deploy-hosted-guidance.md#update-the-existing-hosted-plugins-skill). For Business, verify that the recorded [member acceptance](deploy-hosted-peer.md#accept-hosted-tools-in-work) covers the final effective state before closing the rollout. Don't edit the vendored skill by hand; the next update refuses local edits as drift. *Read in Habitat's source:* the commit-level classification, the rewritten paths and the required flags. *Rehearsed 2026-11-30 against a disposable mirror:* the first update converged with no writes, a local skill edit was refused as drift, and a fast-forward authored exactly the new skill. A live advance is *Unverified*.

4. **On rollback, move guidance first.** As in [release rollback](#release-rollback-and-partial-failure), decide guidance before rebinding the hosted Bus. If the previous server supports the current guidance, leave the branch and marketplace as they are: the branch still names the newest guidance the hosted peer supports. Otherwise, before the downgrade:
   - Revert every marketplace vendor merge made after the previous release, newest first. This restores the skill and all four records together; reverting only the records leaves the newer skill, which is refused as drift.
   - In the same change, bump the plugin version forward.
   - Merge, sync and reread the plugin.
   - Rewind the branch. Set `previous_commit` to the reverted lock's `admitted.sourceCommit`, and `current_tip` to the branch's current commit from `git ls-remote`. Use that tip as the lease:

   ```sh
   (
   set -eu
   : "${current_tip:?}" "${previous_commit:?}"
   tip=$(git rev-parse --verify "$current_tip^{commit}")
   prev=$(git rev-parse --verify "$previous_commit^{commit}")
   test -n "$tip" && test -n "$prev"
   git merge-base --is-ancestor "$prev" "$tip"
   git push --force-with-lease="refs/heads/release/hosted:${tip}" origin "${prev}:refs/heads/release/hosted"
   )
   ```

   Expected: the hosted client shows the previous guidance before the Bus downgrade, and the branch again matches the lock. If the branch is rewound without reverting the marketplace, the next update is refused as `NonFastForward`, and the records need a reviewed correction. *Read in Habitat's source:* the `NonFastForward` and drift refusals. *Rehearsed 2026-11-30 against a disposable bare remote:* the leased rewind succeeded, and a stale lease or a commit that isn't an ancestor of the tip was refused. A live rollback is *Unverified*.

## Recover a diverged primary checkout

Stop if the primary is dirty, attached, divergent or its deployed identity is uncertain. Preserve unfamiliar work without overwriting it and contact its actual owner when ownership or intent is unclear. A merge-base or reflog can help investigate, but neither proves the reviewed release decision. Do not select current `main` or an arbitrary older commit as a recovery target. Only after identifying the exact reviewed source and runtime and ensuring public-query containment, use the complete rollback in [Deploy a new version](#deploy-a-new-version). *Unverified* for the revised procedure.

## If it fails

| Symptom | Action |
| --- | --- |
| Dirty, attached or divergent primary, or unexpected source identity | Stop and [recover the checkout](#recover-a-diverged-primary-checkout); preserve the work. |
| Foreign or modified launcher refused | Stop before replacing it. Establish ownership and resolve it explicitly; do not bypass the installer check. |
| Release verification fails, `agree` is false/unknown, or a viewer start is pending | Do not advance guidance or delete markers. Follow [release rollback and partial failure](#release-rollback-and-partial-failure); status exit 0 is not agreement. |
| Launcher or plist rename or launchd bootstrap fails | The two file replacements are atomic individually, not together. Inspect both files and the job, then rerun the qualified narrow installer for the intended source and runtime or complete the approved rollback; do not assume either pair is active. *Unverified* on launchd. |
| Anything else | Diagnose with [operate](operate.md) and [recover](recover.md). |
