# Habitat migration · background reconciliation

This extends the [mailbox proof](habitat-migration.md) to the Codex delivery
loop in a disposable writer. The installed process still runs its original
loop. Run only one loop in a writer.

## Decision

The [local plugin](../../plugins/server/local/reconcile/src/index.ts) takes
the first signal from the shared ledger feed before returning its scoped
queue. Habitat runs the initial pass. One pending signal suffices because
each pass reads durable state. A scan failure can retry on the next signal.
The independent poll keeps the initial scan possible while HTTP connects.

Each pass binds a new internal invocation of the [wake operation](../../services/bus/src/service/modules/wake/router/reconcile.ts).
Interactive invocations cannot request reconciliation. The service calls
the same [delivery algorithm](../../services/bus/src/service/modules/wake/model/policy/codex.ts) as the installed writer.
The coordination provider keeps the delivery holds across passes. The
[native provider](../../resources/native/providers/codex/index.ts) owns the
daemon borrower for the lifetime of the process. Each queue interaction
still opens a short-lived client. A successful scan says nothing about
whether a particular thread consumed a nudge.

## Evidence

Run `bun test test/habitat-mailbox.test.ts test/fluree-transport.test.ts`.
The [writer fixture](../../test/habitat-mailbox.test.ts) controls two
signals and uses the real Fluree change feed for the last pass.

- The owner pauses before acknowledging mail over MCP. A sweep posts one
  nudge for a different address and waits at the owner's address. The
  other address finishes a read during that wait.
- A signal during the sweep prompts a second pass. It removes exactly the
  nudge the previous pass posted. The owner receives no stale nudge.
- Fresh mail prompts another pass. Stopping during a simulated queue call
  runs its finalizer before unsubscribing and releasing the store.
- An [HTTP fixture](../../test/fluree-transport.test.ts) holds the event
  response open without sending an event. Previously both startup signals
  preceded HTTP admission. A commit during connection setup could wait for
  the next poll. The reader now checks after successful admission and again
  on the first event. Redirects still produce no connection signal.

The queue and daemon are simulated. This run does not qualify real thread
borrowing, desktop handback, the complete tool catalogue or an installation
switch. The next step is to share query admission and continuation state
across calls through this writer.

## Moved into current docs

- [x] The internal pass adds no public tool or caller argument.
- [x] The reconnect fix implements [delivery rule 2](../architecture/delivery.md#rules).
- [x] Agent guidance for the installed writer stays unchanged.
- [x] No new external platform claim.
- [x] The existing operating procedures still apply.
