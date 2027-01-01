# Run ordinary Codex delivery at a participant station

[BUS-212](https://linear.app/mateic/issue/BUS-212) · 1 January 2027.
This check joins the [authority](one-authority.md) to one station running
the original default Codex home.

## Decision

Keep the list of eligible joins and the change subscription with the
authority. Run a single pull loop at the station beside its MCP listener.
Both ends opt in. A station that cannot open the native provider can still
serve manual clients. A stale client catalogue cannot confer permission on
a changed authority.

Each proposal covers one visit. A queue change, daemon start or resume
still needs its own decision. Close the queue action before inspecting the
rollout. The station can then decline a resume while leaving the new
notification available. Retain cleanup receipts only for items this driver
posted to the same holding. Keep the journal across restarts so a replacement
can settle an interrupted decision even when the join is no longer visible.

## What discriminated

- The first disposable run joined and published successfully but never reached
  either queue. The fixture filtered out the real feed. Restoring that feed in
  the driver case allowed both messages to reach their intended originals.
  This distinguishes real change-driven scheduling from a test that manually
  asks the station to dispatch.
- The relocated executable used one synthetic compatible original and a sibling
  whose last turn ended by interruption. Each got one distinct nudge. Only the
  first saw a resume and unsubscribe. Neither mailbox advanced on delivery.
  A read removed only its own item. Restart and replay returned the same batch
  and left the second mailbox untouched. A manual authority at the original
  binding refused a new Codex join and takeover while the cached client could
  still replay a read.
- A controlled exchange lost an open decision. Temporary service refusal and
  timeout left the driver able to recover. Late and mismatched decisions issued
  no native commands. A fresh one produced one add and one borrow.
- Closing the provider scope as soon as its caller stopped could discard
  a late resume reply before unsubscribe. The ordinary station now closes
  admission first. It kept the journal until the late handback finished.
  A silent peer still allowed local shutdown with one unanswered resume.

The native peers are stand-ins. This covers the application boundary.
It leaves signed-in execution, actual installation and fixed Desktop
activation for separate qualification.

## Moved into current docs

- [x] [Station enrollment and dispatch](../architecture/interfaces.md#private-station-reads) and the projected claim descriptions
- [x] [Delivery](../architecture/delivery.md#dispatch-from-a-separate-station) and [topology](../architecture/topology.md)
- [x] Existing agent actions and recovery inputs still apply
- [x] No new Codex platform claim
- [x] [Disposable station checks](../runbooks/operate.md#run-an-isolated-bus-for-checks)
