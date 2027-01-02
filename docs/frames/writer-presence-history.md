# Spend less time on repeated presence and long mailbox reads

[BUS-236](https://linear.app/mateic/issue/BUS-236) · [BUS-237](https://linear.app/mateic/issue/BUS-237) · 2027-01-02

## Why these two changes

A writer has to recover old mail after a restart while people continue to read and publish. During one restart, ten of forty wake lookups spanning more than 32,000 commits failed in the first ten minutes. The next twenty minutes had no wake failures in 9,252 calls. Repeatedly checking a large roster was expensive even after catch-up. We looked for work that could be removed without lengthening the deadline, carrying a result across a change of owner or delaying short reads.

## Presence

The first native read retains eligible response bytes. A second read at the same verified commit decodes again, then freezes the validated entries if the original response was at most 2 MiB. Subsequent reads at that commit can reuse them. A caller still gets an independent pin, entry list, transition map and command result. Each read checks the current authority. A successor commit can qualify for the existing byte reuse, but never inherits a decoded graph.

Freezing on the first read penalized changing heads. Deferring that cost means exactly two reads still pay to freeze without a third read to benefit. The [presence tests](../../test/native-activity.test.ts) check isolation at the threshold and one byte over it.

| Generated roster, 2,200 rows | Before | With reuse |
| --- | ---: | ---: |
| Mean application CPU per cold read | 26.92 ms | 27.20 ms |
| Mean application CPU per warm read, including a fresh pin | 20.15 ms | 4.79 ms |
| Median elapsed time per warm read | 55.24 ms | 12.12 ms |
| Application CPU for five reads at each successive head | 52.63–75.75 ms | 31.33–32.99 ms |

There were 66 warm observations per implementation in the reported run. One read at each new head had no consistent advantage. After forced collection, the retained representation added about 2.63 MB to the JavaScript heap counter. The separate extra-memory counter rose by about 1.23 MB. The byte threshold limits the input size. Total process memory also includes the decoded objects.

## Mailbox history

For unrestricted history longer than 500 commits, read message encodings, type and route changes together in groups of up to eight 500-commit windows. Keep assertions and retractions. A change late in a different group can invalidate an earlier candidate even if no type changed in the later group. Preserve the reader’s original window boundaries and the [guard on earlier work](guarded-wake-history.md).

Only local response overflow allows a change of plan. Resume separate scans at the first window of the oversized group under the original deadline. Verify earlier candidates through the cut. An HTTP refusal, damaged response, cancellation or timeout cannot advance the mailbox. A smaller intermediary limit can reject a wider response before the reader can apply its own limit. Leave batching disabled on paths without complete, unrestricted history.

### Which ranges benefit

A generated ledger on Fluree 4.2.9 had two searchable fields over 10,000 documents, alternating messages and unrelated updates, and a fully indexed head at transaction 64,516. Both fields returned a scored match before measurement. In a preliminary comparison, we alternated four runs per reader at each depth and checked identical wake results on the same ledger. The table counts history requests only.

| Commits | Requests before → after | Median provider CPU before → after | Median elapsed before → after |
| ---: | ---: | ---: | ---: |
| 500 | 1 → 1 | 67 → 67 ms | 71 → 71 ms |
| 501 | 3 → 1 | 134 → 50 ms | 94 → 54 ms |
| 4,000 | 3 → 1 | 211 → 100 ms | 164 → 117 ms |
| 4,001 | 6 → 2 | 323 → 137 ms | 238 → 152 ms |
| 8,001 | 9 → 3 | 523 → 239 ms | 388 → 269 ms |

We kept the existing short query. It already uses one request. A broader projection sent a 16 KiB unrelated recipient through a path where the ordinary result took two bytes. A grouped alternative excluded that value but saved only 3–6 ms of provider CPU on ranges including indexed data and almost nothing beyond the index. Neither result justifies changing the short reader or its advance guard. Reusing history across readers at the same commit would also rely on [visibility that can change as the index advances](mailbox-index-publication.md).

### Long scans under concurrent reads


We reopened an isolated copy of the same ledger for each run. Its 1,843 background presence records preceded 64,400 commits alternating unrelated writes and messages. Two wake scans started 5 ms apart from positions 91 and 92 at the same cut. Each had two matching messages. We offered 21 short reads on different mailboxes over 3.03 seconds, starting the first wake scan 950 ms into that schedule. The short reads acknowledged real batches in the disposable ledger. A run with one long scan and a run without the short reads isolated the effect of overlap.

We varied the order of the readers. The table reports medians across four runs per reader with both wake scans and two per reader in each control. The short-read p95 is the twentieth fastest of the 21 reads in each run. Wake duration includes the slower scan. Provider CPU covers all concurrent work through completion of the last operation.

| Workload | Long history requests | Wake duration | Short-read p95 | Provider CPU |
| --- | ---: | ---: | ---: | ---: |
| One wake alone | 51 → 17 | 2.49 → 1.87 s | — | 3.32 → 1.62 s |
| One wake plus short reads | 51 → 17 | 2.72 → 1.95 s | 812 → 625 ms | 10.88 → 7.96 s |
| Two wakes plus short reads | 102 → 34 | 2.93 → 2.17 s | 995 → 665 ms | 14.74 → 9.37 s |

With both wakes, bodies grew from 83.81 to 89.89 MiB in total and the largest response grew from 1.78 to 2.79 MiB. We accept that cost because fewer passes over history reduced both CPU and foreground delays. Median peak physical footprint of the provider, sampled about every 17 ms, fell from 1,040 to 904 MiB. After 7.5 seconds idle it measured 821 and 580 MiB respectively. A lone wake left **more** memory after idle, 284 MiB compared with 259 MiB. These are short, local measurements. They cannot establish sustained memory use or delivery latency on a running installation.

All wake results matched for each schedule. All 252 foreground reads returned the expected pair and their receipts, and each mixed run advanced the head by exactly 21 commits. After another message arrived, five readers per run replayed the original batch with the original receipt position and saw only the new message on a fresh peek.

### Failure paths and decision

A combined response over the byte cap can leave a single earlier subject to check across a long sparse range. Scanning that subject once per remaining window would spend the deadline on redundant requests. In the [fallback fixture](../../test/mailbox-history-batch.test.ts), one targeted lookup over 40 windows catches a withdrawal at the final commit and reports damage at the original one. A second local overflow can split that lookup into disjoint windows. An HTTP error ends the read. The same tests cover reappearing subjects, changes across batches and cancellation.

Use both improvements under the existing conditions for reuse and unrestricted history. Keep the single writer, deadlines and client contracts. Check cold catch-up separately from steady traffic after deployment. Revisit eligibility if the roster outgrows the byte limit, or request width if the provider refuses or repeatedly splits wider responses.

## Moved into current docs

- [x] Contract · [Configuration](../architecture/interfaces.md#configuration-and-environment) describes the existing opt-in. Tool inputs and results are unchanged.
- [x] Rule · [Delivery](../architecture/delivery.md#reusing-a-native-mailbox-scan) owns presence reuse. [Messaging](../architecture/messaging.md#reading-message-history) owns history reconstruction.
- [x] Agent guidance · Reading, retrying and acknowledging mail require no new steps.
- [x] Platform · The existing [Fluree history visibility](../platforms/fluree.md#mailbox-history-visibility) conditions still apply.
- [x] Procedure · Follow the [compatible writer rollout](../runbooks/deploy.md#deploy-a-packaged-release). The station and its clients can stay connected.
