# Habitat private peer

This frame records the protected host integration on 2026-12-23. The
[topology](../architecture/topology.md) describes the process and
[connections](../architecture/connections.md#private-hosted-peer) owns admission.

## Decision

The public app imports the writer, reconciliation and CLI. A private entry through
that root could pull storage and delivery code into the hosted bundle. The
[private app](../../apps/private-peer/private-peer.app.ts) has its own import root.
The [builder](../../scripts/build-private-peer.ts) checks emitted bytes for local
writer implementations, including the store and coordination providers.
The [public release qualifier](../../scripts/qualify-release.ts) scans for the
host harness, provider IDs, client name and session namespace. Building the
forwarder or identity module alone emitted neither the host dependency nor
the Events namespace, so checking those two markers missed both cases.

Habitat SDK 0.23.0 starts a native integration with the surface set to `none`.
The [harness](../../apps/private-peer/src/host.ts) borrows identity and forwarding.
When Events is enabled, the same watch authority serves preparation and resolution.
The pinned mcp-openapi host owns protected HTTP and supplies the readiness signal.
The app waits for the host to exit and checks the final provider catalogue after
stop. A failed release can be recorded there even when stop resolves.

## Evidence and adoption limits

- [Lifecycle tests](../../test/private-web-peer.test.ts) cover early and late
  host failure, unexpected clean exit, resource lifetime through drain and a
  failed finalizer. The failure case resolved successfully before the catalogue
  check. The caller now receives a fixed error without the cause.
- The [relocated fixture](../../scripts/qualify-private-bundle.ts) removes access
  to disposable watch state. Events refuses startup before discovery. Tools
  alone start without creating the database or its sidecars.
- The [qualification lanes](../runbooks/qualify-private-peer.md) exercise
  synthetic principals, grants, public OAuth and Events restart with disposable
  state. The callback uses a fixture redirect. These tests establish neither
  signed-in client access nor public routing.
- A future protected MCP integration must preserve request admission, grant
  checks, principal separation across reused sessions, skill assets and Events
  continuity. Keep the pinned host until those paths work together. No installed
  service, identity, ledger, wake or watch state changed in this slice.

## Moved into current docs

- [x] Topology identifies the process, profiles and resource owners.
- [x] The public tool and Events contracts remain unchanged.
- [x] The private qualification runbook covers missing watch authority and restart.
- [x] Agent guidance needs no new operation.
- [x] No installed platform claim changes.
