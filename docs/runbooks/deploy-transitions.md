# One-time deployment transitions

Use this page for a paired R1 retirement, the first stable native delivery cutover or historical file-writer diagnosis. Routine deployments start at [deploy](deploy.md), and recovery is in [recover](recover.md).

## Before you start

See [deploy's prerequisites](deploy.md#before-you-start) for the paired R1 handoff. Use the [stable native delivery cutover](#switch-to-stable-native-delivery) for the earlier file-based release. The two historical sections link to pinned procedures for diagnosis.

## Change the cursor format

This is a [retained file-writer procedure](https://github.com/rawr-ai/agent-bus/blob/a32ae0aecb3413e1e04363f464242ae1a9136418/docs/runbooks/deploy.md#change-the-cursor-format), not a current deployment option. Do not export ledger mailboxes to cursor files or remove the predecessor blocker to make the old executable serve.

## Import file positions into the ledger

The [pinned R1 procedure](https://github.com/rawr-ai/agent-bus/blob/a32ae0aecb3413e1e04363f464242ae1a9136418/docs/runbooks/deploy.md#import-file-positions-into-the-ledger) records the original import and both provider-open and mailbox-fence recovery boundaries. Current releases have no import, fence or cursor commands. Keep that procedure and its exact artifacts for diagnosis, not to rerun a completed import. An incomplete earlier transition must be reconciled safely under its original procedure before retirement.

## Retire paired mailbox evidence

Release Operations owns this one-time handoff from the final admitted R1 release. It does not create a ledger or era, write a mailbox receipt, rejoin, or reimport any holding. Use the ordinary deployment path on subsequent upgrades.

1. **Pin the tools and rehearse.** Verify the exact predecessor, successor, provider and existing private host package against the release decision. Pin the successor checkout and the reviewed handoff recipe digest independently; build the verifier as a separate artifact from the pinned predecessor tree:

   ```sh
   "$approved_bun" --no-env-file --config=/dev/null scripts/build-retired-r1-handoff.ts \
     --out "$new_private_handoff_directory" --expected-recipe "$approved_recipe_sha256"
   ```

   Retain the manifest digest printed by the build outside the directory and anchor that digest on both hosts. Prove the exact release and handoff on synthetic roots before scheduling any hold:

   ```sh
   "$approved_bun" --no-env-file --config=/dev/null scripts/qualify-retired-r1.ts \
     --release "$candidate" --expect "$candidate_sha256" \
     --file-writer "$file_writer" --expect-file-writer "$file_writer_sha256" \
     --prior-mailbox "$older_r1" --expect-prior-mailbox "$older_r1_sha256" \
     --handoff "$handoff" --expect-handoff "$handoff_sha256" \
     --fluree "$fluree" --expect-fluree "$fluree_sha256" \
     --private-archive "$locked_dev_archive" --expect-private-archive "$archive_sha256"
   ```

   Use the pinned Bun and Fluree first on `PATH`. Both commands accept `--git-repo "$canonical_repo"` for a verified source export outside the repository. The qualifier changes only the disposable macOS labels `test.agent-bus-r1-retirement-one` and `test.agent-bus-r1-retirement-two`; it requires their existing explicit enabled overrides and unloaded jobs. For a first run, confirm those exact names are unowned and unloaded, then explicitly enable only those test labels with `launchctl enable "gui/$(id -u)/$test_label"`. The qualifier restores each to enabled and unloaded. No test uses real owners or production state. Expect the specialized exact-package qualification to pass, including the file writer refusal and stale/incomparable restore refusals. *Unverified as an installed procedure.*

2. **Hold, settle and preserve.** On each host positively identify the original job, plist, launcher, effective state directory and listener port before holding any service. Read just the plist's `ProgramArguments` and its `AGENT_BUS_DIR` / `AGENT_BUS_PORT` overrides, for example `/usr/bin/plutil -extract ProgramArguments json -o - "$serve_plist"`; resolve genuine missing overrides from the owned job's defaults, not the caller's environment. Check the exact state directory and original installation UUID against the independent deployment record. Record the original plist and launcher SHA-256 (or exact prior managed symlink target); recheck before each handoff command and immediately before the held bind. The handoff tool verifies that the named label is disabled, unloaded and off-port; it cannot establish that an arbitrary label actually owns the supplied root.

   Hold every attributed application writer (including any hosted peer), prove the exact processes exited and ports are clear, and settle in-flight work. Preserve each installation's original identity and config, both full R1 evidence sets and exact cursor generations (including each original `layout` and `.export-pending`), the original independent H and K proof records, and all exact packages, launchers and plist witnesses. Do not move original evidence yet. Follow [cold capture](recover-provider-copy.md#stop-the-provider-and-capture-its-store) to preserve a complete post-reconciliation provider store with its native head CID and incarnation. Boot only the approved existing provider and verify it at the capture's cut. Protect the original backup and separate credentials. Do not substitute an old pre-import H image, a live directory copy, or a logical export. *Unverified as an installed procedure.*

3. **Verify both installations at a common R.** Use an independently observed post-reconciliation head with exact CID and incarnation, at or after the retained K. Stay at that cut until both publications finish. In a private mode-0600 plan file, record version 1, `ledger`, `incarnation`, the original `operation`, and three objects `source` (H), `imported` (K), `anchor` (R), each with `head` and `commit`. The `installations` array contains the two independent witnesses in ascending UUID order: `installation`, exact configured `url`, original source receipt `digest` and `capturedAt`, plus the independent SHA-256 of the original sentinel (`sentinel`), completed admission (`admitted`), and start permit (`permit`). No credentials belong in this file. Derive the expected digests from protected originals and reconciliation records, not candidate-generated claims.

   Independently compare the hashes of `manifest.json`, `handoff.js` and the selected predecessor Bun before running the tool on each host. With the attributed local label, port, state path and UUID:

   ```sh
   ( umask 077; set -C
     AGENT_BUS_DIR="$state_dir" AGENT_BUS_LABEL="$serve_label" AGENT_BUS_PORT="$serve_port" \
       "$predecessor_bun" --no-env-file --config=/dev/null "$handoff/handoff.js" check \
       --plan "$private_plan" --expect-plan "$plan_sha256" --installation "$installation" \
       > "$local_checked"
   )
   shasum -a 256 "$local_checked"
   ```

   Observe each host's own `check` exit successfully while both holds persist. Retrieve the fresh stdout bytes and its separately recorded digest directly from that host over the authenticated operator connection. The check bytes are deterministic for the plan, not signed attestation of a process: do not template them, reuse stale output, or substitute locally generated or forwarded bytes. Neither a lone permit nor a digest obtained only from the candidate store authorizes handoff. *Unverified as an installed procedure.*

4. **Publish both bindings, with originals retained.** On each host:

   ```sh
   AGENT_BUS_DIR="$state_dir" AGENT_BUS_LABEL="$serve_label" AGENT_BUS_PORT="$serve_port" \
     "$predecessor_bun" --no-env-file --config=/dev/null "$handoff/handoff.js" publish \
     --plan "$private_plan" --expect-plan "$plan_sha256" --installation "$installation" \
     --peer-checked "$peer_checked" --expect-peer-checked "$peer_checked_sha256"
   ```

   Expect exactly `serve-binding-v1` on each host. The publication does not replace an existing file. The same exact operation can be rerun while both jobs are held at R with the original evidence intact. One successful publication is not the pair: on interruption or conflict, hold both jobs, preserve the entire state, and reconcile before continuing; never edit the new record in place. *Unverified as an installed procedure.*

5. **Verify, bind held, and prove both releases serve.** Verify each exact successor against its external digest and new binding with the read-only [preflight](deploy.md#check-a-paired-admission-target). Keep the hosted peer held while its expected native version changes. Use the known successor installer with `--release "$candidate" --expect "$candidate_sha256" --bind-only` for each held native job; confirm both launchers and holds before enabling either. Bootstrap the two attributed jobs, check actual MCP ledger identity, exact controlled pending/acknowledged IDs and no replay, then complete the applicable [hosted](deploy-hosted-peer.md#when-a-hosted-peer-is-connected), viewer and plugin checks. Keep the original evidence until both successor bindings and client checks pass; archive nonessential R1 files only under a separate, verified custody decision. Keep the two original blocker files, `layout` and `.export-pending`, at each exact old generation path while a file writer could still write to this ledger. The installed successor does not read that directory; the retained file writer must take its intentional pending-export refusal, not the fresh-layout path. Removing the blocker is not a fence. *Unverified as an installed procedure.*

If the handoff fails, follow [serving-binding recovery](recover.md#the-serving-binding-is-refused). The successor's lineage anchor R is not a backup freshness guarantee. Any deliberate restore requires an independently known recovery cut S and the pending/ACK checks, not a ledger reopened merely because it reaches R.

## Switch to stable native delivery

This procedure describes the earlier file-based release. It does not establish or change a ledger mailbox position; follow the paired cutover when changing position storage.

Only for the first upgrade from hostname-based wake routing. Do not repeat it on a network change or ordinary restart. Record the state directory, approved source and exact Bun on each machine. Remove any manually supplied `serve --host` argument before starting the new server; the managed LaunchAgent never used it. Arrange a one-time ordinary renewal with the owners of live native addresses. Do not rely on bus wakes to reach those owners during this transition.

1. After the approved source and locked dependencies are in place, initialize each machine's state using its own approved Bun and source. Do not copy the ID between machines. For the default state directory:

   ```sh
   AGENT_BUS_DIR="$HOME/.agent-bus" "$approved_bun" --no-env-file "$primary/apps/agent-bus/src/bin.ts" initialize-installation
   test -f "$HOME/.agent-bus/installation-id"
   ```

   Expect both commands to succeed without printing the ID. Rerunning the first does not replace it. For a nondefault setup, use the state directory recorded for that `serve`. *Observed live 2026-11-08* on both installations: distinct IDs were initialized without printing either value.

2. [Stop](operate.md#stop-and-start-serve-fluree-or-the-tunnel) every old `serve` before starting the upgraded cohort; keep Fluree and the tunnel running. Start and verify the approved `serve` on each machine. Do not rely on native delivery during a mixed rollout: old servers still match descriptive hostnames, and new servers cannot wake hostname-only joins. *Observed live 2026-11-08* on the paired cohort: both old jobs were unloaded before either new job started, and Fluree and the tunnel stayed running.

3. Have each live native owner call `bus_join` once from its original session and machine, using its existing address and normal session and working directory fields (including its own `codexThreadId` for Codex). Omit topics and associations to keep them; resupply a note if it should be kept. Do not leave, replay, or take over. With its local cursor intact, the session keeps its unread position and run. An owner can still read before renewal. Prompt a dormant owner in its native client only when it needs native wake again, rather than acting on its behalf. *Observed live 2026-11-08* for the two qualifying owners, one Codex and one Claude. This does not attest every legacy address.

4. Confirm a fresh direct test message wakes a real Codex thread and a real Claude session, and that each owner reads the intended message. A health check, stand-in hook, or queued nudge alone does not qualify a native turn. *Observed live 2026-11-08*: a separate native Codex turn handled a genuine direct handoff, and a separate installed-hook turn woke an idle Claude session, which read the exact direct message. Both followed the owner's own renewal ([paired activation receipt](https://github.com/rawr-ai/agent-bus/pull/61#issuecomment-6730212997)).

For rollback, keep `installation-id` in place. The previous server can read retained messages but returns to hostname-based wake routing; repeat the old-version wake checks, and have an affected owner renew from its original session if needed. Never reset a cursor to repair wake routing. If the local identity is missing or damaged, follow [recovery](recover.md#the-installation-identity-is-missing-or-invalid).

## If it fails

| Symptom | Action |
| --- | --- |
| Paired R1 handoff fails | See the failure paragraph in [Retire paired mailbox evidence](#retire-paired-mailbox-evidence) and [serving-binding recovery](recover.md#the-serving-binding-is-refused). |
| Stable native delivery cutover fails | See the rollback paragraph in [Switch to stable native delivery](#switch-to-stable-native-delivery). For a missing or damaged identity, see [identity recovery](recover.md#the-installation-identity-is-missing-or-invalid). |
| A retained file writer refuses a cursor transition | See [cursor-format recovery](recover.md#cursor-format-transition-refused). |
| Anything else | See [recover](recover.md). |
