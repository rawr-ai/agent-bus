# Sharing a verified wake scan

This frame records the extension of [guarded mailbox reads](advancing-mailboxes.md) to Claude hook waits and the ordering check for a partially open window. [Delivery](../architecture/delivery.md#reusing-a-native-mailbox-scan) owns the current rules.

## Decision

For unrestricted mailbox history, use the same guarded routing reader under the address lock for both native wake paths. Keep the ordinary reader for owner reads and for Claude waits without this setting. An empty hint cannot rule out a later route edit. Starting a full scan after every unrelated acknowledgement, however, makes an empty inbox with a distant receipt expensive to watch.

The reader already retains routing for all unread and eligible ids needed by the wake mark. A hook still discovers its addresses and rechecks the current local join under lock. Its mark belongs to the join, even when a routing proof survives renewal in the same run. A failed confirmation skips the address without changing its mark. The proof and wake mark leave the durable position alone.

Use the maximum typed subject of the complete windows that can be skipped. The reader replays the whole open window, so an id sorting below a recent message there can still take that path. Once the window closes, its highest typed subject must protect every sibling on the next advance.

When several native readers need the same presence response, let the first finish validation before the others look for retained bytes. A single queue across commits would block newer work. A queue per commit can still serialize independent confirmations and retries after a newer response takes the slot. Instead each caller waits at most once on a completion signal, within its original deadline. The signal carries no data.

## Evidence and limits

- [The native advance fixture](../../test/native-advance.test.ts) exercises an empty Claude wait, an unrelated advance, direct mail, a failed commit check, retry, repeat suppression and a fresh wake. It inspects the actual read ranges and the unchanged receipt.
- [The history fixture](../../test/mailbox-history-batch.test.ts) admits a late id within a window, then retracts a sibling route after that window closes. A full read and the guarded path both refuse the original damaged group.
- [The presence fixture](../../test/native-activity.test.ts) holds the first fetch while two callers arrive. One retained response serves three independently confirmed cuts. It also checks cancellation, concurrent warm confirmations and overlapping commits. The two displaced readers can finish without overwriting the newer response.
- A missing commit identity, an evicted proof or an inconclusive order check can still require a full scan. Several cold readers can run at once. Fewer bytes per advance do not establish a bound on provider memory.

## Moved into current docs

- [x] The [configuration contract](../architecture/interfaces.md#configuration-and-environment) covers both native readers.
- [x] [Delivery](../architecture/delivery.md#reusing-a-native-mailbox-scan) and [messaging](../architecture/messaging.md#reading-and-cursors) distinguish retained routing, ownership and empty hints.
- [x] The agent [skill](../../plugin/skills/agent-bus/SKILL.md) needs no change to reading or acknowledgement.
- [x] The existing [Fluree visibility requirements](../platforms/fluree.md#mailbox-history-visibility) still apply.
- [x] The [deployment procedure](../runbooks/deploy.md) and default settings are unchanged.
