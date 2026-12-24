# Habitat migration · resident writer

This change makes the source and packaged `serve` command start the
[writer process](../../apps/agent-bus/server.ts). It follows the
[participant CLI](habitat-cli.md). Installation remains a separate operation.

## Decision

The [operator](../../apps/agent-bus/src/serve.ts) retains first-create and attachment
authority. It supplies an existing-only Fluree layer and the complete
installation verification to the writer profile. Check the installation
and configured store before and after checking the ledger history, then
compare the persisted binding. Provider acquisition must finish before
a tool or delivery pass can borrow the Bus.

The installed SDK's standalone MCP harness filters paths before admission.
The installer also needs `GET /health` on this port. The selected plugin
supplies registrations through its native host callback to the
[guarded router](../../apps/agent-bus/src/listener.ts), which retains the skill, protocols,
Host and Origin admission and idle timeout. A bind failure rejects startup.
The host announces readiness after the layer builds. Only the outer owner
stops the application and awaits the serving callback.

The [local trigger](../../plugins/server/local/reconcile/src/index.ts)
runs reconciliation. The direct [fixture layer](../../test/serve.ts) remains
for tests that inject a Bus. Starting both would create competing delivery
loops. No extra listener or forwarding service is needed.

## Evidence

- The [process test](../../test/habitat-writer.test.ts) observes two
  distinct reads by a waiting owner. It stops the process, checks the
  empty response before supervisor escalation and reopens the same
  installation to read the unrelated message.
- In a disposable comparison the original idle request held the listener
  through the HTTP server's graceful timeout. Ending its notification
  stream let it finish immediately. A separate trial held an acknowledgement
  during shutdown. The client received the expected message and the target
  mailbox recorded one acknowledgement before store release.
- [Mailbox restart](../../scripts/qualify-mailbox-restart.ts) checks
  unconfirmed registrations, lost replies, a cold read across the
  500-commit boundary and a zero-write empty read. [Release bundle
  checks](../../test/release-bundle.test.ts) exercise source and bundled
  commands on disposable installations.
- No native session, installed writer, client registration or hosted peer
  is changed by these checks. The viewer, hosted peer and deployment still
  need separate adoption evidence.

## Moved into current docs

- [x] Updated [interfaces](../architecture/interfaces.md) for the listener, command routing and wait behavior.
- [x] Updated [delivery](../architecture/delivery.md#who-runs-delivery) for process ownership and shutdown.
- [x] Updated the operator and upgrade references. The installed command is unchanged.
- [x] Existing agent guidance and read recovery still apply.
- [x] No new platform guarantee is claimed.
