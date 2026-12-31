# Protect a queue write after its station exits

[BUS-206](https://linear.app/mateic/issue/BUS-206) · 31 December 2026.
This extends the [station dispatch trial](station-dispatch.md) to an
installation using the ordinary Codex home.

## Decision

Use one dispatch executor and one journal format for station queue changes.
Give the default home its own local identity. A fixed Desktop uses the
existing enrollment and generation. Both routes must prove which home the
saved action targeted before they can report that action finished.

A queue helper can outlive its caller. If a replacement released the address
as soon as the old process died, the helper could add an input after someone
else acquired the address. So the child inherits a shared lock. Closing an
uncertain action requires exclusive access to the same lock.

Keep the ordinary listener check. Treating the default home as an enrolled
Desktop would change who can start a listener and which facts survive queue
consumption. Treating the helper as a previously admitted managed sender
would skip the last owner comparison.

## What the checks showed

On macOS with Bun 1.5.0 and disposable Fluree 4.2.9, the two checks cover
different failures.

| Check | Result |
| --- | --- |
| [Supervised helper](../../test/codex-home-recovery.test.ts) and its [fixture](../../test/codex-home-writer.ts) | After the parent died, the helper still held the same lock. Recovery refused to retire the action until the helper exited. One late post occurred. Recovery reported an unknown result once and issued no second post. A replacement home at the same path could not claim the record. |
| Listener comparison and queue replies in that fixture | A different owner prevented a write. A matching add or removal could complete. Silence or a partial response left the result unknown. |
| [Private request across writer replacement](../../test/station-dispatch.ts) | With either route, another address progressed. After a lost retirement response, the original key recovered closure. A queued input prevented another add. Only the station that retained a confirmed post could attempt its exact removal. |

The third check substitutes a queue and uses the actual authority. The
first two substitute Codex and exercise the real provider and process
lifetime. Neither observes a signed-in user turn. A missing queue item
alone cannot prove consumption. The ordinary scheduler and daemon
handback still need integration before cutover.

## Moved into current docs

- [x] [Private dispatch and recovery](../architecture/interfaces.md#private-station-dispatch)
- [x] [Queue ownership](../architecture/delivery.md#dispatch-from-a-separate-station)
- [x] No new agent-facing tool or installed behavior
- [x] No new Codex platform claim
- [x] [Disposable checks](../runbooks/operate.md#run-an-isolated-bus-for-checks)
