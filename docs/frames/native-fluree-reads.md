# Native Fluree reads and the identity of a saved page

This frame records how Agent Bus chose between a snapshot, change history and a saved result. [Messaging](../architecture/messaging.md#one-ledger-in-one-order) owns the delivery rules. [Fluree](../platforms/fluree.md) owns the platform evidence.

## Decision and plan

Use a transaction number for a position in one known history. Ask Fluree for the facts at that position or the changes over a bounded interval. Keep the evidence that belongs to the application, including authorization, the set of entries a caller saw and the identity of the history a caller is continuing.

| Step | What must remain true | Test that can disprove it |
| --- | --- | --- |
| Read a receipt | The type and record became effective together and the mailbox pointed to the receipt when written. | Remove the type and reassert it later. Reuse the original id after repairing a damaged reference. |
| Write a receipt | Reuse a validated absence only at its own cut. Verify the answer after the update. | Advance the head while the response is held, then fail either verification read. |
| Find one stored operation | A missing subject, a partial record and a failed request have distinct outcomes. | Hide a field, duplicate a value, truncate the response or return an assertion beyond the requested cut. |
| Read changes | Account for every assertion and retraction that can change delivery, even when the final state looks unchanged. | Write and remove a message between index updates. Check the two halves separately, then reopen the store. |
| Continue a query | A new head may extend the selected history. A different history at the selected height may never supply a later page. | Restore a copy with the same first commit and rewrite the same ids at the same height with different bodies. Try the original history and search cursors. |

## Which clock answers the question

The [versioned time travel reference](https://github.com/fluree/db/blob/v4.2.9/docs/concepts/time-travel.md), [Labs cookbook](https://labs.flur.ee/docs/db/guides/cookbook-time-travel) and [engineering overview](https://flur.ee/blog/inside-fluree-db-verifiable-knowledge-graph) identify the operations to test. On a disposable file store running Fluree 4.2.9, two commits shared the same backdated event time. A cutoff between the two writes returned both via `@time` and only the first via `@recorded`. Reading at `t=1` and `t=2` returned one and two, respectively. Those answers survived indexing and reopen. A replacement preserving the first commit answered `@t:2` with different data and refused the old full commit ID.

The sender's `ts`, the ledger's event time and its recorded time can therefore select different sets. Delivery order follows the ledger. A query for messages sent on a date still uses message timestamps. The recorded time of a commit cannot identify which entries a caller received or whether it acknowledged them.

**Recorded time and saved queries answer different questions.** Use [recorded time](https://labs.flur.ee/docs/db/concepts/time-travel) to reconstruct the facts known by an instant. [Query tracking](https://www.labs.flur.ee/docs/db/query/tracking-and-fuel) measures work such as time and fuel. [Result caching](https://labs.flur.ee/docs/db/query/result-cache) can reuse some responses while the relevant ledger and policy state match. None of these operations records a caller's delivered prefix or retained ranking. The [versioned query template example](https://github.com/fluree/db/blob/v4.2.9/docs/troubleshooting/debugging-queries.md#query-templates) constructs a reusable query in the application. Agent Bus keeps its saved operation definitions and hands their data selection to Fluree.

## Mailbox measurements

These are generated controls against unmodified, authenticated Fluree 4.2.9 on macOS. Each comparison used 10,000 background text records. Every arm reopened a copy at the same verified commit, with the index caught up to transaction 5. Request counts include the identity checks. CPU means provider user plus system time per operation. Peak is the process lifetime maximum physical footprint, and retained is the physical footprint after the idle interval. The measurements describe these fixtures.

| Operation | HTTP requests | Average elapsed | Average CPU | Mean peak | Mean retained |
| --- | ---: | ---: | ---: | ---: | ---: |
| Read the current mailbox, previous query | 7 | 12.60 ms | 10.98 ms | 96.78 MiB | 88.95 MiB |
| Read the current mailbox, [#197](https://github.com/rawr-ai/agent-bus/pull/197) | 6 | 8.56 ms | 7.38 ms | 90.75 MiB | 90.75 MiB |
| Acknowledge one message, #197 | 30 | 30.87 ms | 22.16 ms | 84.64 MiB | 57.90 MiB |
| Acknowledge one message, [#198](https://github.com/rawr-ai/agent-bus/pull/198) | 25 | 28.75 ms | 20.80 ms | 91.91 MiB | 62.89 MiB |

**Reads.** The final comparison ran the new, previous, previous and new queries in order. It restored the previous type pattern at the HTTP boundary while keeping the same validator. In each fresh process the first read and four warmups preceded 48 timed reads. Every result had to match the complete original mailbox. Footprint was sampled again after 650 ms idle. A separate run in the opposite order also reduced CPU by about one third. One query was saved when the current type carried a usable assertion time. Missing or zero metadata still required history.

**Writes.** Eight processes each ran 64 acknowledgements. The same message and operation sequence advanced every copy to transaction 133 while the index remained at 5. Each operation required one update, the expected returned transaction and a matching readback. All eight sequences produced the same result digest. The timings excluded the setup message and independent readback. Footprint was sampled after 500 ms idle. The new writer used less CPU on average and retained more memory on average.

Two attempts to qualify a retired copy stopped under resource limits. The first stopped during staging on shared I/O. The paced copy passed byte checks and stopped on the running provider's memory reserve. Neither supplied a complete comparison. There is no production speed or memory estimate from those attempts.

### Checking a replaced mailbox reference

An old acknowledgment can arrive after a newer one wins. The writer must check the marker and the current receipt reference at the older decision point. The two optional matches in the previous reader could return just the marker. Repeating the same request reproduced each of the six omissions in 128 generated checks on an in-memory ledger. In [#199](https://github.com/rawr-ai/agent-bus/pull/199) a single scan of the known mailbox subject returns the two predicates and their assertion times. Both the staggered acknowledgment and the single-check write passed all 96 repetitions each. [Mailbox tests](../../test/mailbox-ledger.test.ts) cover the two write outcomes. The [platform finding](../platforms/fluree.md#historical-lookups) records the query shapes.

### Reading a short interval of mail

Compare [#200](https://github.com/rawr-ai/agent-bus/pull/200) with the grouped history query on authenticated Fluree 4.2.9. Each fixture began at the same indexed commit in all four arms. Each arm ran twice, in opposite order. A fresh provider handled one initial peek, two warmups and twelve measured peeks per run. All 480 timed peeks across the five fixtures returned the same result as their control after omitting the fresh read ID. The table compares only the two arms that retain both independent checks. Times are means per peek in milliseconds.

| Mailbox | Requests before → grouped | Elapsed before → grouped | CPU before → grouped | Mean retained MiB before → grouped |
| --- | ---: | ---: | ---: | ---: |
| One message | 28 → 27 | 13.31 → 9.88 | 13.61 → 11.05 | 56.06 → 55.11 |
| 101 messages | 28 → 27 | 13.58 → 12.95 | 14.09 → 14.40 | 62.57 → 60.13 |
| One message and 128 unrelated subjects | 28 → 27 | 12.11 → 10.67 | 12.99 → 12.40 | 59.80 → 57.77 |
| No messages and 128 unrelated subjects | 28 → 28 | 6.85 → 7.27 | 5.14 → 5.50 | 36.92 → 41.02 |
| Three messages and 220 unrelated subjects | 28 → 27 | 14.38 → 15.09 | 15.22 → 16.78 | 63.17 → 66.71 |

Retained footprint was measured after 400 ms idle. In the last case the provider returned 7,009 query bytes per peek instead of 136,513. It still used more CPU. The reason to group these events is to retain the entire change history and avoid a second trip for a nonempty window. Elapsed time, CPU and footprint depend on the distribution of messages and other facts.

The other two arms shared one check before both reads and one after both, saving four additional requests. A separate controlled test switched ledgers while one response was held back. It restored the first ledger after the faster scan finished. When the encoded entry arrived first, the shared check accepted a changed message body. When the type and routing events arrived first, it missed a damaged group at transaction 4 and offered mail at 5. The original independent checks refused both schedules. Each projection keeps its own closing check.

### Rechecking an unchanged presence

A warm presence read already checks the ledger's first commit before observing the head and after decoding. Within that pair it can ask Fluree once for the commit at the observed transaction. Reuse requires the retained transaction and commit, the observed tip and the independent answer to agree. This removes two duplicate first-commit lookups. Discovery, the holder check under the address lock and the last check before posting or clearing a nudge still have separate lifetimes.

The comparison used four indexed file stores on Fluree 4.2.9, each with 10,000 unrelated text records. Each arm reopened the same copy twice in reverse order, primed the presence read and ran 12 timed traversals per process. Each traversal called `localPeers` and `deliverWake` on every synthetic Codex address. The callback recorded the intended action without opening a client. For each case all 48 timed answers matched the expected holder, action and, when eligible, ordered message IDs, unread IDs and cursor. The head, index and full commit ID stayed fixed across both arms.

| Case | Transaction | HTTP calls | Mean elapsed | Provider CPU | Retained after 400 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| One idle address | 5 | 21 → 17 | 6.42 → 5.83 ms | 3.63 → 3.22 ms | 33.48 → 35.47 MiB |
| One direct message | 6 | 21 → 17 | 6.79 → 4.43 ms | 3.67 → 2.62 ms | 38.03 → 35.65 MiB |
| Inactive subscriber | 7 | 22 → 18 | 6.55 → 5.41 ms | 3.78 → 3.12 ms | 39.34 → 43.32 MiB |
| Four addresses including an active subscriber | 11 | 67 → 57 | 15.31 → 14.85 ms | 9.40 → 8.89 ms | 55.39 → 52.45 MiB |

The request reduction is predictable for an unchanged commit. The four-address traversal saved 20,700 response bytes. Its mean sampled peak moved from 55.39 to 54.59 MiB. The single-address cases varied in both directions. These observations support fewer requests on a warm read. They do not establish a general memory improvement, faster client handback or the fraction of live reads eligible for reuse.

### Retrying a read across an upgrade or rollback

The standard [release rehearsal](../../scripts/rehearse-release.ts) checks the delivered set. A separate disposable rehearsal kept the original order and named receipts. It ran the [previous build](https://github.com/rawr-ai/agent-bus/commit/f66b3d5ac0bfc97ab3ede971cb200c1334dae4a3) and the [combined history and presence build](https://github.com/rawr-ai/agent-bus/commit/ca1d3079195406b1d4643065ff6adbaa6a252644) against the same authenticated Fluree 4.2.9 ledger.

In each direction, the SDK transport withheld one successful reply. Repeating the identical read after switching builds returned the same ordered entries and successor key. The ledger head, mailbox position and number of receipts stayed fixed. A fresh read began at the previous upper bound. A separate request stopped before dispatch left no receipt. Its first successful read after the switch delivered both waiting messages in order. These checks exercise the service and transport. Native client attachment and the hosted connection require separate observations.

## Continuing a saved page

A file-backed restore kept the first commit, the transaction number, three message IDs and their timestamps. One branch stored `apple` bodies and the other stored `banana`. At transaction 2 the previous history cursor returned the replacement body. The previous search cursor returned the new body with the old score. That combination could never have been a result of the original search.

The [continuation control](../../test/query.test.ts) gives the bus a new head, reopens the store, then replaces it with the divergent copy while keeping the application and its search rankings alive. The original pages must survive the first two changes. Both old continuations must fail after replacement. A [separate ranking control](../../test/search-selection.test.ts) also changes just the handle on a new cursor. A ranking must belong to the verified commit even if the caller edits the rest of the cursor.

Keep the result and request schemas stable. The opaque cursor contains a fixed-size SHA-256 comparison key over the first commit, transaction and selected commit digest. Only the digest obtained from the provider can enter the query path. Earlier cursors have no evidence about the selected commit. Their safe upgrade is to restart the traversal, dropping earlier partial pages. Coordinate that change across readers before activation.

A directory lookup takes one opening position before reading programme guidance. A continuation validates its original arguments and selected commit first. A raw SELECT has a single response and no cursor. A rollback below its selected transaction invalidates that response even if the first commit is unchanged. A copied pair of first commit and transaction number, such as an investigation reference, still assumes a shared history. Discard that reference after a restore unless the original commit can be verified independently.

An embedded directory or membership page may use the opening observation of its enclosing orientation read. Each page independently checks the selected commit after reading. If an inner check sees a replacement or cannot verify its result, a later successful outer check cannot restore the lost evidence. [Orientation controls](../../test/orientation-partial.test.ts) distinguish this case from an ordinary section failure, where a verified programme can still help the caller. When a check fails, withhold the whole reply and restart without the earlier transaction or candidate cursor.

### Restoring a writer

The [same-height fixture](../../test/query.test.ts) also exercises the writer's recovery check in a fresh layer. Its original binding names the first commit. The independent recovery point names the later commit with the messages. The first anchor alone matches both copies. The later commit must match the original and its extension, and fail on the alternate copy.

A writer can remember the last transaction through which it checked the ownership marker because the [restore procedure](../runbooks/recover-provider-copy.md#before-you-start) ends that writer's lifetime. Keeping a writer alive across a switch would let it skip changes below that height. An example is a second marker asserted and removed on just one branch. Both snapshots can show the same original value and assertion time. Complete visibility over the intervening history is essential.

The [indexed control](../../test/indexed-history.test.ts) inserts the competing marker and retracts it before the next index build. Check the original value and both signed changes, then require a fresh reader and one that previously verified the clean prefix to refuse a write. Check the same removal commit before indexing, after indexing and after reopening. This tests the subject-bound scan separately from the disappearing messages below.

### Using saved cursors across a release

A second rehearsal used the [earlier server](https://github.com/rawr-ai/agent-bus/commit/ca1d3079195406b1d4643065ff6adbaa6a252644), this reader and the earlier server again on one authenticated disposable store. An MCP SDK client read each server's own query instructions, verified them against the bundled file and exercised the tools over HTTP. It created 21 matching directories and three messages for two readers.

| Transition | Expected result | Observed delivery effect |
| --- | --- | --- |
| Upgrade at transaction 29 | History, search, directory and orientation each refuse the old cursor and complete a fresh traversal. | The original read replays. Acknowledging the same peek twice writes once. The final entry advances to 31, then an empty read leaves the head at 31. |
| Restart at transaction 32 | The provider reopens the same store. A fresh Bus runtime and client continue history, directory and orientation. The in-memory ranking was lost on restart, so search starts again. | All reads leave the head at 32. |
| Roll back at transaction 32 | The earlier server says “The cursor is not one this bus issued.” All four traversals restart and finish. | The other reader passes the same receipt and suffix checks. The final head is 34. |

All 445 assertions passed. Each orientation returned 20 directory candidates and then the last one. In both directions replay returned the same entries and receipt bounds. The next read started at the acknowledged boundary. These controls cover the two source builds and the SDK. Installed clients and the hosted service require their own release checks.

### First implementation with two metadata reads per check

The initial implementation paired a ledger information request with a JSON-LD transaction graph query each time it checked the selected commit. These measurements include both requests. The [single-query comparison](#one-query-for-the-head-and-the-selected-commit) isolates the cost of removing one.

In an indexed Fluree 4.2.9 fixture, 101 messages and 10,000 background text records preceded an unrelated append. The saved `history` query returned 20 messages per page. Each case compared two pairs of fresh processes in reverse order. Every process used the same commit as its counterpart and made one initial call, two warmups and 24 timed calls. The rows, damage, requested transaction and exhaustion state had to match. The opaque continuation changed by design.

| Page | Elapsed before | Elapsed with verification | Provider CPU before | Provider CPU with verification |
| --- | ---: | ---: | ---: | ---: |
| First page at head | 1.64 ms | 2.24 ms | 0.98 ms | 1.24 ms |
| First page before the append | 4.47 ms | 4.97 ms | 3.68 ms | 3.96 ms |
| Second page before the append | 4.37 ms | 4.73 ms | 3.64 ms | 3.84 ms |

Both opening and closing metadata checks cost a request. Each page used seven HTTP requests instead of five and received 182 more bytes. Mean retained physical footprint after 400 ms idle changed from 25.82 to 25.74 MiB at head, from 57.26 to 62.27 MiB on the earlier first page and from 55.20 to 60.56 MiB on its continuation. These figures price the extra check on a short history. They cannot predict the cost on a long-lived provider.

**Longer history.** A second file-backed fixture indexed all 1,031 transactions. The earlier cut was transaction 6. There were 1,024 unrelated writes and a final indexing trigger between the two. Six fresh providers per case compared the original query, the checked full commit and a diagnostic arm using the number in the data request while keeping both metadata checks. The second half reversed the order. All 108 timed pages matched the expected IDs and the control envelope after omitting the opaque continuation. Mean elapsed times follow.

| Page | Original | Checked commit | Number on the data request only |
| --- | ---: | ---: | ---: |
| At head | 2.97 ms | 3.70 ms | 4.10 ms |
| Earlier first page | 6.88 ms | 7.55 ms | 7.29 ms |
| Earlier second page | 6.67 ms | 7.30 ms | 6.31 ms |

The metadata pair took 0.51–0.57 ms in the checked arm. The number alone cannot bind the response during an intervening replacement. Keep the full identity on the data request. The operating system reported no physical disk reads during the timed rounds. This measurement says nothing about logical reads served from memory.

**Overlap and cancellation.** With 1,500 messages at a single commit and a later head, each pair requested the same earlier 20 rows twice. Sixteen serial and sixteen concurrent pairs each required 14 HTTP calls and 53,014 declared response bytes. Both returned identical complete page envelopes, including continuations. Mean elapsed time per pair fell from 14.47 to 7.32 ms and CPU changed from 11.74 to 11.52 ms. Mean peak footprint rose from 69.21 to 79.53 MiB. Mean retained footprint after 400 ms rose from 66.53 to 79.53 MiB.

Five separate reads were interrupted an average of 2.53 ms after the data request started. The transport saw the abort signal after 0.10 ms and the caller exited after 0.12 ms on average. Every fetch was still awaiting headers at caller exit. All five later rejected. The provider used an average of 0.08 ms CPU in the next half second after the first post-exit sample. That sample took up to a few milliseconds to collect. Client exit alone cannot date the end of provider work.

### Sharing the opening observation in orientation

This comparison used two metadata requests per identity check. Both arms verified the selected commit. The first opened each nested page independently. The second supplied the enclosing opening position and digest to each page. Both kept every closing check. On stock Fluree 4.2.9, two runs of each arm at the same indexed commit included an initial read, two warmups and ten timed reads each. All 120 timed replies matched in full after removing only the evaluation clock. Each earlier view retained the current head in its reply.

| Orientation request | HTTP requests | Mean elapsed | Mean provider CPU | Mean retained after 400 ms |
| --- | ---: | ---: | ---: | ---: |
| By directory | 28 → 25 | 7.72 → 6.70 ms | 4.28 → 3.66 ms | 25.38 → 26.06 MiB |
| By checkout | 39 → 33 | 12.02 → 11.33 ms | 8.17 → 7.39 ms | 36.24 → 34.35 MiB |
| By checkout at an earlier transaction | 39 → 33 | 104.88 → 99.64 ms | 97.45 → 93.22 ms | 71.32 → 83.50 MiB |

The shared opening removed three calls per embedded page. The earlier lookup still cost much more than the current lookup. Neither the first read nor retained footprint improved consistently.

### One query for the head and the selected commit

A saved page needs to answer two questions. Which commit is at the selected transaction, and how far has this branch advanced? Ask both in one [Agent JSON](https://labs.flur.ee/docs/db/query/output-formats) request. The following fixed query selects transaction 2 on the configured ledger.

```sparql
SELECT ?commit FROM <txn-meta>
WHERE { ?commit <https://ns.flur.ee/db#t> 2 }
LIMIT 2
```

Read the current position from the envelope and the selected digest from its single row. The second possible row exposes an ambiguous identity. Requiring the old digest in the pattern or taking just the first row would hide that second match. The query deliberately runs at head, so a restore below transaction 2 can report its actual position. The request that reads message data still names the full selected digest and requires the selected transaction.

On authenticated disposable stores running Fluree 4.2.4 and 4.2.9, all eight comparisons per version agreed with the separate reads and independent commit lookups. They covered a new write, indexing, an append ahead of the index, the current head, a second index, reopen, rollback and a different commit at the original height. The metadata subject stayed stable as the address field changed from CID to hexadecimal digest. In-range replies used 201 bytes against 1,756–1,777 bytes across the two earlier replies. After rollback the complete empty response used 306 bytes against 1,560. These counts exclude the separate first-commit check.

A new query with no specified transaction still asks for the head once to choose its position. If an append occurs before the transaction graph lookup, keep the original position. An empty row set at or above that position cannot establish an identity. Neither can a truncated, malformed or ambiguous response. The [boundary tests](../../test/query.test.ts) require the reader to withhold the page even when the fault first appears at the closing check.

**Cost of saved operations on generated data.** We compared the two-request check with the single query at the same indexed head of 5. The earlier view was transaction 4, with 101 co-committed messages and 10,000 unrelated text records. Each operation used fresh provider processes on the same files in new, previous, previous, new order. One first read and two warmups preceded each group of 24 timed reads. All 384 timed envelopes matched, including the continuation. The exact lookup requested twelve present IDs and one missing ID.

| Operation | HTTP requests | Response bytes | Mean elapsed | Mean provider CPU |
| --- | ---: | ---: | ---: | ---: |
| First page at head | 7 → 6 | 26,471 → 18,762 | 2.42 → 2.25 ms | 1.36 → 1.21 ms |
| First page at 4 | 7 → 5 | 26,471 → 10,833 | 4.99 → 4.41 ms | 3.99 → 3.64 ms |
| Second page at 4 | 7 → 5 | 26,481 → 10,843 | 4.87 → 4.53 ms | 3.85 → 3.64 ms |
| Exact IDs at 4 | 8 → 6 | 24,241 → 8,603 | 7.63 → 6.70 ms | 6.49 → 5.88 ms |

Both designs checked the first commit twice. The new reader requested ledger information once at head and zero times when it already knew the transaction. The byte counts include every response body. A default ledger information reply can grow with the ledger's property descriptions. First reads varied. At head their mean increased from 4.50 to 5.94 ms. The process lifetime peak at the end of each timed group and the retained physical footprint 400 ms later agreed to the precision recorded here. The mean fell from 63.17 to 58.75 MiB on the earlier first page and rose from 58.80 to 65.51 MiB on its continuation. These are process measurements on disposable copies. They establish no consistent memory saving.

**Longer history.** A separate store wrote the messages at 5. An unrelated write advanced the view to 6. A further 1,024 writes and one index trigger brought the head and index to 1,031. The first attempt at this comparison expected each entry to have the page's transaction number. It stopped at that mismatch. The corrected control independently checked the head after the insert, the page position after the trigger and the later head. Both readers returned the same 160 timed pages, including the earlier entry transaction numbers and exact continuations.

| Page | Mean elapsed | Mean provider CPU | Mean retained after 400 ms |
| --- | ---: | ---: | ---: |
| First page at head | 3.14 → 2.66 ms | 1.83 → 1.49 ms | 31.64 → 30.30 MiB |
| First page at 6 | 5.61 → 6.05 ms | 4.39 → 4.37 ms | 50.71 → 57.21 MiB |
| Second page at 6 | 5.18 → 4.62 ms | 4.18 → 3.69 ms | 56.83 → 51.34 MiB |
| Exact IDs at 6 | 7.68 → 9.15 ms | 6.59 → 7.43 ms | 55.95 → 53.51 MiB |

The exact lookup fell from 24,515 to 8,609 response bytes. On the new reader its two process means were 6.84 and 11.47 ms, on opposite sides of both earlier means. The same pattern appeared on the first historical page.

**Isolating the metadata cost.** To check the variable exact lookup time, run both readers against the same provider process. Start a fresh process on the same indexed files for each pair. Alternate which reader goes first across eight pairs for each operation, four in each order. Verify the provider's start time, process ID, head, index and commit before and after each group. Each reader gets a new Bus runtime, a first read, two warmups and 20 timed calls. All 640 timed results matched in full. The historical page returned 20 of 101 messages. The exact lookup returned the twelve requested messages in order and reported the missing ID.

| Operation at 6 | Metadata HTTP time | Data HTTP time | Elapsed per call | Provider CPU | Pairs with lower elapsed time |
| --- | ---: | ---: | ---: | ---: | ---: |
| First history page | 1.70 → 1.00 ms | 3.35 → 3.43 ms | 5.86 → 5.16 ms | 4.63 → 4.15 ms | 7 of 8 |
| Exact IDs | 1.77 → 1.09 ms | 6.30 → 6.59 ms | 9.01 → 8.50 ms | 7.60 → 7.26 ms | 4 of 8 |

Metadata time includes reading the first commit and receiving every metadata response body. Both HTTP columns measure fetch through the end of the body. The elapsed column also includes application work. In all 16 pairs metadata was faster, and its response bytes fell from 20,414 to 4,524 per call. The data response sizes were unchanged. The median paired decrease in elapsed time was 0.57 ms for history and 0.20 ms for exact IDs. Individual exact comparisons ranged from a 2.69 ms saving to a 1.53 ms increase.

The two readers shared the provider's lifetime peak within each pair. Mean footprint after 400 ms idle changed from 61.51 to 61.06 MiB for history and 54.26 to 60.65 MiB for exact IDs. Keep the simpler metadata request. The comparison supports a reduction in metadata work. Whole-operation latency and memory still depend on the data query and provider state.

**Nested operations.** Both readers shared the enclosing opening position. The previous [orientation comparison](#sharing-the-opening-observation-in-orientation) isolated that first change. These figures isolate the change from two metadata requests to one. All 144 timed orientation replies matched after removing only the evaluation clock.

| Orientation | HTTP requests | Mean elapsed | Mean provider CPU | Mean physical peak | Mean retained after 400 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| By directory | 25 → 23 | 6.45 → 6.60 ms | 3.69 → 3.59 ms | 25.38 → 26.64 MiB | 25.38 → 26.64 MiB |
| By checkout | 33 → 30 | 11.65 → 11.09 ms | 7.79 → 7.57 ms | 36.57 → 36.35 MiB | 36.57 → 36.35 MiB |
| By checkout at an earlier transaction | 33 → 29 | 147.74 → 120.72 ms | 125.42 → 111.09 ms | 85.35 → 80.76 MiB | 66.29 → 75.13 MiB |

**Concurrent reads and cancellation.** On the 1,500-message case with the single metadata query, 16 serial pairs and 16 overlapping pairs returned the same ordered answers. Each pair used 10 requests and 21,666 declared response bytes. Running both reads concurrently changed mean elapsed time per pair from 18.26 to 9.55 ms and provider CPU from 14.22 to 14.77 ms. The mean physical peaks were 71.45 and 71.36 MiB. This comparison holds the query and response shape fixed.

All eight interrupted reads were waiting for headers. Cancellation began on average 2.54 ms after the data request started. The transport saw the signal after 0.14 ms. Callers returned after 0.18 ms with the fetch still pending. Every fetch later rejected. The first provider observation took up to 2.39 ms after caller exit. The provider used a further 0.21 ms of CPU on average over the next half second. That measurement leaves the gap before the first observation unresolved.

### Reducing ledger information

An independent comparison used the original mailbox reader with one and 101 messages, at head and index 4. Each peek made nine ledger information requests among 28 HTTP calls. Disabling property datatypes reduced their combined bytes from 53,127 to 48,402 and from 53,469 to 48,636 respectively. Disabling real-time property details alone left those sizes unchanged. All 72 timed answers matched. Neither switch reduced mean provider CPU for either case. A separate attempt to test pending index work stopped when reopening advanced the index from 4 to 5. Keep the default request on this evidence.

## Two different indexing failures

Seed the first index with an unrelated surviving fact. Insert eight messages in one transaction and remove them in the next. Trigger a second index with a new, unrelated value. Repeat the same reads before the second index, after it and after reopen. Running this against a fresh initial build alone failed to expose the omission.

1. **An event range must include both changes.** The writes imply 16 type events and 48 routing events. An initial predicate-bound scan missed the vanished subjects. A variable predicate followed by a fixed type check in `exists` also returned zero events. A distinct subject subquery and an outer event query, both with exact IRI filters over variable predicates, returned all 64 on disposable Fluree 4.2.4 and 4.2.9 stores. A separate changed-subject query must retain edits to old messages that have no type event in the new interval.
2. **An earlier snapshot must still show the original facts.** An additional fixture included a presence and an address command. At the insertion transaction, the previous saved history and exact-message operations returned all eight messages before indexing. After indexing and after reopen both returned zero with `complete` set. A fixed subject still showed its original field. The snapshot presence count also fell from one to zero. Ordinary Bus writes preserve these immutable facts. This control deliberately removed them. It does not establish a production omission.

In a second snapshot control, six of the eight messages disappeared. After indexing and reopen, Fluree 4.2.9 still showed all eight earlier type assertions. The saved history returned only the two survivors with `complete` set. The exact lookup reported the other six as damaged. Fluree 4.2.4 returned zero rows and reported damage for both operations. Matching every relevant predicate through a variable and filtering its IRI recovered the eight earlier identities, assertion times and bodies in the diagnostic query on both versions. Retrying an empty result or checking only the subject type would have missed the partial answer.

A separate stock Fluree 5.0.2 comparison used the same insert-and-remove fixture at transaction 3. Both saved operations returned eight rows with the index at 2. With the index at 5, both reported a complete empty result before and after reopen. Changing the provider version alone did not repair that fixture.

**Check the transaction on every row.** With 101 messages written together at transaction 4 and the index caught up to head 5, a broader query matched all 20 IDs and bodies on the first page. Only the transaction differed. Using a variable predicate for the ID returned zero for every row. The fixed ID predicate returned 4 throughout. The result would change the ordering and the next cursor. A candidate must reproduce both the earlier view and the indexed head.

A local time expression on the ID pattern, using the [same technique as the receipt](../platforms/fluree.md), restored the correct assertion time. The two versions matched on the indexed head, the earlier page, its continuation and an exact lookup. Separate removal controls checked whole, partial and split insertions before indexing, after indexing and after reopening. Each version passed all three controls with 828 assertions.

**Cost of opening every predicate.** With 10,000 unrelated records, one paired diagnostic on 4.2.9 took 6.18 ms for an earlier page with the original query and 144.15 ms with all predicates variable. Provider CPU went from 4.37 to 141.95 ms. On 4.2.4 the same comparison took 6.90 and 134.97 ms. The single samples identify an expensive plan to investigate. Keep this broad rewrite out of the ordinary read path.

The first failure concerns which events a range returns. The second concerns the provider's reconstruction of an earlier view. Proving the commit identity does not prove that a particular scan returned every fact visible there.

## What stays in Agent Bus

| Read | What Fluree supplies | What the caller still needs |
| --- | --- | --- |
| Reply tree | The property path from the focus and its descendants | Resolve the exact starting subject, report missing parents and bound the tree. |
| Peer activity | Presence and command facts at the selected commit, plus the first direct messages after each join | Reject a damaged earlier command or presence, fold each run of joins and apply the address's activity and mute rules. A latest-row query loses that evidence. |
| Counts and traffic | Distinct matches, filters and group totals | Label predicate-only counts and their units. Counting triples cannot establish that a message body decodes. |
| Ranked search | The selected full-text candidates, with scores | Preserve the first ranking through its expiry. Reindexing can change the scores returned by a new search. |
| Orientation | Current pointers and their immutable revisions at the same selected commit | Corroborate the witness, notification and scope. Preserve useful sections only while the enclosing commit remains valid. |

- A conditional update can succeed without applying a new fact. Check the original reference, ownership and receipt before claiming delivery. A failed verification after dispatch leaves the result uncertain.
- The [saved operations](../architecture/interfaces.md#bus_run_query) define units, order, damage, byte limits and retained rankings. Fluree's [raw query continuation](https://github.com/fluree/db/blob/v4.2.9/docs/query/output-formats.md) can resume a row offset. It does not establish a complete mailbox group, preserve the score order of a particular search or account for the envelope the client actually receives.
- New mail must remain eligible on its next ordinary check. Delaying wake checks to reduce request volume was excluded. A process reusing previously decoded data can miss a removed file or a new write. These changes leave storage and its caches with the stock provider.
- A database result cannot release a native client subscription. [Delivery](../architecture/delivery.md) owns Codex return and Claude hook behavior. Provider CPU, a client's attachment to an original thread and activation of a particular plugin revision require separate evidence.

## Moved into current docs

- [x] The [query contract](../architecture/interfaces.md#bus_run_query) and tool description explain how to continue or restart a saved traversal.
- [x] [Connections](../architecture/connections.md), [messaging](../architecture/messaging.md) and [orientation](../architecture/orientation.md) define the snapshot, delivery and partial result rules.
- [x] [Query guidance](../../plugin/skills/agent-bus/references/queries.md) tells a caller when to discard earlier pages.
- [x] The [Fluree reference](../platforms/fluree.md) and [upgrade register](../platforms/README.md) separate measured behavior from source findings.
- [x] [Deployment checks](../runbooks/deploy-checks.md#query-tools) coordinate a cursor restart with all consumers when changing between releases that issue different cursor versions. No data migration is required.
