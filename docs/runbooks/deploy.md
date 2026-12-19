# Deploy

Use this to put a reviewed packaged release or source version into service, verify its bindings and roll back. Start with the shared prerequisites, then find your task below. Restarting alone is in [operate](operate.md). The first source install is in [install](install.md).

For end-to-end release ownership, commission the native `agent-bus-release-operations-steward` as described in [stewards](stewards.md#commission-release-operations). It covers readiness, integration and distribution as well as these pages' activation, verification and recovery, through post-release communication and retirement.

## Before you start

The primary checkout stays clean and detached at its approved retained commit, never used for development. It supplies live code only in a source installation; a packaged installation runs immutable release files and retains the checkout for source rollback. Git/Graphite synchronization activates neither. Coordinate with the deployment owner before changing any installed binding, primary or shared branch metadata. Activation is single-operator.

A launcher change reaches a newly started hook immediately, but reaches `serve` only on restart; an already-waiting hook retains its loaded code and runtime until it rearms. Restarting `serve` loses its in-memory wake state and held search rankings (a search in progress must start again), not the ledger. Plugin changes require a separate cache refresh ([When the plugin changed](deploy-activate.md#when-the-plugin-changed)). Never restart another owner's session to force adoption.

**Rehearsed 2026-11-02:** the source, frozen-dependency, launcher and launchd transition and complete cohort rollback passed on a disposable same-path installation, including an old waiting hook to the new server and a new waiting hook to the restored server. Configuration, credentials and the Fluree process were unchanged; all owned jobs and processes were removed. A rehearsal alone is not a release decision. The existing [end-to-end check](deploy-checks.md#check-the-bus-end-to-end) uses a stand-in hook and is not a real session wake.

**Observed live 2026-11-02:** the query and viewer release was activated on both machines with clean, detached primaries and source-only `serve` restarts. The pinned runtime cohort, Fluree, configuration and credentials were preserved. The [query tools](deploy-checks.md#query-tools) check and controlled delivery checks passed on both endpoints. A real idle Claude wake passed on each host: one was independently observed, the other established by a correlated participant receipt, not independent process output. A separate fresh-session probe on the latter host ended before join because a prerequisite was unmet. The existing tunnel on one host was reconnected separately with owner approval to resolve pre-existing latency; no network configuration changed. A live rollback was not needed and remains unverified.

The activation decision must name the exact reviewed source commit and tree, candidate and previous installed bindings, runtime/dependency identities, affected services, checks and complete rollback. When guidance changes, record its vendor ref, admitted payload and client selection separately from the serving binding. For a release, record its absolute root and manifest sha256 outside the release; its source identity is not necessarily the checkout's HEAD. Review the full deployed-to-candidate delta, including whether the separate viewer entrypoint can be exposed. The [query tools' check and rollback constraint](deploy-checks.md#query-tools) applies to every server and rollback: one machine's upgrade says nothing about another's. Preserve state, credentials, cursors and `installation-id`; a release never initializes an established installation's missing identity ([recover](recover.md#the-installation-identity-is-missing-or-invalid)).

The current runtime starts only with a proved serving binding. Established paired R1 installations use [the one-time handoff](deploy-transitions.md#retire-paired-mailbox-evidence) before their first successor. [Historical file-writer transitions](deploy-transitions.md#change-the-cursor-format) are not current deployment or rollback options.

### Check a paired-admission target

An ordinary upgrade or source rollback keeps the same serving binding. Before
changing any viewer, plugin, launcher, checkout or service, verify the exact
candidate against its independently recorded package digest or approved source
tree and runtime. Then, in the intended installation's environment, run its
read-only verifier. For a package:

```sh
( set -o pipefail
  AGENT_BUS_DIR="$state_dir" "$verified_target/runtime/bun" --no-env-file \
    --config="$verified_target/app/bunfig.toml" "$verified_target/app/cli.js" \
    verify-serve-binding | cmp -s - <(printf 'serve-binding-v1\n')
)
```

For verified source, run the same command using the exact approved Bun and
`--config=/dev/null "$verified_source/src/bin.ts"`. Expect exit 0 and no output
from the comparison. The managed installer independently repeats this check;
a missing or inconclusive binding refuses before activation. Do not substitute
a health response, a version string or the provider's self-reported current head.
Use [retirement](deploy-transitions.md#retire-paired-mailbox-evidence) for the first successor on an R1
installation, or [recovery](recover.md#the-serving-binding-is-refused) for missing
evidence. *Unverified as a complete installed sequence.*

### Bind a release while serve is held

Use this only within a coordinated hold. First verify the target and recovery
packages separately as [above](#check-a-paired-admission-target). Pin the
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
   invoke the installer for that same target before either replacement.
   Expect unchanged launcher inode, mode, bytes and rollback records. Skipping
   the invocation leaves that host's installer checks untested.
2. **Select the target.** For each bind, including recovery, supply the approved
   target directory and its manifest digest. Check the installer separately
   before executing it.

   ```sh
   (
     set -eu
     test -f "$installer" && test ! -L "$installer" || exit 1
     actual=$(/usr/bin/shasum -a 256 "$installer") || exit 1
     test "${actual%% *}" = "$installer_sha256" || exit 1
     /bin/sh "$installer" --release "$target" --expect "$target_sha256" --bind-only
   )
   ```

   A replacement saves the previous launcher once. Verify the exact new
   launcher, unchanged plist and installation identity, and continued hold on
   every host before the operator permits any start. Preserve accepted writes
   and check delivery after resumption. *Unverified as a complete installed sequence.*

## Find the page for your change

**If a release affects an installed ChatGPT Business connection,** start with the [hosted tools baseline](deploy-hosted-peer.md#accept-hosted-tools-in-work). Use the separate [guidance-only check](deploy-hosted-peer.md#accept-a-guidance-only-hosted-release) only when the exact release meets its eligibility conditions.

The short sections after the table keep older links to this page working.

| Task | When | Where to go |
| --- | --- | --- |
| Baseline | Before changing a binding, when the selected lane calls for a baseline on an affected machine | [Deploy checks](deploy-checks.md) |
| Packaged activation | An established installation runs or is moving to a packaged release | [Deploy a packaged release](deploy-activate.md#deploy-a-packaged-release) |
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
| Paired R1 retirement | Before an established paired R1 installation moves to its first successor | [Retire paired mailbox evidence](deploy-transitions.md#retire-paired-mailbox-evidence) |
| Native delivery cutover | On the first upgrade from hostname-based wake routing, at the restart step | [Switch to stable native delivery](deploy-transitions.md#switch-to-stable-native-delivery) |
| Historical file writers | When diagnosing an earlier cursor format transition or R1 import | [Change the cursor format](deploy-transitions.md#change-the-cursor-format) and [Import file positions into the ledger](deploy-transitions.md#import-file-positions-into-the-ledger) |

### Deploy a packaged release

Use the [packaged release lane](deploy-activate.md#deploy-a-packaged-release) for an established installation. Its viewer step also moves an existing owned viewer with the release.

### Deploy a new version

Moved to [activate](deploy-activate.md#deploy-a-new-version).

### Release rollback and partial failure

Moved to [activate](deploy-activate.md#release-rollback-and-partial-failure).

### When the plugin changed

Moved to [activate](deploy-activate.md#when-the-plugin-changed).

### Advance the hosted skill branch

Moved to [activate](deploy-activate.md#advance-the-hosted-skill-branch).

### Query tools

Moved to [deploy checks](deploy-checks.md#query-tools).

### When a hosted peer is connected

Moved to [hosted peer](deploy-hosted-peer.md#when-a-hosted-peer-is-connected).

### Switch to stable native delivery

Moved to [transitions](deploy-transitions.md#switch-to-stable-native-delivery).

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
