# Find a Rex session from a topic

28 December 2026 · [BUS-9](https://linear.app/mateic/issue/BUS-9). This frame records the decision and qualification for local links to existing sessions. The [operator procedure](../runbooks/rex.md) covers current use.

## What survives an unanswered command

An operator who has a topic or a Rex session needs to find the other end after a terminal closes. A shared ledger entry would expose the association to readers of that history, even after retirement. The Installation service keeps a private SQLite directory instead. A topic can be new. Choosing it does not join a participant, subscribe an address or publish a message.

Enrollment records one existing local server. For a fresh link, Installation verifies the bound history and observes the exact session on that server. The observer has no instruction to start a server, create a session or send input. A fresh server instance can restore the same session ID. In that case inspection keeps the link and reports that availability is unverified.

The operator saves an operation ID before linking. One transaction claims both ends and records the operation. Inspection and replay can recover that decision offline. Retirement names the original operation so a delayed retry cannot retire a later link. Missing or foreign storage stops the command. Only explicit enrollment can initialize the directory.

## What changed during qualification

A writer killed after spilling uncommitted pages left a rollback journal. A read-only SQLite connection then refused the first lookup, precisely when the operator needed to learn the outcome. The provider now opens the existing file with native recovery available. Inspection enables query-only mode and checks statements before preparing them. It can recover committed state without giving the application a write operation.

## Evidence

- The [link tests](../../test/rex-links.test.ts) exercise identity, conflicting claims, replay, retirement, recovery and missing storage.
- On a disposable installation, the source CLI completed 33 calls, including eight expected refusals. Two sessions had the same label. After discarding the successful link output, separate processes found the selected full ID by operation, topic and session. A restart changed availability. With Rex and the ledger unavailable, lookup, replay and retirement made no history requests. The original retirement left a replacement intact.
- A second run extended the same fixture to 51 calls. Starting with an unlinked topic, one operator created a single empty session in Rex, lost the Bus link response and recovered the pair. Starting with an existing session and an unused topic added no native session. Both exact retries preserved the original pairs. A separate lost Rex creation response left one additional session and no link. The operator stopped without retrying.
- Before and after each exercise, the head, commit, joins, mailbox positions, previous acknowledgement, pending message and installation records agreed.
- In two independent process-kill trials, inspection and exact replay each recovered all 601 claims and restored the original database bytes. The trials exercise SQLite rollback after process exit. They give no evidence about a power failure.

Automatic session creation remains separate. A lost response to a native create leaves a different question. A local operation receipt alone cannot establish which session Rex created. This work also leaves native wake, terminal control and shared topic membership unchanged.

## Moved into current docs

- [x] Contract · [Rex commands](../architecture/interfaces.md#rex-commands).
- [x] Rule · [Local Rex links](../architecture/messaging.md#local-rex-links).
- [x] Agent guidance · The commands are for installation operators. Agent tools and mailbox instructions remain unchanged.
- [x] Platform · [Rex session identity](../platforms/rex.md).
- [x] Procedure · [Link a Bus topic to a Rex session](../runbooks/rex.md).
