# Rex session identity

This page records the native observations behind [local Rex links](../architecture/messaging.md#local-rex-links). See [the version register](README.md) for when to repeat them and [the runbook](../runbooks/rex.md) for operator steps.

## Selecting a session

**Verified on disposable Rex 1.0.1, API revision 31, 2026-12-28.** The [CLI](https://www.superlogical.com/rex/docs/reference/cli) returned the local Unix endpoint in `server status --json` and full `session_id` values in `ls --json`. With `--autostart=false`, a client could not connect after shutdown and no server appeared.

**Documented and verified on the same build.** The [server API](https://www.superlogical.com/rex/docs/reference/api) distinguishes choosing a preferred session from asking for specific attachments. During a single client connection, `server.whoami` identified the local Unix peer, and `server.status` returned the host and current instance. A `session.bootstrap` with one full ID in `attach_session_ids` returned that session and its view even when another session had the same label. There was no selected fallback. A nonexistent ID yielded no matching attachment. The response can also include unrelated sessions.

**Documented and verified on the same build.** Calling [`session.create`](https://www.superlogical.com/rex/docs/reference/api) with an empty object returned a full session ID. The attached view had no windows. The API describes short-term replay for calls with the same idempotency key, principal and method. It specifies no durable recovery period across server restarts.

## Restart and recovery

**Verified on the same disposable build.** After an orderly restart with restoration enabled, the host ID and two full session IDs persisted. The server instance changed. A label or an attached view therefore cannot prove continuity of the original server run.

**Limit of the evidence.** In an interrupted creation trial, an unanswered call left the caller with no durable native ID. A new observation can identify an existing session by ID. The checked interfaces did not establish which earlier request created an arbitrary unlabeled session. The [decision record](../frames/rex-links.md) explains why creation remains separate.

### Repeating a program launch

**Verified on disposable Rex 1.0.1, API revision 31, 2026-12-29.** The caller discarded the successful response to `session.new_window`. An immediate repeat by the same principal with the same request and idempotency key returned the original window and block IDs. The test program recorded only one start.

After an orderly server restart with restoration enabled, the original window and block IDs were still present. No test process was live at the 350 ms check. Repeating the same request with the same key on the new instance created a different window and block and started the program a second time. A restored block alone cannot establish that the program is running.
