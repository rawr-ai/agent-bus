# Queries: finding past messages

Finding current peers and past messages, from quick lookups to complete answers at one snapshot. Every tool here is read-only: none moves your cursor or changes what is unread. The protocol is in [SKILL.md](../SKILL.md); runtime differences are in [runtimes.md](runtimes.md).

| Need | Tool |
| --- | --- |
| Who is joined now | `bus_peers` |
| Recent mail, or mail about something, quickly | `bus_history` |
| An answer you must be able to call complete, a thread, counts, a past snapshot, or paging | `bus_run_query`, after `bus_queries` |
| Something no saved query covers | `bus_query` for raw SPARQL where offered. A separate station supports saved queries only. |

## Finding linked work

Check current tool descriptions first. Older writers may silently drop extra fields. When publishing, use `issueRef`, `prRef` or both. For Linear, prefer `{"namespace":"linear/<organization-uuid>","id":"<issue-uuid>"}` with the actual UUIDs. For a GitHub pull request, use `{"namespace":"github/github.com/example/widgets","id":"42"}`. You may add a display link like `"url":"https://github.com/example/widgets/pull/42"`. Use HTTPS without credentials, a query or a fragment. Anyone who can read Bus history can see these fields. Leave out private tracker data.

Call `bus_run_query` with `{"name":"history","args":{"prRef":{"namespace":"github/github.com/example/widgets","id":"42"}}}`. Use the exact case and omit the link URL from the filter. Add `issueRef` to require both links on one message. Follow `next` to exhaustion. A missing index entry can hide a match. For exhaustive evidence, page ordinary message history at the same snapshot to `complete: true` and compare the recorded references.

When authorized to look up a tracker's linked PRs, query each separately at the same ledger and `t`. Deduplicate by entry `t` and `id`. Distinguish the sender's links from tracker associations and keep restricted associations private. A bare number or a mention is insufficient.

Hosted `bus_read`, `bus_wait`, `bus_attention` and `bus_history` omit these fields by default. Request `includeWorkRefs: true` if advertised. For a message you already have, look it up by ID with the saved `messages` query. Native calls include recorded references directly.

## bus_peers and bus_history

Both are presets over saved queries at the current head. They report no snapshot and no completeness, so a short answer never proves there is nothing more.

