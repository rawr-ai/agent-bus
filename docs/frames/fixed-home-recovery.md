# Settle a fixed Desktop after interruption

[BUS-203](https://linear.app/mateic/issue/BUS-203) · 31 December 2026.
This decision follows [retiring a dispatch](station-recovery.md). It covers
a fixed Desktop on the same account after the authority has released the
address. The station remains a qualification path.

## Decision

A helper can successfully add an input and die before the station records
the reply. A second add risks running the same instruction twice. An empty
queue cannot distinguish a failed add from one the Desktop already picked up.

Use the original enrollment and journal. Inspect the interrupted home
without reinstating its route. Bind the decision to the current generation,
cohort and revision. Retire outstanding dispatches first. Refuse a switch
history, missing lifetime witness, conflicting evidence or a possible
removal or resume. Keep both the exclusive installation lifetime and any
configured manager admission until the local transaction commits. A queue
reader inherits both so it cannot outlive their protection.

| Evidence | Local decision |
| --- | --- |
| Confirmed add or no reservation | Close the interrupted lifetime without a helper. Keep all submission bytes. |
| One reserved add with exactly one matching item in a complete listing | Record the queue ID as pending and close the lifetime together. A consumer can pick up that input immediately after the observation. |
| Item absent, edited, duplicated or contradicted | Leave the reservation and exclusion intact. Issue no new command. |
| Journal or admission changed during inspection | Leave the case unresolved. A later attempt must inspect the current state. |

The two service owners read the same records during migration. Their shared
protocol checks record shape, wake coverage and unique queue identity.
The station owns this transition. The writer still owns the account switch
protocol. Neither recovery step grants another post or spends a mail receipt.

## Evidence

- With the journal fixture, an outstanding action and a stale request each
  prevented settlement. After a confirmed add, the submission and Desktop
  exclusions retained their exact bytes. A repeated settlement failed and a
  fresh inspection reported clear.
- A disposable signed-out Codex 0.180.0 reader survived its parent. Both
  lifetime locks blocked competing exclusive access until the reader exited.
  Replaced admission, stale helper identity and a nonzero exit after a list
  reply all refused settlement. A previously confirmed ID needed no helper.
- With Fluree 4.2.9, the private authority and a real disposable Codex queue,
  we killed the writer and withdrew the route. A late item retained its
  original client and queue IDs. After simulated pickup and a dated
  interruption the helper observed a spent wake. Old mail stayed unread.
  Fresh mail caused one new grant and one distinct queue item. The next
  attempt was idle. With the item absent, the original reservation remained
  unresolved and no grant followed.

The queue experiment measured acceptance and recovery. Pickup and the
interruption were supplied by the fixture. Execution by the two signed-in
Desktop originals still needs its own witness.

## Moved into current docs

- [x] Local inspection and settlement in [interfaces](../architecture/interfaces.md#private-station-dispatch).
- [x] Native lifetime after retirement in [delivery](../architecture/delivery.md#dispatch-from-a-separate-station).
- [x] No participant tool or agent guidance change.
- [x] Existing [queue assumptions](../platforms/codex.md#the-shared-queue) remain.
- [x] Fixture and expected outcomes in [operate](../runbooks/operate.md#run-an-isolated-bus-for-checks).
