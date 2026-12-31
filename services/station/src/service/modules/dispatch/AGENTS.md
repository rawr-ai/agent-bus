# Fixed dispatch

Handle outstanding obligations before new work. Only the live callback
can issue a native change. A recovered journal row can only retire its own
attempt. Treat unknown acceptance, native execution and mailbox receipt as
separate facts.

Keep the executor and its one-use cleanup evidence scoped to the selected
route. The local provider owns queue and journal access. Treat observations
as hints and recheck the exact grant at the point of issue.

Use the fixed-queue cases in `test/codex-home-recovery.test.ts` and the
two-startup case in `test/habitat-mailbox.test.ts`. The repository's root
compiler covers this service.