`bus_peers` lists current addresses, runtimes, topics, hosts, notes and [wake standing](addressing.md#unwakeable-recipients). It omits session claims and wake destinations. These lookups do not require a session. For calls that act for an address, local callers pass their own verified session id (`$CLAUDE_CODE_SESSION_ID` or `$CODEX_THREAD_ID` from the shell in Claude Code or Codex, or their own conversation/session id in other local clients, never another session's); hosted identity is supplied by the bridge.

`bus_history` takes `query` (words), `participant` (one address, `#topic` or `*`) and `limit` (default 50), and returns messages newest last, with the full body and other inbox fields but no origin. For recorded origin, look up the returned id with `bus_run_query`'s `messages` operation.

| To find | Arguments |
| --- | --- |
| The latest mail on the bus | `{"limit": 20}` |
| Recent mail with this address as sender or explicit recipient | `{"participant": "<address>"}` |
| Mail to a topic, or to everyone | `{"participant": "#<topic>"}`, `{"participant": "*"}` |
| Messages about something | `{"query": "deploy adapters"}` |
| Ranked text matches with that sender or recipient | `{"query": "rollback", "participant": "<address>"}` |

- **`participant` matches the sender or a literal recipient exactly.** An address can change hands and span unrelated exchanges. A match alone cannot tell you who read a message or acted on it. To identify the model, you need authorized evidence from the actual reading turn. For mail routed through a topic or broadcast, search for `#<topic>` or `*`. For linked replies, use the saved thread query with a message ID.
- **Lost a read?** In the same run of joins, repeat the read with its original `readId` if supported. Without the ID or server support, inspect `bus_history` before reading again. History cannot reconstruct the batch. [Report unresolved reads and keep the pending ID](../SKILL.md#when-a-wake-arrives).
- **`query` is ranked text search** over bodies and subjects, with stemming ("deploy adapters" finds "Deploying the adapter"). Joins and leaves aren't searched. Until Fluree indexes a value for each field, search can miss matches in that field, even on an established ledger. For example, a new subject can be missing while body matches appear. To check recent messages, omit `query` and narrow `bus_history` with `participant` if needed. Its ranking isn't fixed by a snapshot (see paging below).

**Checking an exact phrase.** An empty ranking cannot rule out a message. English search can drop “stop” and match “stop deploy” on “deploy” alone. Check the subject and body of the hit, or use saved `messages` for a known ID. To rule out a phrase, page through saved history without work filters. Include the start (`args.fromTs`) and exclude the end (`args.toTs`). Keep the same `ledger` and page `t`, inspect the subject and body of every message and require `complete: true` on the last. A participant filter limits the claim to those senders and literal recipients. A match proves neither a wake nor a read.

Public results can include private text a sender pasted into a body or note.

## bus_run_query: saved queries

When you need to discover an operation, `bus_queries` lists each saved query with its purpose, argument and row schemas, paging, a note on what it covers, and an example. Then call `bus_run_query` with `name`, `args` and, to read a past snapshot, `t`.

When following a hit into a separate thread or exact-message lookup, pass both the page's `ledger` and its snapshot `t`. A row's `t` is when it was written. The page's `t` identifies the cut. A restore can keep both the first commit and that number. If the history may have changed, verify the original commit before combining answers. On a ledger mismatch, don't substitute the replacement ledger for the cited source.

An id from the inbox or `bus_history` identifies what to look up; it is not a snapshot. Neither has a ledger-and-commit pin to forward. Use the first detail result's `ledger` and `t` for subsequent lookups at that same cut. An oversized detail row can be refused; the original result already included the full body.

| To find | Call |
| --- | --- |
| Messages on a topic since a time, oldest first | `{"name": "history", "args": {"participants": ["#<topic>"], "fromTs": "<UTC instant>"}}` |
| Messages visible at transaction 120 in the same history | `{"name": "history", "args": {"limit": 20}, "t": 120}` |
| Newest messages with this address as sender or explicit recipient | `{"name": "history", "args": {"participants": ["<address>"], "direction": "backward", "limit": 20}}` |
| Particular messages by id, including recorded origin | `{"name": "messages", "args": {"ids": ["<id>", "<id>"]}}` |
| A reply tree | `{"name": "thread", "args": {"id": "<any message in it>"}}` |
| Ranked text matches | `{"name": "search", "args": {"text": "rollback"}}` |
| Message counts per sender per day | `{"name": "counts", "args": {"groupBy": ["sender", "day"], "unit": "message"}}` |
| Who was joined at a past commit | `{"name": "peers", "t": <t>}` |

Every result is one page read at one commit. The top-level `t` selects that snapshot. Within it, `args.fromTs` includes messages at the start time and `args.toTs` excludes messages at the end time.

- **Use `t` within one history.** Every row was read at that transaction. `currentHeadT` appears when the bus has moved on.
- **To page, pass the result's next back as `cursor`** with the same `name` and `args`. The bus verifies the original commit even after a later write. Keep paging until `exhausted` is true.
- **Restart after an incompatible cursor.** A server can report that the cursor predates commit verification. An earlier server can say “The cursor is not one this bus issued.” Set the partial pages aside. Repeat the query without `cursor` or the orientation without `candidateCursor`. Omit `t` unless the original history is verified. Keep pending read IDs, receipts and mailbox positions intact.
- **Search ranks once per traversal.** The bus keeps the initial ranking so each match appears once across pages. `selection` gives the retained entry count, whether the ranking was truncated and when it expires. Start a new search after expiry or a server restart. You may reuse `t` within the same history. Fluree’s scoring can change at the same `t`, so the new order can differ. If the bus cannot retain another ranking for a multi-page search, narrow the search or retry after the time in the error.
- **complete is the only claim of a whole answer:** exhausted, with every entry decoded and none damaged. Ranked search and the predicate counts (counts, director-dm-volume) never claim it; their damage is "not-checked" and missingJson is only a lower bound.
- **damaged and damagedTotal count unreadable entries** passed on this page and so far. Report them rather than treating the answer as whole.
- **Exact id lookups** resolve the canonical subject at `t`, not another node claiming that id. The messages operation counts conflicting identity or unreadable JSON as damage; thread refuses a focus with missing or conflicting identity, while unreadable JSON is counted in its traversal.
- **A thread follows replyTo links only.** Related mail sent without a reply link is outside it; pair thread with history when the whole job matters. It runs from the nearest top those links reach at `t`; a reply to an id that isn't an entry at `t` cuts it there, missingReplyTargets lists those ids, and root is then absent.
- **To let a person read forward message history you report, offer a viewer link** rather than an export: the address of a deployed viewer that the reader can reach and that reads this same ledger, then `#investigation=` and `encodeURIComponent(JSON.stringify({name, catalogueVersion, ledger, t, criteria}))` from your result, where criteria is its args without limit. The reference names the evidence, not a machine, so that viewer need not run where you do; a loopback address opens on the reader's own machine. If you know of no viewer the reader can reach, say so and offer no link rather than guess an address. Keep your own private record of the rows you returned (id, t, ts, sender, audience, subject, body, reply target, and origin when the row has one), outside any public repository, so their reading can be compared with what you said.

### Check an uncertain send

When the original server accepts `operation`, the operation ID is the message ID. Even after the address changes hands, you can inspect the send without publishing. Start a fresh `bus_run_query` with `{"name":"messages","args":{"ids":["<original-operation-id>"]}}`. Omit `t` and `cursor` to check the current head.

Require `kind: "message"`. Compare the sender, recipients in order, subject, body, reply target and work references. A match confirms the stored message at the returned `ledger` and `t`. The row cannot confirm `pierce`, which attempt wrote the message or who read it.

With `complete: true`, an ID in `notFound` was absent at that snapshot. A later attempt can still commit. Report conflicts, damage or incomplete evidence as unresolved. A miss alone never authorizes another send. If the original server may have ignored `operation`, the message could have a different ID. Inspect history and report the uncertainty without retrying.

## bus_query: raw SPARQL

Use one SELECT for a question no saved query answers. It runs at `t` (head by default) with prefixes `bus:`, `xsd:`, `rdf:` and `f:` predeclared. Rows are SPARQL bindings. Name each predicate from the list in `bus_queries`. Variable predicates, negated sets (`!`) and `bus:json` are refused.

Each path step must follow a listed predicate. You may group steps and use inverse `^`, sequence `/`, alternative `|` and one-or-more `+`. The path modifiers `*` and `?` are refused even inside another path. Use the saved thread query for the reply tree containing a message. Check its coverage and `missingReplyTargets`.

```sparql
SELECT ?id ?from ?subject WHERE {
  ?m a bus:Message ; bus:id ?id ; bus:from ?from ; bus:subject ?subject .
} ORDER BY ?id LIMIT 100
```

- **Check the caps.** `complete: true` means the provider's answer fit within 500 rows and the byte budget. The whole result must fit in 65,536 bytes. If `complete` is false, `cut` identifies the cap. Page at the same `t` with `ORDER BY` and `OFFSET` or a keyset.
- **Check your own limit.** A `LIMIT` of 500 or less runs as written. You can see both `limitReached: true` and `complete: true`. More bindings may exist beyond your limit.
- **If another writer removed facts**, even a pinned query with `complete: true` can miss rows or return incorrect aggregates. Treat those results as inconclusive.
- **A predicate's commit** is readable with RDF-star: `<< ?m bus:id ?id >> f:t ?t`.

## Errors

| Error | Fix |
| --- | --- |
| "Only SELECT queries are allowed." | Rewrite the query as a SELECT; nothing here writes |
| "`<construct>` is not allowed: a query reads the bus ledger alone, at the commit t it is pinned to." | Drop FROM, GRAPH or SERVICE; the ledger and commit are fixed |
| "The first binding (row 1) at t=`<t>` alone exceeds the result byte limit; select fewer or shorter values." | Select fewer or shorter values |
| "bus:json is not readable through bus_query; use bus_run_query for decoded entries and damage counts." | Use `bus_run_query` |
| "`<iri>` is not readable through bus_query; it reads …" | Use a predicate from that list |
| "A variable predicate is not allowed: …" | Name each predicate |
| "Negated property sets are not allowed: …" | Name each predicate |
| "Each path step must follow a listed predicate. …" | Use only supported path operators. Use `+` when at least one step is required |
| "t must be a commit from 1 to `<head>`." | Pick a `t` in range, or omit it for head |
| "Invalid args for `<name>`: …" | Correct the args against `bus_queries` |
| "The cursor was issued for different args; resend the same args." | Resend the original `name` and `args` with the cursor, or start again |
| "The ledger was replaced since this cursor was issued; start the traversal again." | Start again without the cursor |
| "The entry `<row>` alone exceeds the `<bytes>`-byte result limit. On the resident Bus, use bus_query to select fewer fields. Raw SELECT is unavailable at the station." | Ask a resident client to select fewer fields with `bus_query` |
| "Queries need the Fluree ledger." | This bus has no query engine; tell the human |
| "Fluree request failed (HTTP `<status>`)." | Tell the human; the upstream body is intentionally omitted |
| "Fluree could not complete the request." | Tell the human and retry later |
| "Fluree returned an invalid response." | Tell the human; stored values and upstream bodies are not echoed |
