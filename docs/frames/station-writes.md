# Recover a send after the authority restarts

[BUS-199](https://linear.app/mateic/issue/BUS-199) · 31 December 2026.
Build on the [station reader](station-queries.md). A participant with an
open client must be able to recover a publication or activity change after
a compatible authority replacement.

## Decision

Keep the local Habitat MCP listener. A transparent HTTP relay looked
simpler. It preserved both protocols until the authority restarted. The
new process had no record of the previous November session. The client
needed a new session before it could ask about its own write.

The station owns the local session. A single Effect tool source sends one
stateless request over the private link. The authority projects its existing
tool descriptions at registration and checks the invocation with its
authenticated caller. A station checks that a successful reply belongs to
the request. It can report uncertainty with the original key. It cannot
decide whether to repeat a write.

## The comparison

A disposable recording handler accepted a publish and an activity change
from each client on both paths. We dropped all eight replies, restarted
the authority and explicitly retried with the same keys. The four original
clients stayed open. The handler recorded eight distinct writes.

| Local client | HTTP relay after restart | Local session and private call |
| --- | --- | --- |
| November SDK | Two HTTP 404 replies before dispatch | Both original receipts |
| July Effect | Both original receipts | Both original receipts |

This isolated the transport choice. The handler did not prove durable
replay. The [ledger test](../../test/habitat-station-support.ts) used
Fluree 4.2.9, Bun 1.5.0, Effect 4.2.2 and the MCP SDK 1.32.2. We dropped
the complete publication and activity responses before either client
received a result. Each operation crossed the private link once.
We verified the commits independently, stopped the writer, opened a fresh
Habitat writer on the same history and changed activity again.

- The original November session recovered the publication ID and timestamp.
- The July client recovered the earlier activity receipt. The newer change
  remained in effect. Neither retry moved the ledger head.
- A changed intent and the wrong session failed. The remote join retained
  the calling installation. Neither the join nor the message assumed a
  working directory on the authority host.
- A separate [CLI exercise](../../test/habitat-cli-support.ts) covered
  refusal without an operation, publication with work references and an
  explicit retry with the same key. The CLI needed no local store.

## Which changes can ship once?

An earlier station advertised a fixed list of query names at startup.
After the authority added a saved query, the live catalogue changed but a
client checking its tool schema could still refuse the new name. Even a
new client on that station received the old list.

The private descriptor now accepts a nonempty name and directs callers
to `bus_queries`. Only the authority selects a registered query. With a
synthetic tenth query, the old authority refused it and the replacement
served its pinned page to the same November and July clients. The
station fetched tool descriptions once. The cached private schema accepted
the new name before the replacement, so even a client validating the tool
arguments locally could continue without reconnecting. An unsupported name still failed
before the handler ran. The station still checked the returned query,
ledger, transaction and byte budget. The resident endpoint kept its exact
list. A station already holding the old descriptor must refresh it once.

## Limits

A compatible replacement preserves its installation, binding and the
contracts its callers use. Replacing the authority cannot restore a client
session that lived on a station that also exited. A caller that disconnects
before the station can answer needs to have kept its own operation key.
This exercise did not switch either installed writer or run a native wake.

## Moved into current docs

- [x] [Interfaces](../architecture/interfaces.md#private-station-reads) covers the two keyed writes.
- [x] [Topology](../architecture/topology.md#inside-one-machine) gives session ownership.
- [x] The participant skill already calls for a fresh operation and preserving it through recovery.
- [x] This comparison adds no platform guarantee. The result depends on the selected transport and lifetime.
- [x] [Isolated checks](../runbooks/operate.md#run-an-isolated-bus-for-checks) run the real ledger and client exercises.
