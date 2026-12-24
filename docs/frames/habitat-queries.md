# Habitat migration · shared queries and mailbox calls

This extends [reconciliation](habitat-reconciliation.md) to the five query
tools and the remaining mailbox operations. The disposable application now
serves nine tools. The installed catalogue and entrypoints stay in place.

## Decision

The [coordination provider](../../resources/coordination/providers/memory/index.ts)
constructs [query execution](../../services/bus/src/service/model/policy/query-execution.ts) once per writer.
The service exposes only the operations to the query module. Every invocation
uses the same four permits and retained search selections. The saved-query
deadline includes the permit wait. A history preset still uses a ranking
limited to that call. The existing MCP handler uses the same construction
and shares its pool with orientation.

The [mailbox operations](../../services/bus/src/service/modules/mailbox/model/policy/operations.ts) project attention,
read, wait and acknowledgement through the existing Bus. The MCP handler and
Habitat service use these same functions. Both project the public fields
after the Bus has admitted the batch and checked its byte budget.

Keep one public schema for each request and result. The service [converts
JSON values](../../packages/protocol/src/wire.ts) from Effect
to TypeBox using the encoded schema and its definitions. Habitat validates
that schema and retains the supplied value, so the service rejects undeclared
fields. Declared dictionaries remain open. Use the adapter only for JSON
values without transforms. Some Effect refinements, including case-insensitive
patterns, have no JSON Schema equivalent in this projection. Keep the domain
checks for read IDs and receipt integrity.
The MCP tool remains responsible for discovery metadata. Recovery codes
for invalid queries and the address from an ownership refusal survive the service boundary.

## Evidence

Run `bun test test/habitat-mailbox.test.ts` with the repository prerequisites.

- The [query fixture](../../test/habitat-query-support.ts) makes two eligible
  and one unrelated same-text entries. After the first page it appends
  another matching message. Two new HTTP requests with connection close
  and two local callers continue the same cursor. They get the original
  second hit and expiry, the original cut and a later observed head. The
  result is exhausted and still reports incomplete ranked coverage.
- All four calls hold permits at the gateway together and release all four.
  Only one ranking runs. Separate disposable controls with a per-call
  semaphore or per-call ranking store each failed this proof.
- The same fixture exercises catalogue discovery, peers, history, a SELECT,
  an unsupported query form, changed cursor arguments and a stale ledger.
- The [mailbox fixture](../../test/habitat-mailbox.test.ts) interrupts an
  empty wait with an Effect MCP client. Its server-side subscription ends
  before shutdown without a write. A direct read with an undeclared field
  fails before admission. Attention and peek leave mail unread.
  Altering the served count fails. The original receipt advances the ledger
  once. Local acknowledgement and a wait with the same read ID replay.
- Comparing all 21 tool declarations to the prior slice found equal names,
  descriptions, parameter, success and failure schemas, failure modes and
  read-only, destructive, open-world and strict annotations.

This exercise does not qualify other tools, transport versions or live
clients. The installed server still owns all real callers. Keep join,
takeover, publication, wake, orientation and hosted policy on their
current paths until their service projections are verified.

## Moved into current docs

- [x] Updated the schema locations in [interfaces](../architecture/interfaces.md).
- [x] Updated the timeout owners in [delivery](../architecture/delivery.md).
- [x] Agent guidance and installed tool contracts are unchanged.
- [x] No external platform guarantee changed.
- [x] Installation and operating procedures are unchanged.
