# Habitat migration · mailbox ownership

This first implementation runs in a disposable fixture. The installed writer,
private peer, viewer, hooks and release entrypoints keep their existing owners.
See [delivery](../architecture/delivery.md) for the mailbox rules.

## Decision

Keep one Bus per writer process. The [store provider](../../resources/store/providers/fluree/index.ts)
opens the existing layer and checks the saved incarnation, ownership era and
commit. Its scope closes on failed admission or after the host drains. The
[coordination provider](../../resources/coordination/providers/memory/index.ts)
constructs the existing Bus once using that ledger and query gateway. This
preserves both address lock families and the current cursor and replay rules.

The [sealed service](../../services/bus/src/client.ts) binds a client per
invocation. The read handler projects public messages before returning to the
[MCP plugin](../../plugins/server/mcp/bus/src/index.ts). Only the internal
delivery operation can use the queue callback supplied by the fixture.
The plugin publishes one tool, `bus_read`. This partial catalogue is for
qualification only. It cannot replace the installed server.

## Evidence

Run `bun test test/habitat-mailbox.test.ts` with the repository prerequisites.
The [fixture](../../test/habitat-mailbox.test.ts) starts Habitat's local and
MCP harnesses with a disposable authenticated Fluree ledger. The owner uses
MCP over loopback. The concurrent local client records simulated nudges.
No desktop queue or production ledger participates.

- A different session is refused without an acknowledgement or ledger advance.
- Hold the owner's first acknowledgement before the write. Only the other
  address gets a nudge. Releasing the write lets delivery observe an empty
  inbox. Removing delivery exclusion in a development control produced an
  extra nudge for the held address. Restoring it passed.
- A new message after the read stays unread. Replaying the earlier ID returns
  the original messages and receipt bounds without a second acknowledgement.
- A commit from the wrong height of the same ledger prevents both harnesses
  from starting. Acquisition failure and normal stop each release the store once.

Habitat CLI and SDK 0.22.1 use Effect 4.2.1. The service resolves oRPC
2.0.0-beta.54 with Habitat's Effect bridge. The viewer keeps oRPC 1.16.1.
Bun remains at 1.4.4. The CLI initializer also installs repository hooks.
The migration uses the existing repository checks and runs the pinned
`habitat check` directly. Grit requires its install script during development.

The runtime update caused rejected browser requests to echo Origin in a 403
body. The existing server now rejects those requests at the loopback guard.
The source and relocated bundle check requires an empty response.

## Remaining work

Replace the fixture queue with the existing delivery algorithm and a scoped
change subscription. Verify cancellation and drain with work in flight.
Carry the saved-query limits, selection state and remaining tool catalogue
through the same writer. Migrate command, viewer and hosted clients separately.
Before activation, verify installation files and target continuity on both
sides of history verification, client protocol requirements, packaging and
running process identity. Selecting a disposable layer cannot prove those.

## Moved into current docs

- [x] Contract and tool descriptions remain unchanged for installed clients.
- [x] Delivery and query rules remain with their existing architecture pages.
- [x] Agent guidance still targets the complete installed catalogue.
- [x] No new Codex, Claude Code or Fluree platform guarantee.
- [x] Existing operating procedures remain in force. Contributor checks now include Habitat.
