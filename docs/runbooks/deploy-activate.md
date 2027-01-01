# Activate a release or source version

Bind the launcher, serve, viewer and plugins to a reviewed packaged release or source commit. This page also covers rollback and the separate native and hosted skill release paths. The [deploy directory](deploy.md) has the prerequisites. Verification is in [deploy checks](deploy-checks.md), and the coordinated rebind is in [hosted peer](deploy-hosted-peer.md).

## Before you start

Start with [deploy's prerequisites](deploy.md#before-you-start). For a participant station, follow [station qualification](deploy.md#qualify-a-packaged-station). The ordinary binding check and restart below apply to writers. For an ordinary upgrade or source rollback, run the [binding preflight](deploy.md#check-a-paired-admission-target). If a paired R1 handoff is incomplete, [stop and reconcile both installations](deploy-transitions.md#diagnose-an-unfinished-paired-r1-handoff).

## Deploy a packaged release

**If this change affects an installed ChatGPT Business connection,** complete the [hosted tools baseline](deploy-hosted-peer.md#accept-hosted-tools-in-work), or the [guidance-only baseline](deploy-hosted-peer.md#accept-a-guidance-only-hosted-release) when eligible, before activation in step 3 or any earlier affected binding or catalogue change.

Use this procedure for an established installation with a valid delivery identity. The package carries the application, installer and a pin for the host Bun. Use the version selected by the repository on each machine. With that version active, set `approved_bun=$(bun --no-env-file --config=/dev/null -p process.execPath)`. This resolves a version manager’s shim once. Reuse the executable across application updates and keep it installed while a job uses it. A runtime upgrade can require a new macOS Documents decision. Keep the previous binding and everything still referenced by a live process or a recovery target. Never edit a sealed release.

*Observed live 2026-12-22.* Package verification, binding admission, rolling server restarts, viewer activation and the private version rebind passed. Source and release transitions and rollback were rehearsed on disposable launchd jobs.

1. **Pin and bootstrap-check the artifact.** Build from the reviewed commit in a development worktree if needed, using the approved Bun first on `PATH`:

   ```sh
   "$approved_bun" --no-env-file scripts/release.ts build \
     --bun "$approved_bun" --out "$releases" --commit "$candidate"
   ```

   The builder reads the version from the selected commit’s [protocol package](../../packages/protocol/src/version.ts). When building a predecessor that lacks that file, it reads the same declaration from the earlier location in that export. The builder also checks that the selected export contains exactly one supported CLI entry matching its package bin. The current app uses `apps/agent-bus/src/bin.ts`. Earlier exports use `src/bin.ts`. Both produce `app/cli.js`. Current releases also build `app/station.js` from the same export. Distribute one sealed directory and manifest digest for both roles on the same platform. Earlier writer-only packages cannot run a station.

   Record the printed id and manifest digest in the release decision. Copy the complete read-only directory, preserving modes. Set `R` to its absolute destination root and `D` to that externally recorded digest, not a freshly trusted value read from the candidate. Before executing any bundled code, use system tools:

   ```sh
   ls -ld "$R" "$R/runtime" "$R/app" "$R/manifest.json" \
     "$approved_bun" "$R/app/release.js" "$R/app/bunfig.toml" \
     "$R/app/install-launch-agents.sh"
   shasum -a 256 "$R/manifest.json"
   /usr/bin/plutil -extract bun.sha256 raw -o - "$R/manifest.json"
   grep -A1 -E '"path": "(app/release.js|app/bunfig.toml|app/install-launch-agents.sh)"' "$R/manifest.json"
   shasum -a 256 "$approved_bun" "$R/app/release.js" \
     "$R/app/bunfig.toml" "$R/app/install-launch-agents.sh"
   ```

   Expected: manifest digest equals `D`, and each listed file hash equals its entry in that anchored manifest; root, runtime, app and bootstrap files are real directories/regular files, not links. Stop on any mismatch before running them. Then verify the complete cohort:

   ```sh
   "$approved_bun" --no-env-file --config="$R/app/bunfig.toml" \
     "$R/app/release.js" verify "$R" --expect "$D"
   ```

   Expected: exit 0 and `ok: true`; exact file set, hashes, modes, runtime and embedded release identities match.

2. **Preserve and inspect the previous cohort.** Record the launcher binding, the previous release's `commit` from its `manifest.json` (or, when leaving a source binding, the deployed source commit), owned `serve` plist/process, stable marketplace and client versions, the actual vendor source ref and admitted commit for each managed marketplace, the immutable native selection when applicable, any installed viewer and its previous plist, plus state/configuration identity. Use the status command in step 5 and the existing health/query/delivery checks before changing anything. Keep the source primary detached and unchanged for a release activation. Stop on foreign ownership or an unknown binding. *Checked read-only 2026-11-11* for the paired activation's release agreement; a new candidate still needs its own baseline.

3. **Bind the launcher and restart only `serve`:**

   ```sh
   /bin/sh "$R/app/install-launch-agents.sh" --release "$R" --expect "$D" --bun "$approved_bun"
   ```

   Expected: launcher selects the verified host Bun and R’s sealed config and `app/cli.js`; the existing owned serve plist, Fluree, tunnel, configuration, credentials and identity remain unchanged. Release mode cannot combine with `--remote` or `--runtime-only`. Run the restart, query-tools and end-to-end checks in [deploy checks](deploy-checks.md) before advancing guidance. For an existing [private host](deploy-hosted-peer.md#when-a-hosted-peer-is-connected), verify and update its selected Bus version as part of this host’s update. If first upgrading hostname routing, use [the paired transition](deploy-transitions.md#switch-to-stable-native-delivery), not independent restarts.

4. **Move an existing viewer, and update plugins when applicable:**

   ```sh
   "$approved_bun" --no-env-file --config="$R/app/bunfig.toml" \
     "$R/app/release.js" viewer "$R" --expect "$D"
   ```

   An owned viewer keeps its port, environment and logs. An absent viewer stays absent. If the job restarted, use the [viewer’s 30-second startup window and PID and listener checks](viewer.md#run-as-a-user-launchagent). Confirm the job runs `$R/app/dist/viewer/main.js` on the retained port. A running process alone cannot establish readiness.

   Request `http://127.0.0.1:<retained-port>/` with `curl --connect-timeout 2 --max-time 5`. If the first connection is refused during startup, recheck ownership and repeat only the request within the same window. Do not rerun activation or change ports. Require the owned PID as sole listener, HTTP 200 and a body matching `$R/app/dist/viewer/public/index.html`. On timeout, uncertain ownership or mismatch, stop and inspect [partial failure](#release-rollback-and-partial-failure). *Checked read-only 2026-12-29.* The first connection was refused and the repeat on the same binding matched the packaged page.

   - **When `rawr-hq` owns plugin distribution (`agent-bus@rawr-hq`):** skip `release.js plugin`. The hooks already call `~/.local/bin/agent-bus`. A standalone marketplace alongside the managed plugin prevents default status agreement. If one remains, identify its registrations and link targets with the plugin owner before removing anything. A registered directory alone does not show which plugin ran. Compare the admitted skill and installed manifests with the approved native selection, not just the two runtime commits. Follow [Publish the native skill](#publish-the-native-skill) if the source, content or manifests need to change. A native change does not advance `release/hosted`.
   - **When the standalone release marketplace owns plugin distribution (`agent-bus@agent-bus`):** repoint `~/.local/share/agent-bus/marketplace/plugin` and refresh clients:

     ```sh
     "$approved_bun" --no-env-file --config="$R/app/bunfig.toml" \
       "$R/app/release.js" plugin "$R" --expect "$D" \
       --marketplace "$HOME/.local/share/agent-bus/marketplace"
     ```

     Expected: the real marketplace directory's `plugin` link names R. Use [first marketplace migration](install.md#select-the-plugin-marketplace) once when leaving source; otherwise use [the steady-state refresh](#when-the-plugin-changed). Never replace a foreign job or marketplace.

5. **Verify agreement and real behavior on every affected installation.** Use absolute native client executable paths for the intended client homes:

   ```sh
   "$approved_bun" --no-env-file --config="$R/app/bunfig.toml" \
     "$R/app/release.js" status --claude "$CLAUDE_BIN" --codex "$CODEX_BIN"
   agent-bus --version
   ```

   For a **status-only fix**, copy just `app/release.js` and `app/bunfig.toml` from a package verified in step 1 into a private directory outside `releases/`. Set `inspector` to that directory. Check both are regular files without symlinks. Compare their hashes and the host Bun hash against the same approved manifest before running the second command.

   ```sh
   shasum -a 256 "$approved_bun" "$inspector/release.js" "$inspector/bunfig.toml"
   "$approved_bun" --no-env-file --config="$inspector/bunfig.toml" \
     "$inspector/release.js" status --claude "$CLAUDE_BIN" --codex "$CODEX_BIN"
   ```

   Expect the report to identify the installed launcher's release. Keep the original client homes, labels and marketplace scope. Use this copy only for `status` and remove it once the installed tool supersedes it. *Checked read-only 2026-12-27* for launcher and running server identity with both client listings excluded.

   Require JSON `agree: true` even if `status` exits 0. The launcher, `serve` and any configured viewer must name R with no pending viewer start. The CLI must report R’s embedded identity. Check that all participating clients follow the same registration pattern in `claudePlugin` and `codexPlugin`.

   - **Managed** requires one enabled `agent-bus@rawr-hq` registration per client at the same explicit version. The placeholder `local` fails this check. Default status must show `marketplace: "absent"`. Running separately with `--marketplace none` reports `"excluded"` and cannot establish absence.
   - **Standalone** requires `marketplace: "release"` naming R and one enabled `agent-bus@agent-bus` registration per client at R’s id.

   *Checked read-only 2026-12-29.* On both installations, packaged status with explicit client paths and the default marketplace check confirmed the managed pattern for Claude and Codex. A separate run with `--marketplace none` also returned `agree: true` on both installations. *Checked read-only 2026-11-11* for paired standalone agreement.

   A missing inspection leaves the result unknown. Use `none` only for intentionally unused clients. If both clients are excluded, a managed installation also requires `--marketplace none` for agreement. Keep the marketplace check on a standalone installation. Client agreement covers local registrations only. Every report says `codexRemoteCatalogue: "not-checked"`. Verify remote availability and signed-in calls separately when needed. When the native selection, skill or hooks change, [compare the installed bytes with the approved immutable tag](#when-the-plugin-changed). Check Antigravity separately when applicable.

   Repeat the health, query and delivery checks. Verify an owned native wake and read in a real turn, then check fresh skill discovery. For an existing viewer, repeat the [real-data check](viewer.md#verify-the-viewer) pinned to its retained URL. Record each result and any missing proof.

   For an enrolled station, [verify continuity and wake delivery](deploy-checks.md#check-the-station-wake-path). An unchanged station can run a different compatible build.

6. **Retire superseded builds on each installation.** After verifying the return, list the packages and their sizes. Repeat for any staging and qualification directories used for this release.

   ```sh
   du -sh "$releases"/*
   df -h "$releases"
   ```

   Record why each retained build is needed. Check the launcher, running processes, open files, jobs, client registrations, marketplace links and any unfinished activation. Keep the exact [recovery target](#release-rollback-and-partial-failure) and its controls while they are required. A historical receipt alone does not require keeping a binary.

   Before removing an unused package, compare its files with its manifest and confirm the source is retained. A squash can change the commit ID while preserving the tree. For a candidate directory in `old`, check for that tree on main and look for open files.

   ```sh
   tree=$(plutil -extract tree raw -o - "$old/manifest.json")
   git log main --format='%T' | grep -Fx "$tree"
   lsof -nP +D "$old"
   ```

   An empty open-file list covers only that instant. Recheck the references above and remove only the confirmed obsolete directory, including any redundant staging copy. Keep the digest and disposition with the release record. Preserve state, source, unique evidence and any unresolved directory. Repeat the affected checks in step 5 and measure free space again. Snapshot retention can delay physical recovery.

   Expected: every remaining build has a named use, the running bindings are unchanged and the same checks pass. *Observed live 2026-12-27* on both installations for the writers, paired wake sockets, served Viewer assets and private origin challenge.

### Release rollback and partial failure

If the launcher selects a station or a role change was interrupted, follow [station recovery](deploy.md#qualify-a-packaged-station) before any writer or source rollback.

If an update stops between roles, inspect the actual launcher, listener, enrollment and installed build on each end. Keep unavailable functions out of the return notice. Finish forward where compatible. If a prior release is required, first check that it can interpret current writes and every unresolved native action. Do not re-enable a second writer over an active or uncertain station. Preserve mailbox positions and [check the complete link](deploy-checks.md#check-the-station-wake-path) after recovery.

The guarded routine rollback is only to a previously verified target that
understands the same serving binding and current ledger. A conditional R1
rollback needs the original admission evidence and
[separately qualified recovery](recover.md#the-serving-binding-is-refused).
Do not use a file writer, overwrite a binding or roll back the ledger.

Verify the previous release against its retained external digest before using it. Waiting hooks and loaded guidance from the newer release must work with or be refused safely by the older server, which must decode newer stored entries and retain public-query guarding.

- For `agent-bus@agent-bus`, select the previous standalone marketplace link and refresh clients.
- For `agent-bus@rawr-hq`, keep the standalone marketplace absent and follow [native guidance rollback](#roll-back-native-guidance).
- If a [connected hosted peer](deploy-hosted-peer.md#when-a-hosted-peer-is-connected) is affected, follow the [separate hosted rollback](#advance-the-hosted-skill-branch), including the guidance-first rule. Hold only its attributed host stopped if the downgrade would break its contract.

Then restore or rebind the existing viewer, and bind the launcher to the previous release. Use the ordinary installer only for same-format rollback; otherwise follow the applicable [transition](deploy-transitions.md) and [held binding](deploy.md#bind-a-release-while-serve-is-held). Repeat step 5 and all affected checks. Retain release files while a running process uses them. The source to release A to B to A to source mechanism is rehearsed for standalone plugins; live rollback remains *Unverified*.

Run [the target's binding check](deploy.md#check-a-paired-admission-target) before the preceding guidance-first sequence, not only before rebinding the launcher. A failed or unavailable check leaves the entire cohort unchanged.

To return to a source that proves the same binding, move clients first. For `agent-bus@agent-bus`, use [install's remove-and-add procedure](install.md#select-the-plugin-marketplace) with the recorded primary marketplace, not a release link to an unversioned plugin. For `agent-bus@rawr-hq`, use [native guidance rollback](#roll-back-native-guidance); do not add the primary checkout as a second marketplace. Restore the viewer with the trusted release tool's `viewer-restore --from "$record"`, using its recorded source plist. Restore the approved clean, detached source and frozen dependencies with its exact Bun as in [the source lane](#deploy-a-new-version), then use the retained upgraded installer:

```sh
AGENT_BUS_REPO="$primary" /bin/sh "$R/app/install-launch-agents.sh" \
  --runtime-only --bun "$previous_bun"
```

Expected: source launcher, server and viewer match the recorded previous cohort; clients load its recorded standalone plugin or a compatible native selection; state and delivery identity remain intact. Verify those identities and behavior through the source lane: release status's `agree` is release-specific and is not a source-success criterion. An older installer may refuse the release launcher, so do not substitute it. The manual sequence's shared verification mark above applies; this is not live rollback evidence.

If a same-format step fails, inspect `status` per surface and re-run only the failed owned step for the named target, or restore every changed surface in downgrade order. For a cursor-format transition failure, keep the writer held and use [the recovery specific to its cursor phase](recover.md#cursor-format-transition-refused). An unfinished viewer start leaves a marker and the viewer stopped: re-run `viewer` or `viewer-restore`, never remove the marker to claim success. If no coherent state can be restored, disable and boot out only the positively identified owned serve/viewer jobs (`launchctl disable gui/$(id -u)/<label>`, then `launchctl bootout gui/$(id -u)/<label>`). They stay stopped across login; enable and bootstrap only after reviewed repair. A held failure is not successful rollback. *Unverified for live recovery; split-binding recovery and guarded stop were exercised in the disposable rehearsal.*

## Deploy a new version

**If this change affects an installed ChatGPT Business connection,** complete the [hosted tools baseline](deploy-hosted-peer.md#accept-hosted-tools-in-work), or the [guidance-only baseline](deploy-hosted-peer.md#accept-a-guidance-only-hosted-release) when eligible, before activation in step 4 or any earlier affected binding or catalogue change.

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

6. **Apply the reviewed service change.** Do not use this restarting lane to cross the cursor format boundary. On the first upgrade from hostname routing, use [the cohort procedure](deploy-transitions.md#switch-to-stable-native-delivery) instead of restarting the machines separately. Otherwise, if only source changed and the existing launcher and service configuration remain correct, restart just `serve` with `launchctl kickstart -k gui/$(id -u)/ai.rawr.agent-bus`. A change to the source entry path also changes the runtime binding. Use the retained, qualified installer that recognizes both the previous launcher and the target checkout’s package bin.

   ```sh
   AGENT_BUS_REPO="$primary" "$retained_installer" --runtime-only --bun "$approved_bun"
   ```

   Here `primary`, `retained_installer` and `approved_bun` are absolute paths recorded in the decision. This mode updates the launcher and restarts `serve`, not Fluree, the tunnel or credentials. It keeps an existing owned `serve` plist unchanged and waits on that job's own port; it refuses another shape under the label, or an `AGENT_BUS_PORT` or `AGENT_BUS_DIR` that disagrees with the job's. Inspect other installer changes individually: run a full installer only when separately justified and approved, because it reprovisions service configuration and restarts Fluree or the tunnel. *Rehearsed 2026-11-02* on the disposable installation: old symlink adoption, exact managed arguments and unchanged Fluree, configuration and credentials.

7. **Verify the activated pair on each machine.** Confirm exact source commit and tree, installed dependency and Bun identities, launcher contents, LaunchAgent arguments, and the running process entrypoint and start time. Run the restart, query tools and end-to-end checks, then verify a real Claude wake through an owned participant. Do not restart another owner's session to force its hook to rearm. Refresh the plugin when its selected source, skill or hooks changed ([When the plugin changed](#when-the-plugin-changed)). Record every result and its basis; a stand-in hook or a health response alone is insufficient. *Observed live 2026-11-02:* identities, query checks and controlled delivery passed on both; real wakes passed with independent observation on one and a correlated participant receipt on the other.

8. **On failure, restore the complete approved previous state.** This source rollback is same-format only: if the target is legacy and the current format is exact, keep `serve` stopped for forward repair or a separately verified packaged transition. Use only a previous source that refuses or validates queries and preserves public response projection; hold and repair forward if that is not possible. When `rawr-hq` owns plugin distribution (`agent-bus@rawr-hq`), move guidance first before downgrading `serve`, following [native guidance rollback](#roll-back-native-guidance). If this affects a hosted peer, also follow [the separate hosted rollback](#advance-the-hosted-skill-branch). Confirm the primary is clean and detached, switch it explicitly to the recorded previous commit, verify its commit and tree, stage any [private archive pinned by that target](qualify-private-peer.md#before-you-start), and use its exact old Bun to install its frozen dependencies. Run the retained upgraded installer with `AGENT_BUS_REPO="$primary" --runtime-only --bun "$previous_bun"`. Repeat the identity, query tools, delivery and real-wake checks. Do not use `git reset --hard`, rely on a mutable `PATH`, or run the old whole installer against the new managed launcher. On standalone source installations (`agent-bus@agent-bus`), refresh a changed plugin after restoring the checkout. *Rehearsed 2026-11-02*, with the containment check in place of the query tools check: complete source/dependency/runtime rollback under launchd at the same disposable canonical path, with a waiting candidate hook waking against the old server. A live-primary rollback remains *Unverified*.

## Inactivity and mutes: every `serve` first

Do-not-disturb is honoured per machine, because each `serve` wakes only its own joins ([delivery](../architecture/delivery.md#when-unread-mail-doesnt-wake-inactivity-and-mutes)). A `serve` from before `bus_activity` ignores command nodes and wakes its joins as it always did, which errs toward contact and loses nothing. So the release that brings `bus_activity` has no write-order prerequisite, but its guidance does:
1. Deploy and check every `serve` that fronts the shared ledger, following the lanes above and [deploy checks](deploy-checks.md).
2. Only then refresh the plugin (next section) and the Codex skill, whose guidance tells agents to go inactive instead of leaving. Until every `serve` runs the release, don't promise do-not-disturb to anyone.

Rolling back to an earlier release from the orientation release onwards is allowed: addresses read as active and unmuted there, and the command nodes stay in the ledger. Rolling forward again restores activity and mutes from them, unless a leave, takeover or another session's join has reset the address since. Rollback targets from before the orientation release are unverified. Never add a message `kind` to carry activity: an earlier `serve` fails to decode the whole read window that holds it.

## When the plugin changed

A change under `plugin/` or `.claude-plugin/` across the full deployed-to-candidate delta (`git diff --name-only "$previous" "$candidate" -- plugin/ .claude-plugin/`, with `previous` set to the deployed release or source record's commit rather than `HEAD~1`) isn't delivered by a source fast-forward or launcher swap. Verify the new `serve` first, so it already has the commands and tools the new hook or skill expects.

For `agent-bus@rawr-hq`, follow [Publish the native skill](#publish-the-native-skill). That procedure also covers a vendor ref or selection change when the running server has not changed.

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

## Publish the native skill

`refs/heads/release/native-skill` supplies only the skill in the existing `agent-bus@rawr-hq` native plugin. The hosted workspace source is `refs/heads/release/hosted`. The two refs and vendor declarations have separate owners. Both refs may name the same approved commit. A native guidance update does not rebind `serve`, change a hosted app or publish hosted guidance. If the change affects any of those surfaces, use their release checks separately.

1. **Record the native target and the retained selection.** The producer records the approved source commit and skill tree, the exact serving release on each affected machine, and the minimum tools and hook behavior the new guidance needs. Compare the candidate with the *admitted* skill in the RAWR lock, not just the previous running server. Verify all affected native servers can honor the candidate. Record the installed owners and the immutable selection for recovery. Read back the named hosted ref and the existing hosted source, lock, package, app mapping and binding without changing them. Stop if a hosted publisher follows the native ref. For a RAWR manifest or hook change alone, leave the skill ref and vendor records untouched and go to step 4. *Unverified as a full operator sequence; source isolation and the recorded tool contracts were checked read-only.*

2. **Set up the native ref once, at the prior admitted commit.** In the producer checkout, confirm that `origin` is the Agent Bus source repository. Set `baseline` to the admitted skill's exact producer commit. Confirm the destination ref does not exist: `git ls-remote --exit-code origin refs/heads/release/native-skill` must return 2, not a network failure. Create only that ref with an empty lease so a different writer cannot win the same name unnoticed:

   ```sh
   (
   set -eu
   : "${baseline:?set the recorded admitted commit}"
   ref=refs/heads/release/native-skill
   git push --force-with-lease="$ref:" origin "$baseline:$ref"
   test "$(git ls-remote --refs --exit-code origin "$ref")" = "$(printf '%s\t%s' "$baseline" "$ref")"
   )
   ```

   Expected: the remote ref names exactly `baseline`. The RAWR owner then rebinds the source declaration, admitted lock and provenance to that observed ref, preserving the admitted commit, tree, payload and supported baseline. Update their digest bindings and the canonical digest in the release input. Run `habitat agent plugins vendors update --source agent-bus` with the recorded workspace flags. Require `ReadOnlyConverged` and unchanged package bytes. Habitat's update command does not do this one-time ref change. Do not publish or select a release for the rebind alone. *Rehearsed 2026-12-06* with exact leased creation on a disposable remote and declaration/lock agreement in a vendor fixture.

   *Checked read-only 2027-01-01.* [RAWR #230](https://github.com/rawr-ai/rawr-hq/pull/230) records a metadata-only rebind that preserved the admitted commit, skill tree and payload. Habitat returned `ReadOnlyConverged` at that baseline. The exact command used to create the live ref remains *Unverified*.

3. **Advance and vendor the approved skill.** This is a producer publication, not an activation. Read the remote native tip and require it to equal `previous` from the producer's release record. Set `candidate` to the exact approved producer commit, not a branch name. Only if ancestry and the checks in step 1 pass:

   ```sh
   (
   set -eu
   : "${previous:?set the recorded native tip}" "${candidate:?set the approved source commit}"
   ref=refs/heads/release/native-skill
   git merge-base --is-ancestor "$previous" "$candidate"
   git push --force-with-lease="$ref:$previous" origin "$candidate:$ref"
   test "$(git ls-remote --refs --exit-code origin "$ref")" = "$(printf '%s\t%s' "$candidate" "$ref")"
   )
   ```

   Confirm that the remote native ref equals `candidate`. Use `habitat agent plugins vendors update --source agent-bus` on the RAWR branch, from the reviewed committed rebind when introducing the ref. Pass the checkout's actual ref, commit, tree and release input, and the other flags in RAWR's instructions. Inspect the projected bytes and source, provenance, lock and release input together. Reject an admitted commit or skill tree that differs from the approved candidate, even if the vendor command succeeded. For a skill update, advance the vendor curation revision. Preserve guarded hooks and all manifest fields except the versions unless separately reviewed. Check that the hosted ref and the hosted package, mapping and binding from step 1 did not change. *Rehearsed 2026-12-06* with an exact leased advance on a disposable remote and a fast-forward update in a vendor fixture.

   *Checked read-only 2027-01-01.* [RAWR #318](https://github.com/rawr-ai/rawr-hq/pull/318) admitted the advanced native commit. Its lock, provenance and vendored skill tree matched the producer. The hosted ref stayed at the prior commit. The ref checks alone cannot verify the hosted package or app binding.

4. **Version, select and verify one combined native release.** In the source PR, the RAWR owner follows [RAWR’s version rule](https://github.com/rawr-ai/rawr-hq/blob/main/plugins/agents/hq/skills/agent-plugin-management/references/workflow.md#version-changed-plugins). Compare all pending changes under `plugins/agents/agent-bus/` with the `contentCommit` selected by `current-main`. Discount only the two top-level manifest versions.

   - A changed plugin, including a skill-only change, needs the same fresh patch version in the Claude and Codex manifests. Keep that pair for further edits to the same unpublished release.
   - A new admission with unchanged plugin content needs no version bump. If pending edits cancel out, restore the selected pair.

   Recheck the pair and content on landed RAWR `main` before tagging. After publication, verify that `current-main` selects the approved immutable tag, commit and tree. *Checked read-only 2027-01-01.* [RAWR #319](https://github.com/rawr-ai/rawr-hq/pull/319) selected the published tag, commit and tree. The two native manifests carried the same patch version and retained their hooks.

   The rollout owner previews the full approved group with `habitat agent plugins sync --channel current-main --dry-run --json` and the recorded workspace, repository identity and target arguments. Stop for unexpected changes or ownership conflicts. For a move from standalone, use [install's remove-and-add procedure](install.md#select-the-plugin-marketplace) so there is one enabled owner. Do not transfer hook trust silently, change independent MCP connections or add a parallel marketplace.

   If changes are approved, set `pin` to the preview’s `result.selection.selectionPin`. Replace `--dry-run` with `--selection-pin "$pin"` and keep all other arguments. Repeat the preview and require zero planned operations. Record the exit status and any unresolved capabilities separately. For each target, compare the installed path, version and file digests with the selected projection. Read the changed guidance in place and verify that hooks, grants and unrelated plugins match the approved plan. `release.js status` checks only Claude and Codex registration topology.

   *Observed live 2027-01-01.* After the grouped install, status exited 0 with all seven profiles converged. Independent checks matched all seven Agent Bus skill files on each profile and the manifests, including hooks, on three Codex and two Claude Code profiles. Both Antigravity profiles had no native hooks. The repeat preview planned zero changes but returned `Incomplete` and exited 1 with 57 `RuntimeCapabilityUnobserved` reports.

   Record fresh-session evidence separately. When authorized, verify that each client loaded the skill and references into its prompt, reached the local MCP route and completed a real wake and read or interactive exchange. Check hook execution separately on clients with hooks. *Unverified* for prompt loading, hook execution and the end-to-end switchover.

### Roll back native guidance

Check the [target binding](deploy.md#check-a-paired-admission-target) before changing guidance for a server rollback. Keep a compatible selection in place when possible. If an apply stopped, first confirm that it ended, then inspect each target's registration, selected release and installed files. Hold mixed or uncertain states for the distribution owner's review. Never restore an entire client home.

For a marketplace that accepts only forward updates, recover guidance through [the native publication procedure](#publish-the-native-skill).

1. Have the producer prepare a reviewed descendant of the current native tip with the last compatible skill. Require `git merge-base --is-ancestor "$previous" "$candidate"` to succeed. Compare `git rev-parse "$candidate:plugin/skills/agent-bus"` with the retained compatible skill tree. Leave the hosted ref and hooks untouched.
2. After the approved advance, regenerate the vendor lock and provenance from the current admission. Restoring different content requires a fresh manifest pair under step 4, a new curation revision and a new immutable marketplace release that admits the currently installed predecessor. Replaying a previous lock or moving a release ref back cannot establish this transition.
3. Preview, apply and verify the grouped selection as in step 4 above before any dependent server downgrade. If the prior content, forward path or client evidence is unavailable, keep the current binding and stop.

*Checked read-only 2026-12-16* for source ancestry and skill trees. *Unverified* for a live recovery.

## Advance the hosted skill branch

A hosted workspace marketplace can vendor `plugin/skills/agent-bus` with Habitat's `vendors update` instead of copying it by hand. It tracks `refs/heads/release/hosted`, which names the newest release whose guidance the hosted peer supports. Its vendor lock admits one exact commit of this branch. Neither `main` nor `release/native-skill` is a hosted payload source, and advancing this hosted branch does not update the RAWR native lock.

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

2. **Advance it after each hosted transition.** After the named hosted release owner records a passing [hosted transition](deploy-hosted-peer.md#when-a-hosted-peer-is-connected) and [full](deploy-hosted-peer.md#accept-hosted-tools-in-work) or eligible [guidance-only](deploy-hosted-peer.md#accept-a-guidance-only-hosted-release) acceptance, and every native `serve` fronting the ledger is verified to support that cut ([every `serve` first](#inactivity-and-mutes-every-serve-first)), set `release_commit` to the owner's recorded served cut and fast-forward the branch to it, never past it. Hold the branch while a required check is pending, failed or unverified:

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

3. **Author the marketplace change.** On a new branch of the marketplace repository, run `habitat agent plugins vendors update --source agent-bus`. Pass the marketplace's recorded content workspace, repository identity and content authority, its remote URL, the new branch's ref, its `HEAD` commit and tree, and its release-input path. Every flag is required, and a stale commit or tree is refused as `LocalDrift`. Expected: any advance authors a reviewable change, even when the skill bytes are unchanged, because the lock names the commit. The update rewrites the vendored skill directory on every advance and lists it among its changed paths, so judge the change from `git diff`. When the skill bytes are unchanged, only `.habitat/release-input.json` and the source, provenance and lock records under `vendor/` differ. When skill files differ, also bump the plugin's `.codex-plugin/plugin.json` version, which the update never edits. Review and merge each change: skipping one leaves the lock behind the branch. Then sync and reread the plugin as described in [the hosted plugin update](deploy-hosted-guidance.md#update-the-existing-hosted-plugins-skill). Verify that the acceptance for each intended consumer covers the final effective state before closing the rollout. Don't edit the vendored skill by hand; the next update refuses local edits as drift. *Read in Habitat's source:* the commit-level classification, the rewritten paths and the required flags. *Rehearsed 2026-11-30 against a disposable mirror:* the first update converged with no writes, a local skill edit was refused as drift, and a fast-forward authored exactly the new skill. A live advance is *Unverified*.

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
| A client plugin reports `unknown` or local inventories disagree | Keep the other client's result. [Check the affected inventory](#check-client-inventory) and repeat packaged status with the same scope. Use `none` only for deliberate exclusion. |
| Release verification fails, `agree` is false/unknown, or a viewer start is pending | Do not advance guidance or delete markers. Follow [release rollback and partial failure](#release-rollback-and-partial-failure); status exit 0 is not agreement. |
| Native vendor ref, lock or package does not match the approved release | Stop before selection or sync. Recheck the ref observation and the four bound records. A native refusal is not a reason to use the hosted branch. |
| `Cannot inspect … with launchctl print` or `launchd did not unload … before the timeout` | The installer stopped before bootstrap. The launcher or plist may already have changed. [Check the exact job](install.md#check-for-an-existing-job), confirm ownership and inspect both files. Only the service-not-found result (exit 113) lets the ordinary installer proceed. Once inspection works and the old job is gone, rerun the installer for the intended target and [verify the running release](deploy-checks.md). *Checked read-only 2026-12-29* for the missing-label result on both hosts. |
| Launcher or plist rename or launchd bootstrap fails | The two file replacements are atomic individually, not together. Inspect both files and the job, then rerun the qualified narrow installer for the intended source and runtime or complete the approved rollback; do not assume either pair is active. *Unverified* on launchd. |
| Anything else | Diagnose with [operate](operate.md) and [recover](recover.md). |

### Check client inventory

Use [packaged status](#deploy-a-packaged-release) for release agreement. Check the executable and home first. A missing client or unreadable listing can yield `unknown`. Its optional `reason` distinguishes `timeout`, `signal`, `output-limit`, `failed` (launch or exit) and `incomplete` ([local Codex evidence](../architecture/interfaces.md#release-tools)).

For Codex, compare every configured marketplace with `plugin marketplace list --json`. Run `plugin list --marketplace NAME --json` for each local name (never the [reserved remote filter](../platforms/codex.md#what-a-codex-plugin-can-carry)). Compare the combined results with all `agent-bus@…` entries in `config.toml`, including disabled ones. Check roots, source directories and cache. For Claude, check `plugin list --json`. Keep listings and paths private.

**Optional read-only comparison.** Set `HABITAT_BIN` to the absolute path of a verified Habitat CLI with `agent plugins list`. The project pin may lack it. Use the same home as status and confirm the first `codex` or `claude` on the command's `PATH` is the exact native executable used above. Run each affected client's command independently so exit 1 from one cannot prevent the other check.

```sh
PATH="$(dirname "$CODEX_BIN"):$PATH" "$HABITAT_BIN" agent plugins list \
  --target "codex=${CODEX_HOME:-$HOME/.codex}" --json
```

If `CLAUDE_CONFIG_DIR` was unset for `status`, leave it unset; otherwise keep it exported with its original value, even if it names the default directory.

```sh
PATH="$(dirname "$CLAUDE_BIN"):$PATH" "$HABITAT_BIN" agent plugins list \
  --target "claude=${CLAUDE_CONFIG_DIR:-$HOME/.claude}" --json
```

Read `result.coverage` and `result.issues` even on exit 1. Keep `partial` rows; `unavailable` gives no usable observation. Neither proves absence. Exit 2 means incorrect usage.

- Partial coverage can coexist with Bus agreement if every issue is `ConfigurationOnly` and names an unrelated plugin in a successfully read marketplace. Compare native `enabled` separately from `codex.preference`.
- One matching row cannot rule out a missing second Bus registration. If a marketplace is unreadable or the gap could affect Bus, resolve it and rerun status.

Even with `complete` (exit 0), treat a null scope as unknown. Verify [installed files](#when-the-plugin-changed) and fresh skill loading separately.

*Checked read-only 2026-12-29.* On both installations, Codex and Claude reported the same enabled Bus registration despite unrelated Codex preferences without installed rows.
