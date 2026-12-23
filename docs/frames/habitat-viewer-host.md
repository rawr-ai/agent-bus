# Habitat viewer host

This frame records how the viewer adopted the Habitat HTTP surface on 2026-12-23.
See the [viewer reference](../architecture/viewer.md) for current behavior.

## Decision

The [earlier mount](habitat-viewer.md) returned HTTP 400 for a ledger mismatch.
The browser uses status and code to distinguish a changed ledger, a deadline,
busy intake and an unavailable reader. With Habitat SDK and CLI 0.24.0 and oRPC
2.0.0-beta.54 the [server plugin](../../plugins/server/internal/viewer/src/index.ts)
can declare six error statuses. The app selects one read-only connection and
shares the loopback listener with the asset plugin. The writer stays separate.

## Evidence

- On the earlier SDK, seven integration checks failed on HTTP status. After
  the upgrade the mounted procedures returned their declared statuses. An
  isolated mount preserved CONFLICT 409 and INTERNAL_SERVER_ERROR 500 while
  mapping a custom code to 502.
- A malformed continuation exposed an independent schema conversion issue.
  Effect omitted the ASCII pattern from generated JSON Schema until the
  expression used the Unicode flag. The [input tests](../../test/viewer-investigation-page.test.ts)
  require refusal before an upstream call.
- The [host tests](../../test/viewer-server.test.ts) cover cancellation,
  a failed finalizer, port ownership and shutdown. A pure interruption returns
  499. A cleanup defect returns a generic 500 without private upstream details.
- The production viewer and Storybook builds passed. The synthetic browser
  journeys covered live reading, navigation, refused references, cancellation
  and a complete rerun. The [build](../../scripts/build-viewer.ts) also checks
  which project modules contributed bytes to the server bundle.

These checks used disposable fixtures. Installed client and release verification
remain separate from this change.

## Moved into current docs

- [x] The [viewer reference](../architecture/viewer.md) names the app, plugins and connection owner.
- [x] The [public contract](../architecture/interfaces.md#viewer) keeps the same paths and statuses.
- [x] The [viewer runbook](../runbooks/viewer.md#verify-the-viewer) still applies.
- [x] Agent usage and the skill are unchanged.
- [x] No installed platform guarantee changed.
