# A viewer and CLI on the participant station

[BUS-198](https://linear.app/mateic/issue/BUS-198) · 31 December 2026.
Follow-up to [the two-machine station check](station-client.md).

## Decision

Keep the local CLI and viewer. Give both the same participant MCP endpoint.
The viewer already needs only `bus_run_query`. A user also needs to find the
available queries, find a peer, join and read the current guidance. Those
journeys take six tools including the existing keyed inbox read. Keep raw
queries at the resident endpoint. A later authority can add a tool without
expanding the surface of an older station.

The writer decides how to execute a query and owns the cursors. A station
cannot recreate a lost ranking, complete a partial response from memory or
turn a disconnected writer into an empty mailbox. The pages provider uses
the typed internal error to distinguish a lost upstream from a refusal.

## What changed under load

The disposable comparison used Bun 1.5.0 and Effect 4.2.2. Two viewer
clients each ran 40 accelerated refresh rounds with 200 messages and eight
peers per refresh. The head advanced during the run. Every fourth round
added a pinned investigation and peer and search requests on both sides.
The synthetic gateway imposed an 8 ms delay per read.

| Observation | Two query pools | One shared pool |
| --- | ---: | ---: |
| Completed calls | 320 of 320 | 320 of 320 |
| Held rankings | 40 each | 80 total |

The shared pool reached four active reads. Waiting requests progressed and
all permits returned. A cancelled queued request never reached the gateway.
Cancelling an active second page released capacity for a resident read. The
viewer issued no third page. A fresh refresh succeeded. The earlier
[saturation check](station-client.md#shared-query-capacity) still applies.
These are demand and cancellation checks. Provider throughput and installed
load remain open.

## Where the boundaries mattered

- A valid 65,524-byte local search grew to 65,537 bytes after private MCP
  framing. It never reached the writer. With room for metadata on the
  private hop, the writer saw one call. The outer limit stayed at 64 KiB.
- A roster with 140 escape-heavy notes occupied 8,448,600 bytes across the
  two result channels. Stop accumulating before overflow. A caller following
  the saved peers query recovered every address at one commit. A separate
  boundary check accepted 8,323,072 bytes and refused one byte more while
  the resident call succeeded.
- In the replacement trial, a history cursor resumed on the same binding.
  A ranking lost with the writer was refused. A changed binding stopped
  before query execution. No caller silently started a different ranking.
- An additional authority tool initially prevented startup. The participant
  now selects its required tools from bounded discovery. Adding a descriptor
  does not confer a local capability.

## Consumer checks

The disposable service fixture used Fluree 4.2.9. The CLI joined with
orientation and read peers and guidance. All four viewer procedures ran.
A subsequent publication distinguished pinned evidence from newer data.
After the private connection failed the live station reported upstream
unavailability. Direct raw calls failed on both station surfaces.

No installed writer, native delivery route or hosted connection changed.

## Moved into current docs

- [x] Station contract and roster recovery in [interfaces](../architecture/interfaces.md#private-station-reads).
- [x] Ownership in [topology](../architecture/topology.md#inside-one-machine) and error handling in [viewer](../architecture/viewer.md).
- [x] Tool descriptions and the [query guide](../../plugin/skills/agent-bus/references/queries.md) identify the resident client for raw SELECT.
- [x] No change to platform requirements.
- [x] Checks in [operate](../runbooks/operate.md#run-an-isolated-bus-for-checks).
