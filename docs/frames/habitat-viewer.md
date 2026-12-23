# Habitat viewer observations

This frame records the viewer service and connection boundary on 2026-12-23.
The [viewer reference](../architecture/viewer.md) owns the current behavior.

## Decision

Keep the browser on its guarded local origin. Split the reader at the saved-query page.
One connection owns the stateless MCP client, discovered tools, message limit and
permit pool. The [observation module](../../services/viewer/src/service/modules/observations/module.ts)
owns the fixed operations, their deadlines, traversal and public projection.
A caller cannot use this resource to join, change a cursor or send a message.

The existing browser host uses the scoped connection and observation operations
directly. The Habitat provider and service expose the same implementation. A
second dispatcher or a new pool per invocation would create independent limits.

## Evidence and remaining adoption work

- The [shared permit test](../../test/viewer-server.test.ts) holds a second page
  and seven other browser reads. A native service read waits for the same pool.
  Cancelling page two releases the waiting read. The remaining seven complete
  after one discovery and tool listing. Giving the service an independent pool
  in a disposable control failed this test.
- The [disposable ledger test](../../test/viewer-reader-bus.test.ts) exercises
  all four native reads, checks the projected rows for private session data and
  requires a typed ledger mismatch on a foreign reference.
- A disposable server/internal mount on Habitat SDK 0.22.1 with oRPC
  2.0.0-beta.54 called the sealed service through its selected loopback
  provider against a relocated writer bundle. All four reads succeeded.
  An unexpected peers argument failed with BAD_REQUEST. A foreign ledger
  returned IDENTITY_MISMATCH and the correct field, but HTTP 400.
  The [public contract](../architecture/interfaces.md#viewer) requires 502.
  Keep the existing oRPC 1.16.1 browser host until Habitat exposes per-plugin
  error statuses. Verify the native client, ordinary status defaults, timeout
  classification, cancellation and guarded origin together before switching.
- The [browser build](../../scripts/build-viewer.ts) excludes service and
  resource implementations. Synthetic Storybook fixtures import the same pure
  projection as the server. The [cache check](../../scripts/qualify-viewer-cache.ts)
  changes the projection in a disposable copy to verify unit invalidation.

## Moved into current docs

- [x] The [viewer reference](../architecture/viewer.md) describes both owners.
- [x] The public procedures and error contract remain unchanged.
- [x] The existing [viewer runbook](../runbooks/viewer.md#verify-the-viewer) covers verification.
- [x] The agent skill needs no new operation or usage guidance.
- [x] The experiment establishes no new installed platform guarantee.
