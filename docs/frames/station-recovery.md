# Recover a mailbox when its Desktop route disappears

[BUS-200](https://linear.app/mateic/issue/BUS-200) · 31 December 2026.
This closes the first failure left by [fixed station dispatch](station-dispatch.md).
[BUS-203](https://linear.app/mateic/issue/BUS-203) owns the native home that
can still be marked active afterwards.

## Decision

If a writer dies, the authority cannot tell whether its last native command
landed. Withdrawing a route must stop new commands. It must also leave a way
to close the old action. Use the installation's existing journal to identify
it even when the route file has gone away.

The recovery client can list and retire. It receives no queue, grant port or
current assignment. It checks the retained installation, generation, thread,
client and target digest against the original homes. A new assignment cannot
supply a missing identity. A pending record gets the outcome `unknown` only
under exclusive helper lifetime. A previously saved outcome survives another
interruption unchanged. Only closure of the matching action lets the station
remove that record.

## Evidence

| Boundary | Observation |
| --- | --- |
| Real enrollment and SQLite journal, disposable macOS home | Removing the route file left both saved addresses discoverable. Missing evidence refused without creating a fresh marker, journal or lifetime. The Desktop exclusions survived. |
| Two Habitat writer boots and Fluree, instrumented native queue | A replay stayed held while a sibling progressed. A busy helper and wrong key left the guard open. After the authority committed closure, losing the reply and repeating retirement added no write. The old receipt replayed. Both later messages stayed unread. |
| Same two boots with the on-disk journal and a shared lifetime descriptor | A separate disposable run closed and reopened the journal, removed the route file and then lost the reply. Another open recovered the same action. The only queue mutation was the initial add. |
| Four writer deaths with Codex 0.180.0 and a synthetic authority on the private socket | A delayed add, observed add, vanished add and removal each stayed unresolved while a helper held its descriptor. After exit each sent one retirement and started zero helpers during recovery. Queue sizes were one, one, zero and zero. |

## Limit

All four deaths still left native admission closed. An outcome of
`unknown` can mean the input is already in the queue or that nothing
landed. Clearing the active marker on that evidence could duplicate an
accepted input. A new fixed-home decision must preserve the old coverage
and resolve any remaining uncertainty. No installed writer or signed-in
original changed in these checks.

## Moved into current docs

- [x] Recovery calls in [interfaces](../architecture/interfaces.md#private-station-dispatch).
- [x] Mailbox and native obligations in [delivery](../architecture/delivery.md#dispatch-from-a-separate-station).
- [x] No new participant call or skill guidance.
- [x] Existing [Codex queue](../platforms/codex.md#the-shared-queue) assumptions remain.
- [x] Disposable check in [operate](../runbooks/operate.md#run-an-isolated-bus-for-checks).
