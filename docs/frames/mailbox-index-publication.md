# Mailbox scans across index publication

21 December 2026. This frame records a limit of reusing mailbox scans and the comparison that kept a proposed reader change out of the release. It covers the Fluree transaction server on a disposable file store. See [delivery](../architecture/delivery.md#reusing-a-native-mailbox-scan) for the current rule.

## Decision

Keep the existing reader. A new reader must agree with a fresh scan when the index changes and still deliver promptly. Combining several lookups saved CPU at equal proof requirements, but checking the uncovered part of the history again made a generated boundary case slower. We have no production frequency for that case.

## What we observed

On Fluree 4.2.9 a generated transaction placed a recipient or type on a subject at transaction 3. The reader started after 3. A healthy message followed at 4. At 503 a transaction wrote the complete target, repeating that earlier fact. The target ended the reader's first 500-commit window. An unrelated marker at 504 advanced the index. A fresh scan at the original commit now saw evidence of damage that the retained scan missed. It also disagreed on the advance. Reopening reproduced the change in visibility in the short version of the test.

A second fixture repeated the encoded message itself. A full rebuild at the same head could remove the redundant assertion from the history range. The earlier assertion still existed outside the range. Both cases deliberately bypassed the Bus check that a new message subject be vacant. Neither establishes a lost delivery from ordinary writes.

A prototype kept only complete windows covered by the observed index. It checked both signs of carrier changes, guarded earlier subjects and reread the open tail. It agreed with fresh scans on the six generated cases. The normal metadata and history requests do not prove which index served each scan. A restore or administrative rebuild still requires retiring retained answers.

## What the work cost

Four generated inboxes had short, empty, long and boundary histories. One had 499 transactions covered. A first read, three advances, two repeated reads during lag, publication at the same commit and a covered repeat gave 32 visits per reader. Each visit acquired its own snapshot. Four orders rotated the readers. Publication was controlled for this comparison.

| Reader | Provider CPU, ms | Client elapsed, ms | History requests |
| --- | ---: | ---: | ---: |
| Released | 118.4 | 118.5 | 38 |
| Combined signed reads with stricter reuse | 167.0 | 193.1 | 45 |
| Same rule with wider transport windows | 116.9 | 158.2 | 28 |
| Same rule with a guarded partial window | 117.0 | 156.6 | 30 |

Times are mean totals for 32 visits, including acquisition. The wider request preserved the original logical boundaries. It saved work on advances but transferred three times as many history bytes as the released reader. Rechecking a repeated cut during lag, and checking again on publication, consumed the time saved. The comparison measured neither a deployed wake nor a Linux memory limit.

In two earlier disposable schedules, only 124 of 10,715 visits could have used the wider request under one estimate of index lag. All 124 required a guard on a closed prefix. None of the wider requests in the measured boundary case used that guard. We cannot use the price of the first crossing to estimate the cost of later crossings.

## Moved into current docs

- [x] Contract and tool descriptions stay unchanged.
- [x] [Delivery](../architecture/delivery.md#limits) records the retained reader's limit. [Topology](../architecture/topology.md#what-it-does) distinguishes installer defaults from a separately managed service.
- [x] Agent guidance stays unchanged. No client action can repair the index.
- [x] [Mailbox history visibility](../platforms/fluree.md#mailbox-history-visibility) and the [findings register](../platforms/README.md#version-sensitive-findings) record the version-sensitive evidence.
- [x] [Operate](../runbooks/operate.md#identify-the-fluree-operator) identifies the service owner and the point at which readers must retire.
