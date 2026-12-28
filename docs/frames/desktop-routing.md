# Which Desktop should run a wake?

28 December 2026 · [BUS-74](https://linear.app/mateic/issue/BUS-74). This decision covers two local Desktops with separate Codex homes on one installation. See [delivery](../architecture/delivery.md#the-codex-wake) for the installed behavior.

## Keep one writer and select locally

Both Desktops already use the same Bus writer. The writer can identify the current address holder, the enabled original thread and its unread mail. It still needs a trusted local owner to say which live Desktop can act for that holding. Moving the writer next to the ledger would leave that question unanswered. A faster history query would change how soon the writer reaches the decision.

The [paired scan](wake-evidence.md) is a useful counterexample. Returning a bounded result from near the data reduced the work sent across machines. Here the missing fact belongs to the process that runs the original. Keep the existing placement. Any later change in placement must preserve the authenticated caller's installation independently of the store host.

## Evidence behind the choice

| Observation | Consequence |
| --- | --- |
| At [the reviewed revision](https://github.com/rawr-ai/agent-bus/blob/dac30b72f95ceecd1b8b5026778f75faec598f69/services/bus/src/client.ts#L42-L43), the service supplies one native destination. The [delivery policy](https://github.com/rawr-ai/agent-bus/blob/dac30b72f95ceecd1b8b5026778f75faec598f69/services/bus/src/service/modules/wake/model/policy/codex.ts#L133-L182) also accepts a complete set of assignments. | Connect the local owner at that boundary. Keep membership, unread position, receipts and replay in the service. |
| In two signed-out runs, the fixture supplied a trusted connection and the choice of original writer. Only the selected original received the nudge. Withdrawing its grant before writing prevented the add. | The selector can enforce a choice. The fixture supplied the very fact that a deployed connector must establish. |
| Reattaching a thread inside one process could preserve the apparent match to an earlier join. A different writer could [run an accepted item after owner loss](../platforms/codex.md#who-can-run-pending-input). | A saved join and an idle or loaded observation cannot establish who will execute. A successful queue call proves acceptance only. |

## What the local owner must provide

Associate the current join and complete wake binding with an enrolled home, original thread and live writer. Keep private instance and login details local. Check the association through dispatch. When a connection is lost, withdraw its authority before it can act again. Preserve independent service for the other home. Never infer the destination from a shared URL, a tool argument, a matching thread ID or the absence of another listener.

An item that can outlive its writer requires protection at consumption or exclusion of other executors until settlement. A deliberate, authorized change between enrolled logins in one home may preserve an already accepted input in place. Require the old executor to be excluded, preserve the input identity and obtain fresh mailbox authority. A stale reconnect has no such authorization. Never repost an uncertain input. The two-home check needs no login change.

## Acceptance on the intended clients

Use two fresh, explicitly enabled originals with both applications present and logins fixed. Keep existing manual roles unchanged.

1. Withdraw one attachment after selection and before dispatch. Check that no new input or turn appears, the mail remains unread and the sibling can finish its own work.
2. Authorize the new attachment. Correlate a distinct message on each side with the accepted input, actual executor and completed original turn. Check both sides for crossed or duplicate work. If pending input can survive loss, challenge the old listener after acceptance.
3. Have each original read and repeat the same read ID. Verify one advance and the same batch and receipt on replay. Confirm the Desktop remains usable, the Bus releases any attachment it acquired, and earlier inputs do not run again on restart. Reverse the roles.

This records the decision and the outstanding client proof. It does not enable a second route.

## Moved into current docs

- [x] Contract and tool descriptions stay unchanged. Callers cannot select a home.
- [x] [Delivery](../architecture/delivery.md#the-codex-wake) explains why the route belongs at the installation.
- [x] Agent guidance stays unchanged. Manual access remains available.
- [x] [Codex](../platforms/codex.md#who-can-run-pending-input) and its [findings register](../platforms/README.md#version-sensitive-findings) record the scope of the native controls.
- [x] No new installation or enrollment procedure ships with this decision.
