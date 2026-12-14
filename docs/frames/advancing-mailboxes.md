# Checking a new commit before reusing a mailbox scan

This frame records the narrow case where native Codex delivery may avoid reading old mail again. [Delivery](../architecture/delivery.md) owns the rules. [Mailbox history batching](mailbox-history-batching.md) covers request grouping.

## Decision

A fresh commit can invalidate an old scan even without changing the target's unread ids. A later change to a sibling's audience can damage the whole group. Repeating every historical read for every active address is expensive during unrelated writes. Keep only the routing projection and a conservative bound on all old candidates. Check both against the new cut before acting.

For an acknowledged position P and a complete read through H, let B be the end of the last complete 500-commit window measured from P. Check the old native commit and the current mailbox basis. For a small advance to N, use the unfiltered operation history of id, sender and audience in (H, N]. Any operation on a subject less than or equal to the old maximum makes the bound inconclusive. Use a full scan from P in that case. Compare canonical subject strings exactly. The bound includes every reconciled candidate, including all siblings and the open window.

On success retain the projection through B only. Reread (B, N] with full carrier and type reconciliation. A new valid duplicate of a sealed subject would need a new id and sender assertion on that subject, which the comparison excludes. A type without routing at its own commit cannot borrow an older assertion. A stray operation before that type in the same window still matters, so starting at H could wrongly admit it. Keep the larger of the previous and newly reconciled bounds for the next advance.

An ordinary empty hint contains no such bound. Keep the two paths separate. A carrier borrowed from the presence snapshot proves only its own cut. A proof with that dependency can be used again at the same native commit only. A current receipt, eligibility decision, queue observation and final commit confirmation remain necessary on every pass. No proof survives a restart or advances a receipt.

## Evidence and limits

- [Native delivery](../../test/native-advance.test.ts) exercises two advances, a suppressed message, a tail message, a lower subject and an actual recipient retraction on a disposable ledger. A fresh read refuses the damaged group and leaves the acknowledged position unchanged.
- [History controls](../../test/mailbox-history-batch.test.ts) exercise a highest subject belonging to a different recipient, removal and restoration with no new type, a changed history, early routing, eviction, and refusal before admission. [Native proofs](../../test/mailbox-native-proof.test.ts) cover unconfigured installations.
- A deployment must maintain stable unrestricted visibility and a single authoritative history, draining readers for replacement. The operator must recheck these conditions before enabling the option after a restore. A shared byte cap bounds retained evidence. It does not cap provider allocations or guarantee a wake deadline. Large advances, missing evidence and unfavourably ordered identifiers can still require complete reads.

## Moved into current docs

- [x] Contract in [configuration](../architecture/interfaces.md#configuration-and-environment).
- [x] Runtime rules and limits in [delivery](../architecture/delivery.md) and [messaging](../architecture/messaging.md#reading-and-cursors).
- [x] Agent guidance remains unchanged. [The skill](../../plugin/skills/agent-bus/SKILL.md) covers normal reading and acknowledgement.
- [x] Provider assumptions in [mailbox history visibility](../platforms/fluree.md#mailbox-history-visibility).
- [x] [Deployment](../runbooks/deploy.md) still selects the release and restart. The option defaults off.
