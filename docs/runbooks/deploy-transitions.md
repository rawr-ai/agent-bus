# One-time deployment transitions

Use this page for the first stable native delivery cutover or to diagnose historical file-writer and paired mailbox transitions. Routine deployments start at [deploy](deploy.md), and recovery is in [recover](recover.md).

## Before you start

Review [deployment prerequisites](deploy.md#before-you-start). Only the [stable native delivery cutover](#switch-to-stable-native-delivery) has active steps here. Use the pinned procedures below for historical diagnosis.

## Change the cursor format

This is a [retained file-writer procedure](https://github.com/rawr-ai/agent-bus/blob/a32ae0aecb3413e1e04363f464242ae1a9136418/docs/runbooks/deploy.md#change-the-cursor-format), not a current deployment option. Do not export ledger mailboxes to cursor files or remove the predecessor blocker to make the old executable serve.

## Import file positions into the ledger

The [pinned R1 procedure](https://github.com/rawr-ai/agent-bus/blob/a32ae0aecb3413e1e04363f464242ae1a9136418/docs/runbooks/deploy.md#import-file-positions-into-the-ledger) records the original import and both provider-open and mailbox-fence recovery boundaries. Current releases have no import, fence or cursor commands. Keep that procedure and its exact artifacts for diagnosis, not to rerun a completed import. An incomplete earlier transition must be reconciled safely under its original procedure before retirement.

## Diagnose an unfinished paired R1 handoff

The [original paired handoff](https://github.com/rawr-ai/agent-bus/blob/44dab50f88a3d2998488137a4039d56e39e6b706/docs/runbooks/deploy.md#retire-paired-mailbox-evidence) established the first serving bindings. The current release has no handoff tool. For a pair already serving with those bindings, use the [normal binding check](deploy.md#check-a-paired-admission-target).

If either installation still needs the handoff or only one binding was published, keep both writers and dependent hosted access held. Preserve both identities, configurations, complete admission records, original cursor generations and the independent source, import and binding proofs. Keep `layout` and `.export-pending` at their exact old paths. Do not edit a binding, rejoin or repeat an import. Reconcile the pair under [serving-binding recovery](recover.md#the-serving-binding-is-refused) before any further action. *Unverified for an interrupted installed pair.*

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
| Paired R1 handoff is incomplete | [Preserve both installations and reconcile](#diagnose-an-unfinished-paired-r1-handoff). |
| Stable native delivery cutover fails | See the rollback paragraph in [Switch to stable native delivery](#switch-to-stable-native-delivery). For a missing or damaged identity, see [identity recovery](recover.md#the-installation-identity-is-missing-or-invalid). |
| A retained file writer refuses a cursor transition | See [cursor-format recovery](recover.md#cursor-format-transition-refused). |
| Anything else | See [recover](recover.md). |
