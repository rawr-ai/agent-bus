# Retire the second writer's scan path

[BUS-214](https://linear.app/mateic/issue/BUS-214) · 1 January 2027.
This records the evidence for removing the paired scan after moving
native execution to a [participant station](station-delivery.md).

## Decision

Keep wake eligibility and attention beside the ledger. Both start from
the current holder and receipt. The mailbox reader already reconciles
the complete slice. Use those entries to select attention items and
recheck the native commit, including for an empty page. Wake retains
only bounded routing evidence. A new native action still needs its own
authority decision.

The old arrangement saved remote database calls for long ranges. Once
the second machine calls the authority directly, that optimization
saves no inter-machine work. Keeping it would require a second endpoint,
its signing key and a synchronized protocol on both writers.

## Evidence

A disposable Fluree 4.2.9 ledger reached transaction 4,006 with a
receipt through 2. The test retained its generated facts and expected
message IDs across a cold reopen. Before removal it exercised the
in-process paired adapter and the direct reader. The candidate then
ran the direct reader on those same captured facts.

| Observation | Paired adapter | Direct reader | After removal |
| --- | ---: | ---: | ---: |
| Delegations across the fixture | 5 | 0 | 0 |
| Refusals with the final encoding missing | 2 | 2 | 2 |
| Ordered matches after restoring the encoding | 2 | 2 | 2 |
| Direct attention items | 1 | 1 | 1 |

All arms kept the head, native commit, mailbox position and receipt
operation fixed. With the carrier missing, neither reader returned an
empty answer or partial delivery. After coverage, repeating the wake check produced
no new work. These counts establish reader equivalence for this case.
They cannot quantify network performance or certify an installed client.

The [authority fixture](../../test/habitat-mailbox.test.ts) also holds
an authenticated visit's subscription finalizer open during shutdown.
It shows that the store stays available until that finalizer completes,
then closes once. The resident TCP port rejects both private dispatch
paths even with the station active. A foreign file at the socket path
survives startup and stop.

## Installed acceptance

Use the [station checks](../runbooks/deploy-checks.md#check-the-station-wake-path)
before removing the old path. A compatible writer update must preserve
the running station, an existing connected client, its forward and its
viewer. Check fresh work and keyed replay after the change. A matching
catalogue by itself cannot show that native execution or handback works.

On 2027-01-01 the station stayed on #431 while the writer moved to
#433. The same MCP client and session reproduced a pinned empty result
and then read the exact linked return. The station, viewer and forward
kept their processes. The wake stream reported an interruption and
reconnected 14 seconds later.

A fresh notification started an idle original. Its first read and one
keyed replay contained the same single message at the same position.
The owner reported the replay flag only on the second read. The helper
exited and left neither a queued input nor a writer lock. The browser
and both installed hooks passed. Both hosted accounts matched the
writer on synthetic lookups pinned to their respective cuts. This
covers an ordinary original. The two fixed Desktop routes still need
their own signed-in checks.

## Moved into current docs

- [x] [Interfaces](../architecture/interfaces.md#private-station-reads) and [connections](../architecture/connections.md)
- [x] [Topology](../architecture/topology.md), [delivery](../architecture/delivery.md#reusing-a-native-mailbox-scan) and [messaging](../architecture/messaging.md#reading-message-history)
- [x] No new agent tool or retry rule
- [x] No new native-platform behavior
- [x] [Enrollment](../runbooks/operate.md#connect-a-station), [deployment](../runbooks/deploy.md) and [recovery](../runbooks/recover.md#the-tunnel-is-down)
