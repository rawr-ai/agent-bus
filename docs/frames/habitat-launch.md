# Habitat launch and shutdown

This frame covers the [writer](habitat-writer.md) and [viewer](habitat-viewer-host.md)
in a relocated release. See [delivery](../architecture/delivery.md) for the
shutdown rules and the [deployment runbook](../runbooks/deploy.md) for activation.

## What the checks found

With Habitat 0.24.0, stopping a writer could resolve after a provider finalizer
failed. The runtime recorded the failed release in its catalogue. Before the
fix, the [shutdown test](../../test/habitat-mailbox.test.ts) observed an ordinary
interruption for both a successful release and a deliberately failed one.

The [writer](../../apps/agent-bus/server.ts) now checks the catalogue after stop.
The test starts the actual writer on a disposable store, waits for reconciliation
and interrupts the owner. Shutdown remains pending until the test lets cleanup
finish. Each case records one store release. Only the failure adds a generic
defect to the exit. The underlying private marker stays out of the report.

## Distribution boundary

The [release check](../../scripts/qualify-release.ts) starts a relocated writer
and viewer using their packaged Bun configuration with automatic installation
disabled. On macOS it verifies that the client sandbox denies both the checkout
and a known installation file. The viewer must return the disposable ledger's
exact identity and commit with a complete, empty roster and no omissions or
damage. The procedure reads the current snapshot, so this check keeps the
fixture unchanged. After the writer exits, the viewer must still serve every
manifest asset byte for byte.

The public CLI contains participant, operator and writer commands. The profile
selects their capabilities at runtime. The viewer and private peer have
separate build roots. These checks cover disposable processes. Installed
client negotiation, native delivery and hosted account access need their own
evidence before adoption.

## Moved into current docs

- [x] [Delivery](../architecture/delivery.md) describes shutdown outcomes.
- [x] No change to the public tool contract.
- [x] The existing deployment procedure still applies.
- [x] Agents need no new commands or skill instructions.
- [x] No installed platform claim changed.
