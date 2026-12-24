# Habitat migration · complete native tool catalogue

This extends the [mailbox and query slice](habitat-queries.md) to all 21
native tools in a disposable application. The current installation still
runs its existing server.

## Decision

Both adapters register [one toolkit](../../plugins/server/mcp/bus/src/toolkit.ts). The
[Habitat plugin](../../plugins/server/mcp/bus/src/index.ts) obtains a client
per invocation. The installed server binds the same operations directly.
Forwarding clients can import [tool declarations](../../packages/protocol/src/mcp.ts)
without the writer. The private build checks the emitted bundle for that
separation.

The [participant operations](https://github.com/rawr-ai/agent-bus/blob/a2e48b861c320a870fb0027d1ff02c7e61ef6ef3/src/participant-operations.ts) use the
same Bus and query pool as reads and reconciliation.

- Membership projects public fields explicitly. Only takeover supplies a
  holder. The internal position reset is unavailable to both tools.
  Ownership lookup observes peers without recording activity.
- A join that requests orientation checks space for the fallback before
  writing. Enrichment runs after the locks release, under the shared query
  deadline. The server measures the final UTF-8 envelope before returning it.
- Messaging projects the send result and preserves replay and refusal data.
  Directory and bulletin updates keep the publisher lock inside the existing
  operation. The service rechecks Effect refinements for identifiers that
  the JSON Schema projection can omit.
- Wake retains the writer's existing marks and supersession rules. A refusal
  carries its actual address through the service, even when the caller has
  no address argument. Only the local trigger may run reconciliation.

## Evidence

Run `bun test test/habitat-mailbox.test.ts`. The [participant scenario](../../test/habitat-participant-support.ts)
uses a fresh ledger, synthetic sessions and the loopback MCP endpoint.
The direct service rejects undeclared join controls and a malformed bulletin
operation before the ledger moves. The publisher records a directory and
programme bulletin. The reader sees both through orientation. A direct
publication to the inactive reader replays with its original identity.

The competing join fails. Takeover with the observed holder transfers the
unread position. The previous owner loses the address and its wake binding
becomes stale. A Claude wake reports the new owner's address. The subsequent
read returns the original message and leaving clears ownership.

Comparison with the pre-migration tool declarations found no change to the
21 names, descriptions, input, success or failure schemas, failure modes or
annotations. This proof covers a modern loopback client. It does not establish
hosted authentication, native desktop delivery, support for earlier protocol
revisions or installed entrypoint parity.

## Moved into current docs

- [x] Updated the toolkit location in [interfaces](../architecture/interfaces.md).
- [x] Updated the wake timeout owner in [delivery](../architecture/delivery.md).
- [x] Tool descriptions, usage guidance and external platform claims are unchanged.
- [x] Installation and recovery procedures are unchanged.
