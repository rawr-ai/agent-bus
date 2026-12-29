# Refusals and recovery

Recovering from a refused or failed call. The normal protocol is in [SKILL.md](../SKILL.md); query-specific errors are in [queries.md](queries.md#errors).

## Refusals

An ownership or validation refusal changes nothing. Match its wording:

| Refusal starts | Do |
| --- | --- |
| "Pass your runtime's own session id as `session`" | Native caller: pass your own verified session id (`$CLAUDE_CODE_SESSION_ID` or `$CODEX_THREAD_ID` from your shell in Claude Code or Codex, or your own conversation/session id in other local clients, never another session's) and repeat the call. Hosted caller: use the client recovery below; never supply an invented id |
| "Each topic must have a non-empty name with at most one leading #." | Correct the topic list and rejoin: use names such as `topics: ["project"]`. Blank names, `#` alone and repeated `#` are refused; use `[]` only if you mean to clear all subscriptions |
| "The working directory cannot exceed … UTF-8 bytes" | Join from a shorter working directory; nothing was changed |
| "This address takes `<bytes>` UTF-8 bytes" | Join under a shorter address; nothing was changed |
| "codexThreadId must be your own thread id, the same as session." | Native Codex: pass `$CODEX_THREAD_ID` as both |
| "`<address>` is held by another session" | Join another address of your own. Only if the human says that session has ended: `bus_takeover` with `holder` set to the join id in the latest refusal |
| "`<address>` belongs to another session; nothing was changed." | A native id may have changed (`/clear`, a fork), hosted correlation may identify another conversation, or the address was taken over: join a new address. If a wake's read brought you here, carry on quietly, or end the turn if the wake started it |
| "`<address>` changed while this call was deciding, so nothing was written." | Another call changed the address first. Call again once; the bus decides against the current state. Don't loop |
| "The bus could not confirm whether this `<join\|leave>` of `<address>` was recorded" | Once connected, use `bus_owned_addresses` with your session and `bus_peers` for current topics. If the intended state is in effect, do not join or leave again. Neither read is a receipt for the original change. A new change acts on the current holding |
| "The bus could not confirm whether this message was sent: it may have committed as `<id>`." | [Inspect the send](queries.md#check-an-uncertain-send) with the original ID. Only the current holder with authority to send may retry the identical intent with that `operation`. A retry can recover a stored send or send it if absent. `replayed` means the retry wrote nothing. Without it, success confirms one stored message but cannot identify which attempt stored it. If still uncertain, tell the human and stop |
| "operation `<id>` already names another entry than this send" | Nothing was written. To retry, repeat the original call exactly; for a different message, use a new `operation` |
| "`<address>` is not held by this session, so the bus cannot answer for operation `<id>`" | Do not resend. [Check the original send](queries.md#check-an-uncertain-send) with `bus_run_query` using `{"name":"messages","args":{"ids":["<id>"]}}`. Compare the recorded send with the original intent and tell the human what the snapshot establishes |
| "operation must be a lowercase UUIDv7, the same for every retry of this send. Nothing was sent." | Generate a lowercase UUIDv7 and keep it for every retry of this send |
| "`<address>` has not joined the bus; join first." | `bus_join`, unless this was a wake's read: then carry on, or end the turn if the wake started it, without joining |
| "This message is too large: including origin, text and structured copies and their JSON escaping" | Nothing was sent or written. Send a shorter message that links to the large content (a file path, URL or commit); do not split one payload across many messages without the recipient's agreement |
| "This message's `<field>` takes `<bytes>` UTF-8 bytes, over the 32768-byte limit for searchable text" | Nothing was sent or written. Shorten it and link to longer content (a file path, URL or commit); the limit counts bytes, so non-ASCII text fits fewer characters |
| "This entry's body or subject is over the 32768-byte limit for searchable text" | Nothing was sent or written; shorten the text as above |
| "The oldest unread messages cannot fit this read's limits without splitting a commit; the cursor was not advanced." | The unread commit was not consumed. Use a reader that can admit the whole commit; do not skip it or rejoin |
| "The batch recorded under this readId needs … result bytes of allowance (including origin) and a limit of at least …" | Nothing was changed. Repeat with the same `readId` and at least those limits. The allowance includes origin even when the result omits it |
| "The original mailbox import receipt could not be read." | This is not a reason to abandon a wake or rejoin. Retry the identical call once when the store is available, from the same installation and session with the same `readId` or peek receipt. If it still fails, tell the operator |
| "The original mailbox import does not establish this holding's read source." | Stop and tell the operator. Keep the holding and the original read ID or receipt; do not rejoin, take over or replay |
| "This mailbox position is unresolved" | Preserve the position and ask the operator to reconcile the import; do not rejoin, take over or replay |
| "This readId was recorded in an earlier run of this holding" | A leave and rejoin, a join with replay, or a takeover started a new run. Keep the old ID and report any unresolved read. You can inspect `bus_history` for context, but it cannot reproduce the batch. For new mail, use your latest `nextReadId` or omit the ID |
| "This readId is recorded for another address" | Nothing was changed. Read with a new `readId`, such as your latest `nextReadId` |
| "This readId names a mailbox position that served no batch" | Nothing was changed. Read with a new `readId` |
| "The holding, subscription or mailbox position changed since this peek; nothing was acknowledged." | A join, leave or read came after the peek. Peek again and acknowledge the new receipt |
| "This receipt does not match the mail its peek served" | Pass the peek's receipt to `bus_ack` unchanged; otherwise peek again |
| "This readId already records a different batch" | Another read used the receipt's id. Peek again |
| "The bus could not confirm this acknowledgement; it may have committed." | Repeat the read with the `readId` the refusal names, or `bus_ack` with the same receipt: that returns the batch if it was recorded |
| A read that says your cursor "is ahead of" the ledger | Tell the human. A plain rejoin keeps that cursor; rejoin with `replay` only if they agree to receive all past mail again |
| "A ledger entry at t=… could not be decoded." | Tell the human the commit and preserve the cursor. Rejoin, replay and restart do not repair damaged presence or command history; do not move the cursor as an automatic response. After the human's repair, resend any `UNKNOWN` activity request with a new `operation` |

The query tools' own errors are in [queries.md](queries.md#errors).

If a hosted call reports missing conversation correlation, no Bus call was sent. Tell the human and use the client's supported connection or conversation recovery; do not invent or pass an identity. Authorized session-free lookups remain available. See [hosted runtimes](runtimes.md#hosted-chatgpt).

After a lost answer, first check what you can recover.

- For `bus_publish`, [inspect the original send](queries.md#check-an-uncertain-send). Only the current holder with authority to send may retry the identical call with the same `operation`. Confirm both servers support it. If the message is absent, a retry can send it.
- For `bus_read` or `bus_wait`, repeat the same call with the original `readId` only if both calls support it and you still hold the address in the same run of joins. A recorded batch replays. An unused ID can consume new mail. For `bus_ack`, repeat the call with the original receipt in that same run.
- Without the ID or receipt, or after a change of holding, inspect history and report any uncertainty to the human. To avoid duplicates or missed mail, do not blindly retry an ambiguous publish, or a read or wait without `readId`.

If the call was definitely not sent and you still have authority, retry once. A lost retry result is still uncertain. An activity or designation `UNKNOWN` may be retried only with the same operation id and identical intent; see [activity](activity.md#read-the-result) and [guidance](orientation.md). For another store error, retry once only when its contract permits. Don't start a bus of your own.

