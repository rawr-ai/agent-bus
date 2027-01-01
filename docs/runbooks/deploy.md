# Deploy

Choose how to put an application update into service. For a restart without a release, see [operate](operate.md). For a new installation, see [install](install.md).

## Before you start

Identify the deployment owner, the running launcher and services on each affected host, and the proposed change. One operator changes the bindings. Compare the candidate with the **installed** release. The retained primary stays detached at its approved commit. Only source installations run from it. Syncing Git or Graphite activates nothing.

Record the reviewed commit and tree, runtime, affected components, previous bindings, checks and a compatible recovery target. Keep package paths and manifest digests outside the packages. Preserve configuration, credentials, mailbox positions and [installation identity](recover.md#the-installation-identity-is-missing-or-invalid). For responsibilities across teams see [release operations](stewards.md#commission-release-operations).

### Deploy a packaged release

**Release only the roles that changed.** For a compatible writer change, keep the station, its clients, SSH forward and viewer running. Check that the old and new builds agree on enrollment, tools, dispatch and recovery. For a change of role or an incompatible protocol, [sequence the transition](#when-versions-cannot-overlap) explicitly. Neither path routinely requires a Fluree restart.

When introducing [whole history windows](../architecture/interfaces.md#bus_run_query), update the writer first, then the station and its viewer. The station captures the writer's tools at startup and the viewer caches discovery. An older station can display a new writer's ceiling while its own decoder still enforces the previous limit. Check the station build and exercise the larger request through that station before moving the viewer. Keep the existing viewer in place until then. If recovery must reduce the ceiling, first stop the viewer that cached the larger one. Start it against the recovered station after checking discovery. *Rehearsed 2027-01-01 with a disposable writer, station and viewer using both ceilings. Installed checks follow below.*

1. Run `bun run check` with the [project’s Node and Bun versions](../../AGENTS.md#verification) and verify the changed behavior. The [managed Codex workflow](../../.github/workflows/codex.yml) checks selected paths. It does not publish or install the application.
2. Follow [packaged activation](deploy-activate.md#deploy-a-packaged-release) to build once per platform and verify the selected [writer](#check-a-paired-admission-target) or [station](#qualify-a-packaged-station). Check the [hosted peer](deploy-hosted-peer.md#when-a-hosted-peer-is-connected) before changing its exact writer version.
3. Prepare the [viewer browser check](viewer.md#verify-the-viewer) before the announcement. Record the active roles, release IDs, process IDs, start times and forward owner. On the station, keep a client open and read a known row. It will be the continuity check after a compatible writer update.
4. Choose one sender who can verify all affected hosts. Have them [announce the expected interruption and return time](../architecture/interfaces.md#bus_publish) and explain that ordinary work can continue. Save the notice ID and exact `to` list privately, including manual readers. Prepare the return before restarting.
5. Update the selected role. For a writer, verify the new process, a known result, refusal of a forbidden query and the changed behavior. Refresh the configured hosted expectation where required. From the original station client, repeat the known query and check that the station, forward and viewer kept their recorded process identities. If interrupted, [reconcile the running roles](deploy-activate.md#release-rollback-and-partial-failure).
6. As soon as the affected services pass on their selected builds, the same sender publishes the return from their own session with the saved `to`, the notice ID as `replyTo` and a fresh `operation`. Only `to` routes the reply. If the publish result is unknown, retry only the identical request with that operation ID. State what is available and which checks remain. [Check station wakes](deploy-checks.md#check-the-station-wake-path) where configured and report [delivery and client checks](deploy-checks.md) separately.

After the return, run the [hook check](deploy-checks.md#check-the-bus-end-to-end) on one installation at a time. Check the browser separately. Keep other heavy verification work outside activation and these checks. Complete required checks before promoting guidance.

If a hook check times out during join, [settle the original run](deploy-checks.md#check-the-bus-end-to-end) promptly. A join can commit late. Run the original leave-only cleanup after settlement and verify that both test addresses are absent.

If delivery times out, [compare the first reconciliation with ordinary reads](operate.md#compare-slow-reads-after-a-restart). Distinguish a writer deadline from station transport loss or local execution failure. Report each unverified path separately.

If a [transition requires a pause](#when-versions-cannot-overlap), name the affected operations, return sender, check time and a contact reachable outside the Bus. Explicitly allow a check at that time even without a wake. Recipients can [read in their existing session](../architecture/interfaces.md#bus_read) or leave mail unread by calling [`bus_run_query`](../architecture/interfaces.md#bus_run_query) with `{"name":"thread","args":{"id":"<notice-id>"}}`. Resume only the operations that the announced sender confirms in reply to that notice. If the endpoint is unavailable or the reply is missing, use that contact.

*Observed live 2027-01-01.* The notice and linked return reached the same audience. One station client kept its process and MCP session across a compatible writer update. It repeated a query at the original cut and read the new linked return. The station reconnected its wake stream separately.

*Observed live 2026-12-22.* Both servers returned the same known row across a rolling application update. Scoped search and refusal checks passed. The existing viewer and private host moved with their servers. This observation excludes signed-in hosted calls and complete plugin inventory.

A writer restart drops in-memory wake state and held rankings. Restart interrupted searches from the first page. An existing waiting hook keeps its loaded runtime until it rearms. When guidance or hooks change, follow the Native plugins row [below](#find-the-page-for-your-change) for the installed marketplace. Leave other owners' sessions running.

### Refresh the retained primary

For a source installation, use [source activation](deploy-activate.md#deploy-a-new-version). For a packaged installation, the release owner can refresh the checkout independently. First verify that launchers, jobs and installed clients use the package. Record the previous primary commit and the reviewed, merged target. Keep `main` free for Graphite.

Run in the clean primary with `target` set to the full reviewed commit ID. Stop on any failure.

```sh
test -z "$(git branch --show-current)" &&
test -z "$(git status --porcelain)" &&
test "$(git rev-parse main)" = "$target" &&
test "$(git ls-remote origin refs/heads/main | cut -f1)" = "$target" &&
git merge-base --is-ancestor HEAD "$target" &&
git switch --detach --no-overwrite-ignore "$target"
```

If dependencies changed, follow the [developer install](qualify-private-peer.md) with the pinned Bun. Check `git rev-parse HEAD`, `git status --short --branch` and `bun run check:fast`. Expect the target commit, a clean detached checkout and a passing check. Confirm the package binding is unchanged. *Checked on a packaged installation 2026-12-27.*

### When versions cannot overlap

If either version cannot safely read the other's writes, stop before the first replacement. For the first native routing change, follow the [stable delivery cutover](deploy-transitions.md#switch-to-stable-native-delivery). Use [held binding](#bind-a-release-while-serve-is-held) when the transition requires a process to stay stopped. A missing binding calls for [recovery](recover.md#the-serving-binding-is-refused). Historical file writers cannot serve today's ledger.

For the first conversion of a writer into a station, [connect the station](operate.md#connect-a-station). Hold the outgoing writer first. End its native activity before the authority enables dispatch. Keep the original identities, accepted work and outstanding recovery evidence intact. This transfer of responsibility applies only once.

For a legacy deployment predating [work references](../architecture/messaging.md#links-to-external-work), stop both old writers and the hosted peer, then [bind and verify the updated writers while held](#bind-a-release-while-serve-is-held). Older writers can discard references when settling retries. Once any new writer starts, use only targets that preserve the new intent and the original mailbox evidence. Check fresh `bus_publish` inputs and `bus_read` message outputs for `issueRef` and `prRef` on each writer and qualify the matching rebuilt peer before announcing the feature. *Rehearsed 2026-12-27* with isolated writer and peer clients. The paired production transition is a separate release check.

## Find the page for your change

| Task | When | Where to go |
| --- | --- | --- |
| Baseline | Before changing a binding, when the selected lane calls for a baseline on an affected machine | [Deploy checks](deploy-checks.md) |
| Packaged activation | An established installation runs or is moving to a packaged release | [Deploy a packaged release](deploy-activate.md#deploy-a-packaged-release) |
| Participant station | Qualify a release or recover an interrupted role change on a disposable installation | [Qualify a packaged station](#qualify-a-packaged-station) |
| Source activation | The installation is bound to the primary checkout | [Deploy a new version](deploy-activate.md#deploy-a-new-version) |
| Verify | After activation, restart or rollback, as directed by the lane | [Query tools](deploy-checks.md#query-tools), [Check that `serve` restarted](deploy-checks.md#check-that-serve-restarted) and [Check the bus end to end](deploy-checks.md#check-the-bus-end-to-end) |
| Hosted peer | An approved hosted peer is connected. Record its binding before activation | [When a hosted peer is connected](deploy-hosted-peer.md#when-a-hosted-peer-is-connected) |
| Native plugins | The selected source, skill or hook manifests changed, even if the server did not | [Publish the native skill](deploy-activate.md#publish-the-native-skill) for RAWR; [When the plugin changed](deploy-activate.md#when-the-plugin-changed) for standalone |
| Inactivity and mutes | The release introduces do-not-disturb guidance. Check every `serve` fronting the ledger before refreshing that guidance | [Inactivity and mutes: every `serve` first](deploy-activate.md#inactivity-and-mutes-every-serve-first) |
| Hosted tools | A changed tool contract has been deployed to an existing direct connection | [Refresh directly connected MCP tools](deploy-hosted-guidance.md#refresh-directly-connected-mcp-tools) |
| Hosted plugin | An existing workspace or Personal plugin's skill needs updating | [Update the existing hosted plugin's skill](deploy-hosted-guidance.md#update-the-existing-hosted-plugins-skill) |
| Hosted skill branch | Create it for the first Habitat vendor lock. Advance it after the named hosted transition passes its client check and every native `serve` fronting the ledger supports the cut. Rewind it before an incompatible downgrade | [Advance the hosted skill branch](deploy-activate.md#advance-the-hosted-skill-branch) |
| **Roll back** | A deployment step fails or the change must be undone | [Release rollback and partial failure](deploy-activate.md#release-rollback-and-partial-failure) or [Deploy a new version](deploy-activate.md#deploy-a-new-version) step 8 |
| Primary checkout | The primary is dirty, attached, divergent or its deployed identity is uncertain | [Recover a diverged primary checkout](deploy-activate.md#recover-a-diverged-primary-checkout) |
| Incomplete paired R1 handoff | A predecessor remains or only one binding exists | [Diagnose the unfinished handoff](deploy-transitions.md#diagnose-an-unfinished-paired-r1-handoff) |
| Native delivery cutover | On the first upgrade from hostname-based wake routing, at the restart step | [Switch to stable native delivery](deploy-transitions.md#switch-to-stable-native-delivery) |
| Historical file writers | When diagnosing an earlier cursor format transition or R1 import | [Change the cursor format](deploy-transitions.md#change-the-cursor-format) and [Import file positions into the ledger](deploy-transitions.md#import-file-positions-into-the-ledger) |

### Check a paired-admission target

An ordinary upgrade or source rollback keeps the same serving binding. Before
changing any viewer, plugin, launcher, checkout or service, verify the exact
candidate against its independently recorded package digest or approved source
tree and runtime. Then, in the intended installation's environment, run its
read-only verifier. For a package, set `approved_bun` to the [verified host executable](deploy-activate.md#deploy-a-packaged-release).

```sh
( set -o pipefail
  AGENT_BUS_DIR="$state_dir" "$approved_bun" --no-env-file \
    --config="$verified_target/app/bunfig.toml" "$verified_target/app/cli.js" \
    verify-serve-binding | cmp -s - <(printf 'serve-binding-v1\n')
)
```

For verified source, run the same command using the exact approved Bun and
`--config=/dev/null "$verified_source/apps/agent-bus/src/bin.ts"` for the current
layout. For a retained checkout declaring `./src/bin.ts` as the `agent-bus` bin in
`package.json`, use that exact path under the verified checkout instead. Expect exit 0 and no output
from the comparison. The managed installer independently repeats this check;
a missing or inconclusive binding refuses before activation. Do not substitute
a health response, a version string or the provider's self-reported current head.
For an unfinished R1 handoff, [preserve both installations](deploy-transitions.md#diagnose-an-unfinished-paired-r1-handoff). For missing evidence, follow [serving-binding recovery](recover.md#the-serving-binding-is-refused). *Unverified as a complete installed sequence.*

### Qualify a packaged station

For a [first manual installation](install.md#install-a-first-station), use the initial setup procedure. The held conversion below requires existing managed files. The running listener checks in step 3 apply to either path.

For rehearsal, use an [isolated installation](operate.md#run-an-isolated-bus-for-checks). Follow the [release rehearsal](../../scripts/rehearse-release.ts) to isolate labels, paths, homes and ports, including for `viewer` and `status`. For an installed change, verify the [station profile](../architecture/interfaces.md#private-station-reads) on both ends. Only an ordinary default Codex home can use [station dispatch](../architecture/interfaces.md#private-station-dispatch). Keep enrolled Desktop homes and switch control on the resident writer. Complete any outstanding native action and stop the previous local executor before enabling its successor.

1. Follow [packaged activation](deploy-activate.md#deploy-a-packaged-release) steps 1 and 2. Add `--role station` to the target’s `verify` command. Keep a verified writer recovery package and its [admission evidence](#check-a-paired-admission-target). Check the private enrollment and forward to the authority. Use the verified station package as `verified_target` and the job’s state directory as `state_dir`.

   ```sh
   AGENT_BUS_DIR="$state_dir" "$approved_bun" --no-env-file \
     --config="$verified_target/app/bunfig.toml" "$verified_target/app/station.js" \
     verify-station-binding
   ```

   Expect silent exit 0. This checks the private link without starting or testing the local listener.
2. Use a reviewed installer that supports both roles. Select `--role station` during [held binding](#bind-a-release-while-serve-is-held). Confirm the exact launcher selects `app/station.js` before enabling and starting the owned job. For a later station-to-station update, add `--role station` to the ordinary package installer in step 3 of [activation](deploy-activate.md#deploy-a-packaged-release).
3. Confirm the job’s PID owns the retained loopback port. Connect to that port’s `/mcp` and check `serverInfo.version` against the release ID. Check that the tool list omits raw `bus_query`. For an ordinary Codex target, confirm that both `bus_join` and `bus_takeover` accept the `codex` runtime with an optional string `codexThreadId`. The installer checks these capabilities after restart. Repeat this check after starting a held job. A station can still serve manual reads if the local Codex home fails to open. Verify delivery and handback separately. Call `bus_queries` with `{}` and compare `structuredContent.ledger` with the admitted `target.json` field `incarnation`. Run the health and raw query checks only on the writer.
4. Rebind the existing viewer once and inspect `status` as in activation steps 4 and 5. Require `agree: true`, both `launcherRole` and `serveRole` equal to `station`, and the configured and running viewer on the selected release with no pending start. Agreement alone allows an absent viewer. Run a saved query through the viewer. After a compatible authority update, repeat the query through the continuing station without rebinding it.

If interrupted, inspect the launcher, rollback record, job and listener before retrying. A saved launcher alone does not prove replacement. If the launcher is missing while the job or station directory remains, restore the last verified launcher for that role before retrying. Keep the job held while the binding is uncertain. Repair a failed private link and repeat the same selection. Preserve the original identity, credentials, journals and mailbox positions. Resolve [uncertain calls](../architecture/interfaces.md#private-station-reads) before retrying them.

To return to a writer, stop station dispatch, settle any outstanding action, verify local handback and recheck writer admission while held. If it fails, stay held. Use the same reviewed installer with `--role writer --bind-only`, even for an older writer-only package. Verify the launcher selects `app/cli.js`, restore any changed viewer or plugin bindings, then resume the owned job and repeat the [writer checks](deploy-checks.md).

*Observed live 2027-01-01* for conversion from writer to ordinary station. *Unverified* for conversion back to writer.

### Bind a release while serve is held

Use this only within a coordinated hold. First verify the target and recovery
packages separately using the [writer](#check-a-paired-admission-target) or
[station](#qualify-a-packaged-station) check for each target. Pin the
reviewed installer itself by absolute path and SHA-256 outside both packages.
Qualify that same installer against both targets. Before scheduling a hold,
check that `LC_ALL=C /usr/sbin/netstat -anl -p tcp` shows a known listener
on each Mac. The installer requires at least one recognizable TCP row.
Empty output or headers alone leave inspection unverified. The table is a
snapshot. It cannot rule out silent omissions or changes between the last
check and replacement.

1. **Confirm the hold.** Exclude concurrent changes. Prove the prior process
   exited and the exact job is disabled and unloaded on each host. Where the
   launcher is a regular executable file, is not a symlink, matches a
   verified release byte for byte and that target still passes admission,
   invoke the installer for that same target and current role before either replacement.
   Expect unchanged launcher inode, mode, bytes and rollback records. Skipping
   the invocation leaves that host's installer checks untested.
2. **Select the target.** For each bind, including recovery, supply the approved
   target directory and its manifest digest. Check the installer separately
   before executing it. For a role change or a station, append the selected
   `--role station` or `--role writer` to the installer command.

   ```sh
   (
     set -eu
     test -f "$installer" && test ! -L "$installer" || exit 1
     actual=$(/usr/bin/shasum -a 256 "$installer") || exit 1
     test "${actual%% *}" = "$installer_sha256" || exit 1
     /bin/sh "$installer" --release "$target" --expect "$target_sha256" --bun "$approved_bun" --bind-only
   )
   ```

   A replacement saves the previous launcher once. Verify the exact new
   launcher, unchanged plist and installation identity, and continued hold on
   every host before the operator permits any start. Preserve accepted writes
   and check delivery after resumption. *Observed live 2027-01-01* for the
   initial change to one writer and one station.

## If it fails

| Symptom | Go to |
| --- | --- |
| Held bind reports a listener | Keep the job held. Identify the owner of the port across IPv4, IPv6 and wildcard addresses before retrying. A failed HTTP request cannot prove the port is free. |
| Held bind cannot verify the TCP table | Keep the job held. Check the stage and inspect `LC_ALL=C /usr/sbin/netstat -anl -p tcp` privately on that Mac. A diagnostic, a changed table format or a partial result requires another complete inspection. Preserve the failure category without copying socket details into logs. See [recovery](recover.md). |
| Launcher, plist, release agreement or primary checkout | [activate](deploy-activate.md#if-it-fails) |
| Health, process identity, query tools or delivery | [deploy checks](deploy-checks.md#if-it-fails) |
| Hosted peer refuses calls, or watch preparation waits | [hosted peer](deploy-hosted-peer.md#if-it-fails) |
| Hosted plugin update or fresh-client skill check | [hosted guidance](deploy-hosted-guidance.md#if-it-fails) |
| R1 handoff or stable native delivery cutover | [transitions](deploy-transitions.md#if-it-fails) |
| Binding preflight refuses | The routes at the end of [Check a paired-admission target](#check-a-paired-admission-target) |
| Anything else | Diagnose with [operate](operate.md) and [recover](recover.md). |
