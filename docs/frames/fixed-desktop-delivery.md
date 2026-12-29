# Waking two fixed Desktops

29 December 2026 · [BUS-74](https://linear.app/mateic/issue/BUS-74). This records the implementation of [local Desktop selection](desktop-routing.md) and its disposable qualification. See [delivery](../architecture/delivery.md#codex-threads) for current behavior.

## Decision

Keep one writer and mailbox authority. Assign a native queue locally to a verified original in a fixed home. Stop ends a user's turn. The Bus can leave a notification in that queue without starting or resuming a turn. The sibling can proceed independently. Changing the authorized executor while an item is pending needs separate control over who can take the thread.

The installation supplies a private assignment for an exact join and binding. The writer checks the selected home and asks the local instance manager who holds the original before posting. The queue helper can list and post without taking the thread. The service reserves the address and the original even after the grant disappears. A missing or ambiguous inventory gives no automatic route.

## What ran

Two signed-out Desktop backends used separate empty homes and local model endpoints. A disposable writer and Fluree ledger served both. Each backend joined its own original, obtained its binding and made its own MCP calls. A test holder command matched the original and home to the corresponding backend process. The [native observations](../platforms/codex.md#who-can-run-pending-input) identify the versions and the limits of the Stop control.

| Check | Observed result |
| --- | --- |
| Stop on one side | The sibling completed while the original input waited. Voluntary activity allowed the unchanged item to run. No explicit queue or turn start was used to deliver mail. |
| Stop after pickup | Before the repair, an interrupted nudge without a read could prevent delivery even after owner activity and writer restart. With terminal evidence the spent nudge stayed spent. One new item waited across restart while the sibling advanced. After voluntary activity one turn read both messages and replayed the receipt exactly. |
| Independent delivery | Five queue adds matched five distinct completed turns by original, client message ID and endpoint. Each received its own publication. Repeating the same read ID returned the same batch and receipt positions. |
| Restart and handback | Both originals ran after writer restart. When the first unsubscribed, the second received another message. Both released their locks and their queues were empty. |
| Withdrawal | With one assignment removed, its mail stayed unread while the other completed. Explicit reinstatement delivered the original publication without a resend. A malformed holder reply spent no post. |

These controls do not establish signed-in GUI acceptance or a safe account switch. For promotion, observe the actual installed manager and the two original clients with fixed logins. Require each client's own receipt. Never infer execution from the add response.

## Connected shutdown

With two clients attached, one writer stopped in 10,273 ms. Bun spent 10,196 ms waiting in `server.stop()` with zero pending HTTP requests. A silent TCP connection reproduced the long drain separately. The local listener now uses the native 2 s graceful shutdown option. A repeat with a withdrawal and reinstatement took 69, 83, 2,074 and 57 ms across four stops. The supervised test checks the loaded job's 5 s allowance.

A relay held an actual mailbox update beyond transport shutdown. The caller lost its response. After the update completed, the same read ID recovered the original batch with one append. In a second trial the replacement writer retried first and read a later message before the delayed request arrived. Both receipts remained exact after that late request, with no unread mail. A clean process exit cannot establish whether a remote write committed.

## Moved into current docs

- [x] [Configuration and environment](../architecture/interfaces.md#configuration-and-environment) describes the local records. No caller selects a home.
- [x] [Delivery](../architecture/delivery.md#codex-threads) and [connections](../architecture/connections.md) place authority on the installation.
- [x] Agent behavior stays the same. Only the owner reads or replays mail.
- [x] [Codex](../platforms/codex.md#who-can-run-pending-input) and the [findings register](../platforms/README.md#version-sensitive-findings) identify the version-sensitive evidence.
- [x] [Enrollment](../runbooks/operate.md#enroll-fixed-desktops) and [recovery](../runbooks/recover.md#when-a-fixed-desktop-has-mail) cover operation and refusal.
