# Scoring messages for a participant set

21 December 2026. This frame records the scoped search plan on Fluree 4.2.9. [Interfaces](../architecture/interfaces.md#bus_run_query) owns the search contract.

## Why change the query?

Adding four absent names to a search for one participant left its single result unchanged. It also switched the earlier reader to a different query. On a generated store the provider CPU for ranking rose from 1.05 to 35.97 ms. A sender and recipient union with fixed text properties took 0.50 ms for the same five inputs.

The stronger case used five **active** participants and 2,560 documents. At transaction 11 with index 14, 2,208 entries were eligible and 1,160 matched. The earlier wide query passed ten seconds before it received rank headers. The reader had yet to request any stored messages. An expanded union with five literal probes per property completed the first page in 26.77 ms. There is no ranking from the timed-out call to compare. This case establishes a possible cost of the query shape. It cannot diagnose a past live deadline or establish lower peak memory.

## Decision

Supply the strings once as data. Match either the sender or a recorded recipient on the same subject, deduplicate subjects, then score their original body and subject bindings. The unrestricted query keeps its own plan. Preserve the existing order, score aggregation, every matching node per entry, damage accounting and one ranking for all pages.

Repeating the table in each membership branch gave similar CPU and the same results in both orders over 15 groups. The single table sent 2,315 bytes instead of 3,835 on the 50-name comparison. A direct literal union can interpret a string starting with a question mark as a variable. The table keeps it a string. Never join the route of one node to text from another just because their entry IDs agree.

## Historical visibility

With 8,192 seeded messages, compare transaction 18 beneath index 276 after 256 projected text replacements. Two names match. Pad to 50 names with absent values. Compare both query orders with expanded literal probes and the two-name reference at the same data and index.

| Term | Ranked rows | Displayed | Single table, ms | Expanded literals, ms |
| --- | ---: | ---: | ---: | ---: |
| Rare | 1 | 1 | 38.20 | 41.74 |
| Common | 1,001 | 35 | 48.11 | 47.28 |

Times are mean first-page elapsed times over the two orders on a disposable store. The ranking includes one overflow entry. The comparison checked grouped order, scores, subject sets and page encodings. Moving a route and its stored message at transaction 277 left the old selection and original encoding visible only to the appropriate earlier query. Recheck this distinction whenever changing the planner or the index. The fixture does not establish a service latency target.

## Five active participants at a historical cut

The committed reader repeated the 2,560-document case on a fresh disposable store. Both query forms read the same data at transaction 11 under the same index at 14. This build of the index had a different root from the earlier timed-out trial. The expanded literal control allowed a comparison within this build. It also reproduced the earlier control's common-term ranking and first page.

| Term | Matches | Ranked rows | First page | One table, ms | Expanded literals, ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Common | 1,160 | 1,001 | 35 | 18.76 | 22.13 |
| Rare | 4 | 4 | 4 | 14.51 | 14.65 |
| Two tokens | 128 | 128 | 35 | 15.02 | 14.99 |
| Absent | 0 | 0 | 0 | 10.48 | 10.33 |

Each time is the mean of two first-page calls in opposite orders. Within each group, every ordered score, contributing subject set and page matched. The rare term selected four entries across five encodings. The common ranking included its overflow row. The reader returned in 2.46 ms when interrupted before the rank response headers. Provider CPU was 2.08 ms over the next 1.25 seconds, compared with 1.29 ms in a separate idle interval. This does not measure all work that might outlive a caller.

The [ranking gateway check](../../test/search-selection.test.ts) detects the former wide fallback by checking for two named predicates on a five-participant request. The [query tests](../../test/query.test.ts) check actual answers. Recheck cost on a disposable store after a planner change. A passing query-shape check alone cannot establish performance.

## Moved into current docs

- [x] The [saved query](../architecture/interfaces.md#bus_run_query) keeps its arguments and result contract. The public tool descriptions still apply.
- [x] [Interfaces](../architecture/interfaces.md#bus_run_query) describes the membership and scoring rule.
- [x] [Agent guidance](../../plugin/skills/agent-bus/references/queries.md) still distinguishes ranked results and completeness.
- [x] [Fluree](../platforms/fluree.md#query-limits) and its [findings register](../platforms/README.md) record what depends on the provider.
- [x] [Deployment](../runbooks/deploy.md) keeps its existing restart checks. Discard outstanding search cursors and restart the traversal after a restart.
