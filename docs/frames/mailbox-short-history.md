# One history request for a short mailbox read

28 December 2026 · [BUS-119](https://linear.app/mateic/issue/BUS-119)

This frame records the choice of a single unrestricted history query for a pinned mailbox range. [Messaging](../architecture/messaging.md#reading-message-history) owns the rule. [Mailbox history batching](mailbox-history-batching.md) describes the longer scans.

## Why change this path

In an ordinary 66-minute interval, 25,087 of 25,988 traced carrier scans requested between one and 500 commits after any prefix reuse. Trace buckets identify opportunities. They cannot tell whether a call needed both proofs, how many rows matched or what it cost. The old reader opened the same range twice and checked the ledger before and after each scan. Joining the carrier to a set of typed subjects would hide exactly the mismatches that prevent unsafe acknowledgement.

Issue a union of two independent projections. The first keeps type and routing events for distinct message subjects. The second keeps every asserted encoding. Only the list of subjects is distinct. An orphan encoding, a missing encoding, a repeated type and an edit followed by a retraction still reach reconciliation. Leave routing guards, prefix reuse, delivery and receipt writes alone.

## What we compared

Use a disposable file ledger on Fluree 4.2.9 and the same application reader before and after the change. Seed 10,000 text documents. Index through transaction 41, then append 500 transactions with markers, messages to different audiences and occasional pairs. Pin the same head and commit for both plans. Read the last 1, 4, 8, 64 and 500 transactions, first with the index at 41 and then at 541. Check the index identity between rounds. Warm both readers, reverse their order and window order across four rounds, and check every result against the writes. Compare the full ordered entries, candidate multisets, damage position and borrowed-presence flag across plans and index states.

The serial comparison used 32, 32, 32, 16 and 8 observations per reader per phase in order of increasing depth. The concurrent comparison used 32, 32, 32, 16 and 16 across four subscribers per reader per phase. All 496 paired answers matched. Each plan used the same local provider within a comparison.

| Serial mean per observation | Separate ranges | One union |
| --- | ---: | ---: |
| Requests including ledger checks | 10 | 5 |
| Provider CPU with index behind | 78.32 ms | 36.41 ms |
| Elapsed with index behind | 39.34 ms | 33.71 ms |
| Request and response bodies with index behind | 37,061 B | 26,732 B |
| Provider CPU with index current | 8.94 ms | 5.26 ms |
| Elapsed with index current | 5.88 ms | 6.55 ms |
| Request and response bodies with index current | 37,521 B | 26,962 B |

With four simultaneous readers, median individual latency fell from 61.66 to 41.65 ms while the index lagged and from 6.35 to 6.17 ms when current. The fully indexed 95th percentile increased from 11.17 to 13.84 ms. The two original requests could run in parallel. We accepted the measured latency tradeoff because the union reduced CPU in both phases and eliminated one opening of the same range. A compact projection saved little time. A single broad event scan also fetched routes unrelated to any message, which can dominate the response.

These generated workloads measure provider CPU, elapsed time and HTTP body sizes. They do not measure production latency, storage reads, network framing or container capacity. Both plans shared the same process and caches, so the observed footprint cannot establish a memory reduction. Production follow-up should compare equivalent traffic and index lag.

## Failure boundaries

The [history fixture](../../test/mailbox-history-batch.test.ts) exercises both plans, including an append, rollback, replacement, malformed replies, response overflow and interruption. Only a byte overflow permits the split retry, inside the remaining deadline. [Indexed history](../../test/indexed-history.test.ts) checks both paths against the original writes during index lag, after indexing and after reopen. [Mailbox operations](../../test/mailbox-runtime.test.ts) check that a damaged sibling blocks its whole transaction.

## Moved into current docs

- [x] Contract · [Configuration and traces](../architecture/interfaces.md#configuration-and-environment). No tool signature changed.
- [x] Rule · [Reading message history](../architecture/messaging.md#reading-message-history).
- [x] Agent guidance · The read, retry and acknowledgement instructions still apply.
- [x] Platform · The existing [history visibility limits](../platforms/fluree.md#mailbox-history-visibility) still apply.
- [x] Procedure · [Operation](../runbooks/operate.md) explains how to count combined requests.
