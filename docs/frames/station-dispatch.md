# How to retire a wake after losing contact

[BUS-197](https://linear.app/mateic/issue/BUS-197) · 31 December 2026.
A delivery check for [one authority and local execution](one-authority.md).

## The decision

Keep the shared decision beside the ledger. Leave each native command on
its own installation. Cross the boundary with permission for a single
change to one original. Preserve address exclusion until that permission
can no longer produce a change. Keep the mailbox position independent.

A helper that already received a command can write after its caller exits.
We delayed two real Codex queue mutations with a disposable database lock.
The parent withdrew the callback and closed its journal. A new process
could open that journal but could not acquire the helper lifetime lock.
After the database lock was released, one add landed and a separate removal
landed. A control that ended the blocked helper saw no add. Both callers
lacked an answer. This rules out using a timeout, a new journal owner or
an empty queue as proof that the original action ended.

## The two surviving records

| Owner | Saved fact | What it permits after a restart |
| --- | --- | --- |
| Authority | One open action key or a unique closed revision for an address | Check exclusion and retire an exact action. A saved key cannot authorize execution. |
| Station | One intent with the original target digest, client and item identity, followed by an outcome | After the old callback and helpers have ended, report the outcome again. Preserve uncertainty in the native journal. |

The authority checks a fresh holding and mailbox at a pinned cut. Its
conditional update compares the predecessor and a unique attempt confirms
which call wrote the open value. An early withdrawal consumes the unchanged
predecessor so a delayed request cannot open afterward. Only the caller that
receives a fresh grant can issue a queue change. A confirmed removal requires
the specific unedited queue item posted during this executor's lifetime.

## Evidence

The checks used Bun 1.5.0, Fluree 4.2.9 and Codex 0.180.0. Each used its own
disposable state. No actual user thread participated.

| Check | Result |
| --- | --- |
| Delayed presence, atomic start and ACK from absence and from an earlier revision | All six unguarded writes could land. Guarded writes failed both during the action and after retirement. The reverse ordering preserved the earlier mailbox change. |
| Two Habitat writer boots, authenticated socket and real ledger with an instrumented queue | A replay that needs no ACK still refused after restart. Another address progressed. A new publication arrived. Loss of the retirement reply led to one repeated retirement and zero additional native writes. The original batch replayed and both later messages remained unread. |
| Native queue, real helper and private socket with a synthetic authority | A timed-out add and removal both landed. The shared lifetime lock prevented premature retirement. A lost grant authorized no native issue. No repeated retirement reposted an input or restored removal rights. |
| Wording update | A new executor could retire the old intent with its saved digest. A changed home generation, damaged enrollment or mismatched target still refused. |
| Size boundary | A multibyte key fit a decision but could not fit its return. The station rejects it before saving intent. The authority also checks before admission. |

Opening and closing a grant adds two transactions. A first implementation
opened even when the native journal already covered the eligible messages.
The station now checks coverage after listing the queue and again with the
grant. Two repeated inspections of a consumed but unread batch left the
ledger head unchanged. Fresh mail led to one new post. The authority obtains
the closed revision with the same mailbox head read it uses for eligibility.
No independent full guard lookup is needed on that decision path.

## Adoption boundary

The installed command leaves dispatch disabled. Retire unguarded writers
and outstanding operations before any activation. The two-boot check retains
the station fixture. It does not establish automatic recovery of a dead
station without a selected route. [BUS-200](https://linear.app/mateic/issue/BUS-200)
owns recovery after withdrawal, and the distinct case of a native home left
active after a crash. [BUS-74](https://linear.app/mateic/issue/BUS-74) still
requires actual execution on both intended signed-in originals. A queue
result or mailbox receipt cannot establish that outcome.

## Moved into current docs

- [x] Private request and return in [interfaces](../architecture/interfaces.md#private-station-dispatch).
- [x] Exclusion in [delivery](../architecture/delivery.md#dispatch-from-a-separate-station) and lifetimes in [topology](../architecture/topology.md#inside-one-machine).
- [x] No agent tool or change to installed guidance.
- [x] Existing native helper constraints remain. The experiments above use the versions stated here.
- [x] Disposable check in [operate](../runbooks/operate.md#run-an-isolated-bus-for-checks).
