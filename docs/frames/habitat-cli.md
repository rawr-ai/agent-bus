# Habitat migration · participant CLI

This slice connects the four participant commands to the [native toolkit](habitat-participants.md)
through the existing loopback protocol. It leaves the installed launchers,
writer selection and latency-sensitive hooks in place.

## Decision

Keep the Effect CLI parser and the single Bun process owner in
[bin.ts](../../apps/agent-bus/src/bin.ts). Help and parsing finish before any command
starts an application. The four participant commands load the
[client profile](../../apps/agent-bus/runtime/profiles/client.ts).
The profile supplies one loopback resource. A separate import handles
installation, binding checks and serving.

The argv harness accepts the selected topic, invokes the requested command
with its abort signal and awaits application stop. The plugin formats results.
The participant service resolves the runtime and session, preserving explicit
empty options and the omission of optional fields. An explicit publishing
session avoids a runtime lookup. The existing client still checks server
capabilities before joining and reports an uncertain outcome without another
attempt. A declared command refusal reaches the outer CLI once.

Only the two services share the [JSON schema projection](../../packages/protocol/src/wire.ts).
CLI argument types live with the participant commands. The upstream provider
exposes named operations and supplies the HTTP dependency for each call.
It has no store, queue, installation or local writer capability.

## Evidence

- Run `bun test test/habitat-mailbox.test.ts` for the [subprocess scenario](../../test/habitat-cli-support.ts).
  With conflicting synthetic session variables and no local configuration,
  join with orientation, list peers, request a directory, send, repeat the
  operation and try an unknown sender. The six processes produce one join
  and one message. Warnings and refusals stay on stderr.
- The existing orientation tests cover older descriptors, missing echoes
  and connection loss. The bundle suite exercises a relocated CLI including
  hooks. The release qualifier builds from a committed export and checks a
  historical orientation against the fixture's head and incarnation. On
  macOS it denies the participant access to source and writer state.
- In a disposable cancellation check, a loopback server held discovery open.
  Interrupting the participant fibre aborted the request and the fibre ended
  interrupted. The server observed one request.

The CLI process is the first application entrypoint. The writer, native
hooks, viewer and hosted peer still need separate adoption and verification.
These results do not authorize an installation change.

## Moved into current docs

- [x] Updated [interfaces](../architecture/interfaces.md#the-cli) with the process and service boundary.
- [x] The command grammar and the MCP tool contract are unchanged.
- [x] No new agent guidance or platform guarantee is required.
- [x] Installation and recovery procedures are unchanged.
