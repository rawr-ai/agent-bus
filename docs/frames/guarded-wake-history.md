# Read the unfinished window while checking the previous wake

This record covers the choice to combine two unrestricted history requests. See [delivery](../architecture/delivery.md#reusing-a-native-mailbox-scan) for the current rule and [messaging](../architecture/messaging.md#reading-message-history) for the underlying proofs.

## Decision

Keep the previous commit check. When the unfinished window and new commits fit in 500 transactions, let Fluree evaluate one more independent branch in the [short mailbox query](mailbox-short-history.md). This branch checks changes strictly after the previous head. Keep the original lower bound for message evidence. Otherwise the reader can miss an earlier routing event on a newly typed subject.

The wake caller decides which subjects permit reuse. A rejected prefix invalidates the speculative window. The reader goes back to the original receipt before reconstructing any messages. This preserves the earliest damaged group, including one addressed to another recipient. Keep the separate guard for longer ranges and byte overflow. No new index, cache, policy assertion or timeout is needed.

## Comparison

In a 25-minute sample on the previous writer, 1,424 of 9,772 wake visits took the guard and short evidence path in order. Five guarded visits used other paths. An advance that invalidates a completed window puts the original receipt more than 500 transactions behind, so it cannot explain the short pairs. Other paths include valid window crossings. The sample cannot establish a future rejection rate.

We first checked the query against known writes, including an encoding withdrawal. A current-state lookup or a subject scan tied to a new message type would have missed an untyped route added and removed between index updates. The combined request matched both separate result sets at index lag, after publication and after reopening.

The choice changed when we reproduced the deployed index configuration. On bare generated ledgers the extra branch cost more than the saved request in all 32 comparisons with a 500-transaction suffix and a one-step advance. Repeating the comparison with both full-text properties enabled reversed the result. We required a positive scored search on each property. Adding strings under the right property names alone had missed that cost.

## Qualification

The following medians compare the previous and proposed wake readers on the same disposable Fluree 4.2.9 file ledger with 50,000 generated search documents. Each pair used one fixed commit and index. The comparison covered a quiet write, new mail and an old subject edit, before and after index publication. Each case ran in both orders after warmup. A second read of the last two transactions waited on the same address permit.

| Case | Pairs | Wake elapsed, ms | Provider CPU, ms | Waiting read through completion, ms |
| --- | ---: | ---: | ---: | ---: |
| Accepted, 8 or 500 transactions | 32 | 29.5 → 22.5 | 26.2 → 19.6 | 41.4 → 33.3 |
| Rejected, full reread | 16 | 42.6 → 54.2 | 50.6 → 61.4 | 56.4 → 68.0 |
| 501 transactions, separate path | 8 | 38.4 → 38.3 | 46.3 → 46.1 | 51.0 → 51.3 |

All projected routes and waiting reads matched. An immediate revisit used no provider requests. Accepted visits went from 16 to 11 requests including cut checks. The combined reply carries an extra column and guard rows. Rejection wastes that work. At the observed mix, the frequent saving justified the occasional delay. These are local measurements. They establish neither a production latency gain nor a lower memory requirement.

The [range tests](../../test/mailbox-history-batch.test.ts) cover damage, malformed results, cancellation, replacement, byte limits and the 500-transaction boundary. [Native advances](../../test/native-advance.test.ts) compare refusals with a fresh reader. A disposable resident queue with a rejected prefix at the second visit kept its original six-second deadline. It admitted one addition at 5.8 seconds and none at 6.1 seconds. This used a controlled clock and simulated native queue.

## Moved into current docs

- [x] Contract. [Trace and request counts](../architecture/interfaces.md) distinguish the prefix check. Public tools are unchanged.
- [x] Rule. [Delivery](../architecture/delivery.md#reusing-a-native-mailbox-scan) owns reuse. [Messaging](../architecture/messaging.md#reading-message-history) owns the history request.
- [x] Guidance. No new client action.
- [x] Platform. The existing [Fluree history visibility](../platforms/fluree.md#mailbox-history-visibility) requirements still apply.
- [x] Procedure. The existing unrestricted-history assertion and rolling update procedure still apply.
