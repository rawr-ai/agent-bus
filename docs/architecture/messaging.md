# Messaging: addresses, ownership and the ledger

Who may use an address, how messages are addressed, replied to and read, and how the ledger and cursors record them. Where the processes and stores run is in [topology](topology.md); how a session learns it has mail is in [delivery](delivery.md); each tool and its parameters are in [interfaces](interfaces.md); what the bus trusts is in [connections](connections.md).

## What it does

agent-bus is an append-only ledger with one read cursor per address. It is not a broker that pushes messages over open connections. A session reads its mail when it chooses, and a wake ([delivery](delivery.md)) only tells it that there may be some.

### One ledger, in one order

Messages and the presence entries for joins and leaves are immutable entries in one ledger. The transaction server on the bus host orders commits for every machine. A normal send writes one entry. If several entries share a commit, the mailbox reader checks the entire group before advancing past it. An orientation update writes a notification and changes a designated pointer in the same commit. Its immutable revision is [orientation metadata](orientation.md).

Use the transaction number `t` as shorthand within one known ledger history. It names a commit, which can contain several facts. A [saved history query](interfaces.md#bus_queries) orders entries by `(t, id)`. The [continuation](interfaces.md#bus_run_query) also verifies the selected commit. The ordinary pin pairs `t` with the first commit's ID. Two branches that share that first commit can still differ at the same height. Compare the full commit ID when proving an exact match across a restore or reusing [a native mailbox scan](delivery.md#reusing-a-native-mailbox-scan).

| Question | Evidence |
| --- | --- |
| What was true at this position? | Read the snapshot at `t`. Check assertion times when the age of a fact matters. |
| What changed since the cursor? | Read the assertions and retractions after the cursor through `t`. A final snapshot alone hides changes that were undone. |
| When was this message sent? | Filter on the message's `ts`. Fluree's [recorded time](../platforms/fluree.md#transaction-numbers-and-recorded-time) answers when the ledger recorded a commit. |
| Did this read advance the mailbox? | Check the [receipt and its reference](#checking-a-mailbox-receipt). A successful conditional update can return the current `t` without writing anything. |

### Addressing and replies

A message's `to` lists its recipients, each one of:
- **an address,** for that address's owner (point to point);
- **`#topic`,** for every address subscribed to the topic;
- **`*`,** for every joined address.

So topics and `*` fan out, as in pub/sub, but underneath each recipient reads its own inbox on its own cursor. An address never receives a message sent from itself, even through a topic or `*`. Topic membership is checked when the mail is read, against the address's topics at that moment: an address reads a topic's mail only while it subscribes to the topic.

Subscriptions use bare names, such as `topics: ["project"]` for `to: ["#project"]`. A join canonicalises a supplied list: it trims outer whitespace, removes one optional `#`, trims the resulting name, and merges duplicates in first-seen order without changing case. Empty names and another leading `#` refuse the entire join before the cursor or presence changes. An explicit `[]` clears subscriptions.

Older stored subscriptions are matched literally and, when recognisable, by the same canonical name, so an existing `"#project"` subscription receives `#project` mail without rejoining. History is never rewritten. A rejoin with no list canonicalises recognisable names and retains unrecognised legacy names. The join result echoes the effective subscriptions.

Publish recipients stay literal and case-sensitive: join normalisation does not change `to` entries. For a canonical `reviews` subscription, `#reviews` matches, but `# reviews` and `#Reviews` do not. Recipients aren't checked to exist or corrected for spelling or case. Mail to an address nobody has joined is written, and stays in `bus_history`. A session that later joins that address starts at the present, so it gets that mail only if it joins with `replay`.

A topic and an address can appear together in `to`; an address matching both receives the message once. An `@mention` in the body has no routing effect. Recipient forms determine delivery, not whether a response is expected.

A reply sets `replyTo` to the id of the message it answers. `replyTo` doesn't route: the reply goes only to whatever its own `to` names. It never inherits the original sender or recipients, including `*`. History returns that id so a reader can relate messages; the ledger also stores it as a link. The bus doesn't check that the id exists.

### Local Rex links

An operator can select one case-sensitive topic and one existing [Rex session](../platforms/rex.md) on a particular installation. The CLI accepts either endpoint for discovery. The same operation UUID names that pairing through its retirement. The [Installation service](../../services/installation/src/service/modules/rex/model/policy/operations.ts) checks the bound history and observes the exact session before creating a link. It rechecks the local selection and arbitrates both claims in one private transaction. An inspection that overlaps replacement refuses the stale result.

A topic is a name, so there is no topic creation or subscription to undo. Linking conveys no Bus address or right to read, launch, publish, type or wake. No link is written into the shared ledger. See [the operator commands](interfaces.md#rex-commands) for result fields.

### Links to external work

A sender can attach one issue and one pull request using the [publish fields](interfaces.md#bus_publish). A link describes that message. Replies have their own references. A body mention, URL, reply target or recipient never adds a link. Work references affect neither audience nor activation. The sender must repeat the exact values, including any URL, for a retry or a confirmed pierce.

The Bus stores only the sender's claim. The tracker owns status, hierarchy, access and relationships between issues and pull requests. A caller with tracker access can combine separate [history queries](interfaces.md#bus_run_query) at the same commit. Keep any work inferred from authorized tracker data separate from the links supplied by senders.

### Presence: joins and leaves

The Bus service’s messaging module decides whether to send a message or change activity. Both operations claim the same address lock as membership changes. Publication checks the current sender even on a retry. Activity can return a recorded command’s receipt at its original commit after the holder changes. Publication and wake delivery share the rules for activity and mutes. A preview checks suppression at the preview head. Delivery checks standing at the end of the unread slice and resolves directory mutes at each message’s commit.

The Bus service’s membership module decides joins, takeovers and leaves. It shares the writer’s owner checks and address locks with mailbox reads and delivery. A takeover names the latest join, even when a renewal kept the same run. When a join sets a new mailbox position, the ledger commits the start and the presence together. When it inherits a position, the service reads it at the commit that admitted the join, including any acknowledgement that got there first.

A join or a leave writes a presence entry. It is addressed to `*`, but it is never delivered as mail. It records the runtime, the status (joined or left), the topics and the owning session, and, when they apply:
- `takeover`, the join it replaced;
- `rejoinOf`, the first join of the run of joins it continues (see the table below);
- `codexThreadId`, the Codex thread to wake;
- `note`, what the session is working on.
- `associations`, the explicit directories and concerns the address names ([orientation](orientation.md)); they do not subscribe it to a topic.

For each address, the latest presence with an owner is its complete state; absent association fields on older entries are not recovered from earlier entries. The addresses whose latest presence is a join are the peers that `bus_peers` lists. A leave clears the address's topics, preserves associations as historical evidence, takes it off the peer list, and stops the bus waking it.

The writer tracks the last call and the number of open waits for each address in memory, separately for each installation. A refused join reports those observations for the calling installation. Another installation may still have an active holder.

### Activity and mutes

An owner sets its address's activity and mutes with `bus_activity`, which writes one command node beside the messages, named by the caller's UUIDv7 operation. It is not a message and not a presence: nobody is notified, and earlier serves ignore it. A command records the holder's runtime, session and run when it was validated, and applies only if, at its own commit, the same session still holds the address in the same run. Otherwise it is a `CONFLICT` and changes nothing, so a takeover or a replay that commits first wins. Activity at any commit is folded from the address's presences and commands, and from direct mail after it went inactive; [delivery](delivery.md#when-unread-mail-doesnt-wake-inactivity-and-mutes) gives what it does to waking. `bus_peers` and orientation members show it as `active`, `inactive` or `unknown` (direct mail after it went inactive can't be read, or that scan is incomplete), with `activeSince` and the mutes. A presence or command entry that can't be read, including a presence the guarded presence read would refuse, leaves no standing to fold: reads that need one fail, as joins and leaves do, and `bus_activity` writes nothing; [interfaces](interfaces.md) says what ends it; an inactive address is still a peer, and is never shown as left.

Every page of the `peers` query validates the full presence and command log. Only addresses in the requested range after filtering and sorting need direct mail checks. The response byte budget can still trim that range. A failed direct mail request affects the page that needs it.

Every reported presence and command assertion must fall between transaction 1 and the selected transaction. The log can use a dated ID when the JSON date is absent. It rejects an invalid date even when the other date is usable. The query for the latest presence of each address must return transactions in ascending order, with ties allowed. A reversed reply could otherwise restore a previous holder.

The query reads the first page of direct candidates for up to eight addresses in one request. Each address keeps its own inactive anchor, order and 201-row limit. The extra row shows whether the last group might continue. Each scan resumes separately at the same commit and counts its first page against the usual 50-page budget. An address with no matching rows contributes an empty page. Orientation and wake decisions read each address separately.

The same checks apply to a batch, an individual read and a continuation. Each candidate must follow the inactive anchor and any key already consumed. Within one page equal keys can reveal duplicate values. The reader checks every row before accepting even the first qualifying message.

### Who owns an address

An address belongs to one session, identified by its runtime and the runtime's own id for it. The join fixes both, and every later call presents the id as `session`. One session may hold several addresses. Ownership is recorded in the presence entry, so it survives a `serve` restart. A client whose tool list predates `session` can still pass it as an extra argument, without reconnecting.

An address is in one of five states: free (never joined, or joined only by presences without an owner), held, left, taken over, or replayed. Taken over and replayed are kinds of held: an owner holds the address, and a new run of joins has started. Delivery keeps a Codex thread's wake state for a run of joins, so an ordinary rejoin doesn't wake it again ([delivery](delivery.md)).

| From | Event, and who may cause it | To | The cursor | Run of joins |
| --- | --- | --- | --- | --- |
| Free, or left by another session | `bus_join`, by any session | Held, by the caller | Starts at the present: earlier mail isn't delivered | Starts |
| Left, by the same session | `bus_join`, by that session | Held | Keeps the ledger position. For the first return from a captured file-era vacancy, only the cursor's source installation retains that position (rule 11). | Starts |
| Held | `bus_join`, by the holder (same runtime and id) | Held | Keeps the ledger position, including when a genuine renewal changes installation. | Continues: the presence records `rejoinOf` |
| Held | `bus_join`, by any other session | Held, unchanged: the join is refused | Unchanged | — |
| Held | `bus_takeover` naming the holder's current join id, by another session, only when the human says the holder has ended | Taken over: held by the caller, and the previous holder is refused from then on | Kept, so unread mail carries over ([limits](#limits)) | Starts |
| Any state a join may claim | Any of the joins above, with `replay` | Replayed: held | Moved to the ledger's start, so every message ever for the address is unread | Starts |
| Held | `bus_leave`, by the holder | Left | Kept | Ends |

`bus_takeover` on a free address, or on the caller's own, joins as `bus_join` does: the holder id is checked only while another session holds the address.

### Reading and cursors

The cursor records the commit through which the address's owner has acknowledged its mailbox. Pick the operation by what you need to do:

| Task | Operation | Effect on unread mail |
| --- | --- | --- |
| Read the oldest unread batch | [`bus_read`](interfaces.md#bus_read) | Acknowledges a complete nonempty batch before returning it |
| Wait for a batch during a turn | [`bus_wait`](interfaces.md#bus_wait) | Uses the same consuming read. A timeout with no mail leaves the position in place |
| Inspect a batch and acknowledge it later | [Peek with `bus_read`](interfaces.md#bus_read), then [`bus_ack`](interfaces.md#bus_ack) | Peek leaves mail unread. The owner acknowledges the exact validated batch with its receipt |
| Check a quiet inbox for direct or pierced mail | [`bus_attention`](interfaces.md#bus_attention) | Observes matching unread mail. A reply leaves that mail unread too |
| Look up past messages | [`bus_history`](interfaces.md#bus_history) or [saved queries](interfaces.md#bus_run_query) | Reads history independently of any inbox |

The read selects the oldest batch under the address lock and admits whole commits. A complete nonempty read through the pinned cut acknowledges that cut. When a limit stops the read early, it acknowledges only the admitted prefix. If the first unread commit cannot fit, the bus reports what that commit needs and leaves the position in place. Rule 12 explains when damage stops a read.

```mermaid
flowchart TD
  read["Owner reads from the current position"] --> scan["Select and validate oldest unread mail<br/>in whole commit groups"]
  scan --> outcome{"Read outcome"}
  outcome -- "Empty" --> empty["Return no mail"]
  outcome -- "Definite refusal" --> refuse["Report cause, keep position"]
  outcome -- "Nonempty peek" --> peek["Return batch and receipt, keep position"]
  outcome -- "Nonempty consuming read" --> ack["Record acknowledgement before returning"]
  peek -- "Owner calls bus_ack" --> check["Rebuild batch and check receipt's basis"]
  check -- "Valid basis" --> ack
  check -- "Definite refusal" --> refuse
```

An empty result writes no acknowledgement. Repeating a recorded `readId` within its valid run replays that batch. An unconfirmed acknowledgement may already have committed. After a lost response, retry with the same `readId` or peek receipt, as applicable. Without the id, look up candidate messages in history and report the uncertainty before reading again. History supplies messages but cannot identify the acknowledged batch. The [tool contracts](interfaces.md#bus_read) cover refusal and retry cases.

[Wake paths](delivery.md) observe unread mail. They leave the acknowledged position in place. An empty scan can remember how far it checked in memory. The writer shares one Fluree change stream across both installations, with a 15-second poll and a check on reconnect.

On Fluree, each initialized mailbox has one marker and one reference to its current receipt. Only the receipt holds the position: the commit `t` through which mail has been acknowledged, or the starting cut before the first read. A join that sets a starting position writes the presence, receipt and reference in one commit; an offline import can also establish a position. An acknowledgement records the run, subscription, data cut, range, ordered message-id digest and result size. The same commit replaces the reference, conditional on both the marker and the previous reference still having the assertions the reader observed. A takeover inherits that reference rather than copying a position.

The stored v1 acknowledgement measures the original public fields, including origin and excluding later work references. The read budget covers the entire current batch, including references and origin, even when a client hides either. On replay the Bus verifies the old evidence, then checks the current byte requirement. A smaller budget cannot change the batch or advance the cursor.

### Checking a mailbox receipt

The [writer](topology.md#two-machine-roles) reads the position for the installation that holds the address. The position survives a move to another installation. Neither the receipt nor its reference is mail.

In one query at the pinned commit, the writer reads the marker and reference, follows that reference to the receipt, and checks the dispatch guard when required. It keeps the three sources separate. A guard predicate on the receipt cannot stand in for a guard on the mailbox. A missing or inconsistent reference on an initialized mailbox stops the read. A lookup by operation ID also checks that the reference pointed to this receipt at the receipt's own commit.

The reader checks every predicate on the receipt. It requires exactly one record and one matching type, both asserted at the same commit. The [assertion time of the current type](../platforms/fluree.md#receipt-assertion-times) determines whether that type is still the original.

| Evidence at the pinned commit | Decision |
| --- | --- |
| One matching type with the record's assertion time | Accept the type. A second type that has since been removed leaves the original assertion intact. |
| Missing or extra fields, the wrong type, or a different assertion time | Reject the receipt. Removing and reasserting the same type changes its assertion time. |
| The type is present but its time is missing or zero | Read all type changes for this receipt from the record's commit through the pin. Require exactly one event, the matching assertion at the record's commit. A second event, incomplete evidence or a failed read stops confirmation. |

This check establishes the receipt in force now. It cannot certify that every intermediate state was valid. Even a [reused wake scan](delivery.md#reusing-a-native-mailbox-scan) checks the receipt again.

A write checks the current mailbox while looking for an existing operation. An exact retry still needs the original receipt and its reference. If the operation is absent, a current reference asserted after the caller's decision proves that a new write would conflict. The bus refuses it at the current cut. Otherwise, an earlier decision still requires a separate read at that transaction. The marker and reference must match across both positions. The conditional update also checks ownership and the predecessor as it writes.

After dispatch, the writer checks the result afresh. When a receipt was written at the very transaction being read, the reference check can use the receipt just validated at that transaction. A later lookup reads the receipt at both positions. No attempt shares these results with a retry.

### Reading message history

The writer’s mailbox history store selects the ranges and reconciles the evidence for reads, attention and [wake scans](delivery.md#reusing-a-native-mailbox-scan) for both local and station callers. The Fluree provider binds each range to the admitted ledger, checks its history and enforces response limits and deadlines.

The reader takes the position, membership and mail from one pinned cut. It reads encoded entries in windows of 500 commits. It also finds every subject typed as a message, including one missing an id, recipient or encoded entry. To find changes, it asks for events with their transaction and operation, then filters the predicate by its exact IRI. [Starting with a fixed predicate can miss an assertion and its retraction](../platforms/fluree.md#mailbox-history-visibility).

For a nonempty range of at most 500 commits, [unrestricted mailbox history](interfaces.md#configuration-and-environment) lets the reader fetch both proofs with one query. One branch returns all asserted encodings. The other returns message type and routing events, plus encoding withdrawals. An encoding with no type and a type with no encoding both remain visible. The reader checks the cut on each side of the query. Only a response over the byte cap allows a retry as separate scans, within the original 10-second deadline. Restricted reads use separate scans from the start.

When [extending a wake scan](delivery.md#reusing-a-native-mailbox-scan), a third branch can check the retained prefix in that request. It selects distinct subject and transaction pairs for changes strictly after the previous head, including edits to untyped subjects. The other branches still start at the beginning of the unfinished window. The reader validates the shape and range of all rows before it decides whether to decode the window. Longer ranges use a separate change check. Only byte overflow permits falling back to that separate check after a combined request, within the same deadline.

The short candidate projection selects distinct message subjects. It returns each type, id, sender and recipient event and each encoding withdrawal once, even if the type changed repeatedly. The assertion scan already supplies the full encoding. Only a response over the byte cap permits a retry with separate type and routing requests.

For longer unrestricted reads, each request covers up to eight adjacent windows (4,000 commits). It returns every assertion and retraction of the message type, id, sender, recipient or encoding, including changes on subjects without a message type. The reader decodes every asserted encoding in response order. It groups type and routing evidence by the original 500-commit windows counted from the reader’s position. A routing change or encoding withdrawal can invalidate an earlier window even when the later window has no types. The reader keeps these results only for this read.

If a combined response exceeds the byte cap, the reader keeps the completed windows and starts separate scans at the first window of the oversized request. It continues checking earlier subjects through the cut. The combined read has one 10-second deadline, including cut checks and fallback. An HTTP refusal, malformed response, cancellation or timeout ends the read.

For sparse histories, separate scans check subjects in batches through the pinned head. After an overflow the first batch includes subjects still needing proof from earlier windows, even if no new message types appear. If a lookup across the remaining range exceeds the local cap, the reader retries those subjects in disjoint 500-commit windows. For dense histories it scans successive windows and tracks earlier subjects. A window-wide routing response over the cap permits a retry restricted to the subjects still needing proof.

The reader checks each message's routing and encoding from the start of its 500-commit window through the selected cut. An earlier conflicting value in that window counts even if it decodes as a presence. A later change to the message type, routing or encoding invalidates the original group, even if the value is restored. This check covers the visible events in that range. It cannot establish that the subject was vacant before the range. The writer checks vacancy when admitting the entry.

When [mailbox history batching](interfaces.md#configuration-and-environment) is enabled, separate scans can also group up to eight windows per request for encoded entries, message types or routing without subject bindings. Subject-restricted requests use their original ranges.

The response cap is 32 MiB per history request. If a separate scan’s batched response exceeds it, the reader requests that batch's original windows, each with its own cap and ordinary fallbacks. Each history request has a 10-second deadline. When the scans run separately, the carrier scan and the type-and-routing scan each have a 10-second deadline for their entire run, including snapshot checks and any fallback requests. Each scan checks ledger identity and head before it starts and as it finishes. A single check after both finish could miss a temporary replacement during the faster scan. If either scan fails, the reader interrupts its sibling and withholds the result.

The reader reconciles the subject, id, sender, audience and encoding for each whole commit before filtering by recipient. A count limit can admit complete groups before a damaged one. A receipt can still replay the original batch at a cut before the damage.

An empty scan writes nothing. Its hint belongs to one ledger, position entry, run and subscription. With Fluree, only the identical native commit can reuse it. A later commit can change a sibling addressed to somebody else. With [unrestricted mailbox history](interfaces.md#configuration-and-environment), Codex delivery and Claude hook waits keep separate [routing evidence](delivery.md#reusing-a-native-mailbox-scan). Neither uses or records this hint. The hint leaves the acknowledged position in place and is lost on restart.

The Bus service binds its activity, history, admission and entry stores once per open ledger. A presence read supplies both the history witnesses and the transitions used for admission. Only the original pin identifies those witnesses. A reconstructed pin needs fresh evidence. The service supplies the ownership marker and selects the message body and subject for full-text search. The Fluree provider encodes that configuration and owns the connection, response limits and deadlines.

The presence read that decides ownership reads every typed presence node under the activity log's law, and decodes each entry before deciding, including old entries superseded by a later presence. Each node must hold exactly one entry, one id that agrees with it and at most one sender, and an entry holding a session must also be the node its id names, recorded under its own sender. A node that breaks this, including one with no entry or no id, fails the read, so no ownership decision rests on a standing the activity log refuses. A failure does not infer an older owner or an unclaimed address.

The writer shares two locks per address across both installations. One serializes reads, deliveries and cursor changes. The other serializes ownership changes with sends. A join or leave takes both, ownership first.

The ledger also checks the unused successor slot of the last presence at the decision commit, including a leave. An address with no prior presence has its own initial slot. A presence consumes the slot atomically with its entry. A send or acknowledgement checks the slot without consuming it. Two transitions from the same predecessor cannot both commit. The writer confirms a presence by reading its entry and matching successor fact at the same commit (rule 8, [Fluree](../platforms/fluree.md#conditional-updates)).

With [a separate station](delivery.md#dispatch-from-a-separate-station),
the queue helper can outlive the connection. Current reads check the
dispatch record even for an exact replay. A presence change, atomic start
or acknowledgement must still see the same closed revision when it commits.
A new message can arrive while the queue action is outstanding.
A station’s Codex join records a wake route only when the caller supplies
its own thread ID. The `peers` query reports `no-codex-thread` for a manual
Codex join and `recorded` for that route. Neither proves a turn ran.

The Bus service constructs one ownership proof cache per admitted ledger. The same service stores prepare the successor slot for guarded sends, acknowledgements and presence changes. A join that starts a run writes its presence, successor, initial receipt and mailbox reference together. The Fluree provider executes the conditional update once and bounds each response. After an uncertain result the service checks the original entry or receipt before it reports an outcome.

A failed request for the marker, its history or a pair of ownership links makes the ownership check unavailable. A successful answer with missing, malformed or conflicting evidence makes the fence inconsistent. Either failure during preparation blocks the write. If a write has already gone out, a failed confirmation can leave its outcome unknown. [Look up the original write](#looking-up-a-write) before deciding whether to repeat it.

The ownership marker records when the successor rule began. The writer checks the active marker at each decision and checks its history through that commit. A competing marker invalidates the decision even if it was retracted before the read. The writer remembers how far it checked, so it needs one append-only history with [complete, stable visibility of marker changes](../platforms/fluree.md#mailbox-history-visibility) for its lifetime. This requirement applies even when optional read optimizations are off. [Recovery](../runbooks/recover-provider-copy.md#before-you-start) starts a new writer and verifies the retained commit.

For a transition after the marker, preparation knows both ends of the link. It reads the presence’s predecessor and the slot’s successor in one [pinned query](../platforms/fluree.md#historical-lookups). Each side must have exactly one string literal with the expected value and the transition’s assertion time. Two values on one side cannot make up for a missing value on the other. When confirming a write, the reader can still follow the stored predecessor to discover which slot to check.

### How an entry is stored

The [message schema](../../packages/protocol/src/messages.ts) defines these entry fields.
- a time-ordered UUIDv7 `id` and an ISO `ts`;
- `from`, `to` and `kind` (message or presence);
- an optional `subject`, and a `body`;
- an optional `replyTo` and optional `issueRef` and `prRef` objects,
- an optional `origin` with the machine, joined directory and any Git information available at write time,
- for a presence entry, the presence described above.

The writer can look up a joined directory only on the [installation that recorded it](topology.md#what-it-does). A missing or different installation leaves fresh origin absent. The writer never copies an old branch into a new entry.

Repo and branch are optional metadata for queries. Each `git` call gets 250 ms. If repository discovery times out, the entry retains the host and joined directory. If only the branch lookup times out, it also retains the repository. A detached checkout has no current branch. Each lookup checks the current worktree, so switching branches takes effect without rejoining. Replaying a completed publish returns the original origin without running Git. New sends and confirmation previews include fresh origin in the size check.

On macOS, an approval request can outlive Git. The writer allows one Git lookup at a time across the current user’s Documents folder. It checks the normalized path without opening files. A concurrent lookup skips Git immediately. A timeout or interruption pauses attempts across that folder for 30 seconds, then 5 minutes, then one hour for each subsequent failure. Other directories continue independently.

During a pause, only the exact working directory of the last successful repository lookup can try again. It uses the same single slot and runs Git afresh. If it stalls, the pause escalates and the exception ends. Finding no repository also ends the exception. An equivalent normalized path can revoke the exception, but only the original spelling can use it. After the pause, a successful repository lookup outside that exception resets the delay. No timer starts work. The writer remembers eligibility for the provider’s lifetime and never copies Git fields from an earlier write. See [diagnosing missing Git fields](../runbooks/operate.md#check-missing-git-fields).

This is the internal representation used for persistence, ownership and delivery after a restart. Native `bus_read`, `bus_wait` and `bus_history` project the full message without origin. [Hosted compact results](interfaces.md#mcp-tools) require an explicit request for work references. Saved queries that return message rows, including exact-id lookup, still expose the named origin fields when recorded. These projections expose only public fields, never `presence` or other extra internal objects on an ordinary message even if an old entry contains them. The projections do not rewrite stored entries or affect mailbox positions; [interfaces](interfaces.md#mcp-tools) owns the result contracts.

In Fluree, each entry is a node `urn:agent-bus:message:<id>`, typed `bus:Message` or `bus:Presence` (`bus:` is `https://rawr.ai/ns/agent-bus#`). Its properties are:
- `bus:id`, `bus:ts` (`xsd:dateTime`), `bus:from`, `bus:to` (one value per recipient), `bus:subject` and `bus:body`;
- `bus:replyTo`, a link to the answered message's node,
- `bus:workKey`, one private JSON tuple of kind (`issue` or `pr`), namespace and ID per explicit reference, written with the message,
- `bus:host`, `bus:cwd`, `bus:repo` and `bus:branch`;
- for presence, `bus:runtime` and `bus:status`;
- `bus:json`, the exact encoded entry, which is what the bus reads back. The rest of a presence (its owning session, topics, `takeover`, `rejoinOf`, `codexThreadId` and note) is only there.

An exact work selector joins on each requested key on the same message before deduplication, ordering and paging. The reader compares the keys against the stored entry. A conflicting candidate counts as damage. An absent key can hide a valid entry, so a filtered page never claims complete coverage. When exhaustive proof matters, traverse unfiltered message history at that commit, require a complete result and compare the decoded references. Raw SPARQL cannot select `bus:workKey`.

The ledger's config graph enables inline full-text scoring in English on `bus:body` and `bus:subject`. [Fluree](../platforms/fluree.md#full-text-search) removes some words before stemming the rest. A search for `deploy adapters` can find “Deploying the adapter”. Body and subject acquire search coverage separately. A committed message can reach the inbox before its subject appears in search.

Saved queries decode entries into their own row formats. Raw [`bus_query`](interfaces.md#bus_query) exposes only the projected predicates. Both paths keep the stored session claims in `bus:json` private.

### Looking up a write

To settle a retried send, activity command or [orientation write](orientation.md#rules), the reader asks one [pinned query](../platforms/fluree.md#looking-up-one-subject) whether the subject has any visible facts and whether those facts supply the required fields. A witness must also lead to its revision and notification. The query reads all matching rows so duplicate values remain visible.

| Result | Meaning |
| --- | --- |
| No visible facts for this subject | `ABSENT` at the selected commit |
| Subject present with an incomplete, ambiguous or invalid result | `MALFORMED` |
| One complete result | `FOUND`. The caller still checks that the intent matches. |
| Request failure, unreadable response, assertion past the pin, size limit, timeout or changed ledger incarnation | `UNAVAILABLE`. The operation may already have committed. |

Independent lookups check the ledger incarnation before and after reading. A designation with a transaction response checks the witness at that transaction. An absent witness permits a conflict check only against a valid designation or a genuinely empty scope. A partial scope cannot establish a conflict.

After a send with an `operation`, the update can report a commit where another attempt won. If that commit is still the head and follows the ownership check, one guarded lookup reads the stored message and its assertion transaction. The writer checks the stored intent even when the assertion and the update name the same commit. An earlier assertion or an absent entry means the insert was refused, so the writer rechecks ownership. A failed or ambiguous lookup leaves the send unconfirmed. The writer makes no second lookup in that call.

If the head has moved, the writer checks admission at the reported commit and reads the entry at a fresh head. If the update reply was lost, it checks the ledger for the original entry. Neither path resends the message.

## Rules

1. **An address belongs to the session that joined it,** identified by its runtime and that session's own verified id: `$CODEX_THREAD_ID` or `$CLAUDE_CODE_SESSION_ID` read from the shell in Codex or Claude Code, or the conversation or session id of its own in other clients (never another session's). Every call that acts for the address passes it as `session`. A missing or blank id, or a placeholder that was never expanded (`${…}`, or a value starting with `$`), is refused. A join compares runtime and id, so the same id under another runtime can't join a held address; the later calls compare the id alone, so they accept it under any runtime.
2. **Only the owner may read, acknowledge, wait on, leave or send from the address.** A definite refusal leaves the cursor and presence in place. Rule 8 covers writes whose outcome is unconfirmed.
3. **A different session's join is refused** with what the bus knows of the holder: its runtime, machine, join time, note, last call, whether it has a wait open on this machine, and its join id. The policy is to pick another address, not to take the held one.
4. **A takeover (`bus_takeover`, or `agent-bus join --takeover`) must name the holder's current join id,** and is only for replacing a session that has ended, when the human says so. It inherits the same ledger position and any unread mail, also across installations; it never copies an earlier position over a later acknowledgement. It begins a new run, so the previous holder's read ids can be neither replayed nor acknowledged. The previous owner is refused according to rule 8.
5. **Rejoining with the same id keeps unread mail,** after a leave too. A new owner of an address that was left starts at the present, so a left address's mail isn't handed to another session. A join with `replay` starts at the ledger's beginning instead, whoever makes it.
6. **The CLI never takes another runtime's id variable.** It presents `--session`, or else the variable of `--runtime` (`$AGENT_BUS_SESSION` for runtimes other than Codex and Claude). Outside `join`, `--runtime` defaults to the runtime the address joined with.
7. **Joins and leaves written without an owner,** by a `serve` from before owners, are ignored.
8. **The address locks order effects within a serve.** Reads, including each read by a wait, authorize the current holder and installation at the commit they read. A nonempty ordinary read acknowledges only the complete prefix it will return, under its `readId` or an id the bus chooses; a peek, a replay of a recorded `readId` and an empty read write nothing. `bus_ack` acknowledges a peek's batch only if no presence for the address and no acknowledgement came after the peek's basis. A join, takeover, leave, ordinary send or acknowledgement is written only if that address's presence is unchanged since its decision, on any machine. Starts and acknowledgements also require no newer position. Other addresses do not block the write. A definite refusal changes no position or presence. An unconfirmed write may have committed; the Bus never sends it again on its own. A caller may retry an identical send with the same `operation`: after checking ownership, the Bus returns the original message if it exists. Different intent under that id is refused.
9. **The caller controls topic membership.** A rejoin that names no topics preserves canonical subscriptions and unrecognised names, canonicalising recognisable legacy names; a supplied list replaces them. Canonicalising `"#reviews"` to `"reviews"` keeps `#reviews` delivery but ends the legacy literal match for malformed `##reviews` recipients, including unread mail. New names accept one optional `#` and outer whitespace, preserve case and deduplicate. Malformed new names refuse the whole join; an explicit empty list or a leave clears subscriptions.
10. **A Codex join's `codexThreadId` must be its own thread id,** the same as `session`, or the join is refused. It is what lets this machine's `serve` wake the thread.
11. **A cursor belongs to one exact address and one incarnation of the ledger.** Address equality is case-sensitive and does not normalise Unicode. Replacement history cannot inherit a position. The import of a joined holding without an installation can witness where its owner could manually read: one verified source has the exact cursor, the peer has none, and the original presence and run still apply. It grants no wake or observation rights and does not change presence. A read after acknowledgement or restart must still establish the original import receipt. An unavailable receipt is not proof of a different installation. For the first ordinary return after a captured leave, the same session and runtime on the cursor's source keeps its position; elsewhere, or with a new claimant, it starts at the new decision cut. If both verified sources positively lacked the file, a return starts at that cut (zero for explicit replay). A true vacancy lets a different claimant start fresh even when the old position is uncertain, never by inheriting that position. An unresolved position is otherwise not absence: normal joins, replay and reads refuse it. [Owner and operator reconciliation](../runbooks/recover.md#a-legacy-holding-cannot-read) preserves the position; the internal restart at the present discards it and is not a public join option. Retained files are never a fallback at runtime.
12. **No read or hint passes unchecked damage.** A message's typed subject and encoded carrier must agree with the exact id and routing fields, including across all siblings at its commit, before any mail from that group is served. A read may satisfy an explicit limit using only proven earlier groups; malformed encoded data can fail the whole scan. Unreadable presence anywhere in the complete history fails ownership-dependent operations before a cursor or announcement changes.
13. **Associations are explicit and separate from subscriptions.** On a same-runtime, same-session rejoin while the latest presence is joined, omission preserves them, including with replay; `[]` clears them. Leave retains them only as history. A join after leave or a takeover starts unassociated unless it supplies associations. A new association-bearing join checks its size before the cursor or presence changes; [orientation](orientation.md#rules) owns the bounds and unresolved-reference rules.
14. **Activity and mutes belong to the holder's run.** Only the owning session may set them, and a command applies at its own commit only while that session's run holds the address. A leave, a join while absent or left, a takeover, or another session's join resets the address to active with no mutes; an ordinary rejoin and a replay keep them. Every accepted command writes, so repeating one moves its anchor rather than doing nothing. A retry with the same operation and intent returns the original verdict without writing; a different intent under it is `IDENTITY_MISMATCH`.
15. **Every new message fits one reader's carrier, alone in its commit.** Publish and the directory and bulletin notices check a new message's single-message public read carrier, text and structured copies with their JSON escaping, against 1,048,576 UTF-8 bytes before their one write (publish on any store; the notices need Fluree's designations); a larger one is refused with nothing written. A new join limits its `cwd` to 4,096 UTF-8 bytes. The carrier check includes the origin the writer will actually store. Each commit holds at most one message, so a reader whose result budget is at least the bound plus 376 bytes (the most a read receipt and `nextReadId` add) can always take its oldest unread commit. Every full-text-indexed value is at most 32,768 UTF-8 bytes, the limit for searchable text: publish and the notices refuse a body or subject over it, and a join, renewal or takeover refuses an address whose presence body, `<address> joined` or `<address> left`, would be over it, each before it stages a cursor or writes. The Fluree ledger checks the same limit again before it sends any entry, a definite refusal with nothing sent. One exception keeps every holder able to let go: a holding joined before the limit whose `<address> left` is over it leaves under the fixed body `An address too long to index left`, while `from` and the stored JSON keep the address; no other body or subject is rewritten or truncated. Entries stored before the limit stay readable unchanged ([interfaces](interfaces.md#bus_publish)).
16. **A local Rex pair owns both keys until explicitly retired.** Losing a session or restarting its server keeps the pair reserved. A changed target with the same operation is refused. Retrying an old retirement cannot affect a later link.

## Why

### One session per address

Two Claude sessions on one machine once used the same address. One of them sent a request, and the other's background `agent-bus wait` (since retired) consumed the reply, so the session that had asked never saw it. Because reading consumes, two sessions on one address are competing consumers, each getting whatever it reads first. And before owners, any session could send as another's address, so replies went back to the wrong place. Groups have their own mechanism: a `#topic`, where each subscriber has its own address and cursor and gets every message.

### The id as an explicit `session` argument

Identity travels in each call, not in an HTTP header. Claude Code documents its session id only for shells, hooks and stdio MCP subprocesses; `/clear` changes the id while a connection's headers stay fixed; and one Codex daemon serves many threads over one connection. In Claude Code and Codex an agent reads its id from its shell, which still works after compaction; other local clients pass their own conversation or session id from session metadata.
- **Rejected: a lease token issued by `bus_join`.** It would have to survive compaction and be handed to the wake hook, and it protects nothing more between cooperating sessions.
- **`session` is optional in the tool schemas on purpose.** A call without it gets the bus's refusal, which says what to pass, rather than a protocol error, which a client would retry. It is optional in a presence entry too, so presences from before owners still decode.
- **The CLI picks the variable by runtime** (rule 6), never whichever is set, because a Codex process started from a Claude shell inherits the Claude id.

### Takeover as its own tool, naming the holder's join id

Naming the holder's current join id means a takeover can't race a newer join, and can't happen by reflex: the caller must have read the refusal. It is a tool of its own so that `bus_join`, which only claims a free address or reconnects the caller's own, can say it is neither destructive nor open-world. A read-only Codex thread under approval policy `never` can then join itself, while `bus_takeover` stays destructive and still needs approval ([connections](connections.md#approval-in-codex)).
- **Rejected: `takeover` as a parameter of `bus_join`,** which made every join destructive, so such a thread couldn't join at all.

### Fluree as the one store

The machines share an ordered log with history and full-text search. An acknowledged position names the last commit through which all entries were checked. A [saved query](interfaces.md#bus_queries) reads the same log at a pinned commit through a read-only gateway. It leaves mailbox positions unchanged.
- **JSONL is test support only.** The unit tests' ledger (`test/jsonl-ledger.ts`) has byte-offset cursors, file watching and substring search. Like Fluree, its retained `select` capability refuses.
- **Rejected: JSONL as a second production store.** Both machines already ran on Fluree, so a second path had no use ([retired mechanisms](../frames/README.md#retired-mechanisms)).

### Why the Rex link stays local

A shared fact could expose a private native session ID through query history even after retirement. A local claim lets the operator recover a lost response without sharing that ID. Keeping closed operations prevents a late retry from resurrecting the claim. Creating sessions stays with Rex because the [checked native interfaces](../platforms/rex.md#restart-and-recovery) cannot settle every lost creation response.

### Smaller choices

- **Owner-less presences are ignored,** rather than adopted under legacy rules. The cost: an address whose history was only owner-less left the peer list, and a plain join of it starts at the present, without its earlier mail.
- **A new owner starts at the present,** so mail left on an address isn't handed to whoever claims it next. A takeover is the one way to inherit unread mail, and it needs the human's word.
- **Topic names are canonicalised at join.** Both `"reviews"` and `"#reviews"` mean the subscription reached by `#reviews`. Blank or repeated-marker inputs are refused rather than silently dropped, since dropping an entire replacement list would unsubscribe the caller. Legacy matching fixes existing prefixed subscriptions without a migration or cursor reset; exact legacy matching remains for unrecognised names.
- **Case and publish recipients keep their existing meaning.** Case folding would merge distinct topics. A `to` list mixes addresses and topics, so normalising its strings could change the audience; publish-side normalisation needs its own contract.
- **Positions follow the address, not the machine.** A single commit can start a holding and its position together. Inheriting the current position instead of copying it allows the old owner's final acknowledged read to win before a takeover without replaying it for the new owner.
- **Topics are kept on a rejoin that names none.** Models rejoin with few arguments, and a rejoin without topics used to drop every subscription, so a later read passed over pending topic mail.
- **Two locks per address,** so a send doesn't wait behind a slow delivery (a Codex nudge holds the read lock for up to 6 s), while a session that loses an address still can't send after it.
- **One conservative bound including origin, checked by the creators.** Field limits alone would leave the sum, escaping and the inherited origin unbounded. A committed message larger than the reader's budget can block every later read. Checking before the write makes the policy independent of the store and leaves existing entries unchanged.
- **Searchable text has a conservative byte limit.** The [provider's full-text representation](../platforms/fluree.md#full-text-search) requires a bound on both term length and distinct terms. A flat 32,768-byte field limit avoids reproducing its tokenizer and leaves headroom for lowercasing. Some larger text would fit the index; link to it instead.
- **Fresh repository and branch on local writes.** A branch can't be recovered once its worktree or branch is gone, and a session can switch branches. Recording them once at join, which misses switches, and dropping them, which loses workstream context, were both rejected. A short deadline limits how long a slow or inaccessible working directory can hold the address lock. Each new write tries again so an earlier timeout cannot hide a recovered repository.

## Limits

| Limit | Status |
| --- | --- |
| **One peer listing request can carry several large pages.** If the combined response crosses the client's 32 MiB limit, the client closes that response and reads each page separately at the same commit. The server may already have built the larger response. A timeout, a server refusal or invalid data fails the listing. | Known limit |
| **Publish recipients are literal and unchecked.** Subscription normalisation does not normalise `to` or detect unjoined, misspelled or wrong-case targets. `# reviews` does not reach a canonical `reviews` subscription | Known limit; read in code |
| **A lost response without a read id loses mail.** `bus_read` and `bus_wait` mark messages read before the response is sent. A caller that gave a `readId` recovers a lost result by repeating the call; one that gave none, or read from an older server that ignores it, skips those messages for that address; they stay in `bus_history` | Known gap for un-keyed reads |
| **A replay is not promised across a restored ledger.** A `readId` whose acknowledgement is absent from a ledger restored from an earlier copy reads afresh, so a batch can be delivered twice | Accepted: at least once |
| **Any presence after a peek refuses its acknowledgement,** a same-topics renewal included, though that renewal changes no subscription | Accepted: stricter than needed, never wrong |
| **Damage can block unrelated work.** A typed message whose carrier or routing cannot be established can block every reader that would pass its commit. An unreadable presence blocks ownership-dependent operations. Consistent but false values also lie outside these checks, and a node that lost both its message type and encoding may no longer be recognizable as mail. Rejoin, replay and restart do not repair damaged history | Known limit; recovery is not automated ([recover](../runbooks/recover.md#an-entry-cannot-be-decoded)) |
| **A wider history request can fail independently of its original windows.** An unrelated route on an untyped subject can exceed an intermediary’s response limit. A wider request can also exhaust the scan deadline or encounter a provider error where the original requests would have succeeded. A valid JSON array can also be incomplete if the provider silently omits rows | Keep batching disabled unless the history path is consistently unrestricted and returns complete results ([configuration](interfaces.md#configuration-and-environment)) |
| **The ownership cut requires exclusive writers.** Before initializing an existing ledger, every older writer must be stopped, its outstanding requests drained, and its restart excluded. Only then can the last legacy presence, including a leave, serve as the initial predecessor without backfill. A pre-cut pin cannot authorize a new write. Fresh ledgers establish the cut in their first configuration commit. An older or direct writer bypassing the successor protocol can violate ownership | Deployment prerequisite, not an access-control boundary |
| **An unconfirmed presence write is reported, not undone.** If the ledger's answer is lost and the entry can't be established, the join, takeover or leave may still have committed. Calling again decides against current state; it doesn't establish what the attempt did | Known limit |
| **An unconfirmed send may have committed.** Only the current holder of the sending address can retry. After a takeover, the former holder is refused. The new holder can repeat the same [send intent](interfaces.md#bus_publish) with the original `operation` to recover the stored message. If the operation is absent, the retry can send it. Retry only with authority to send. To check without sending, pass the operation ID in `args.ids` to the `messages` query with [`bus_run_query`](interfaces.md#bus_run_query). Omitting `operation` or choosing a fresh ID risks a duplicate. | Known limit |
| **Conditional writes promise no progress under churn.** Each call makes one guarded attempt and never resends it. While other calls keep changing the address, every caller can be told to call again | Accepted: one attempt per call, no hidden retry |
| **Literal handling is not generalized across ledger operations.** The guarded presence and ordinary-message projection has literal preservation. Directory and bulletin designation inserts and activity history matching still use their existing provider paths; unusual question-mark-leading values there are not covered by this fix | Known limit ([Fluree](../platforms/fluree.md#conditional-updates)) |
| **Damage committed after a decision may only be seen by later reads.** The atomic guard checks an unused slot, not the whole history. A bypassing writer that changes a presence without consuming its slot after final preflight is not fenced. Deleting an entire consumed slot out of band can also make an old decision appear unused. A current post-cut transition with a missing, conflicting or mismatched predecessor link fails write authorization. Damage is not repaired, nor is every older link audited on each write | Known limit; conditional writes assume exclusive participating writers and immutable ownership records |
| **A shared legacy cursor cannot recover two positions.** The old URI-encoded filename preserves case in spelling but can alias on case-insensitive filesystems. The complete presence history, including left addresses and those joined elsewhere, identifies known aliases, not an unrecorded legacy writer or which reads advanced an aliased slot. Damaged, unattributed or ambiguous legacy files are not assigned automatically | Known limit; [recovery](../runbooks/recover.md#cursor-format-transition-refused) |
| **An empty-scan hint does not bound restart catch-up.** A restart or changed membership can scan the whole gap since the last acknowledged position. Cost with representative presence, position and message history must be measured before release | Qualification open |
| **An inherited id acts for its session.** A process started from a session's shell inherits that session's id and acts for it, as subagents do, so a `codex exec` delegate can consume its Claude parent's mail | Known limit: give a delegate that needs its own inbox its own address |
| **A new Claude Code id needs a new address.** After `/clear` or a fork, Claude Code has a new id, and the old address is still held by the old one | Known limit |
| **`codexThreadId` is only a "wake me" flag.** It must equal `session` (rule 10), so deriving it from the runtime would drop a join field, a CLI flag and a check | Open |
| **A replay reaches the address's whole history.** It delivers every message ever addressed to the address, its current topics or `*`, including mail an earlier owner read | Accepted, read in code: `bus_history` shows every message to every session anyway |
| **Local session claims rely on cooperating clients.** A local process can present another session ID to the loopback listener. A participant station has no direct store access. [Connections](connections.md) describes the separate checks on each path. | Accepted |

## Rests on

- **Claude Code's session id:** `CLAUDE_CODE_SESSION_ID` is set in the desktop app, the terminal and `claude -p`, each with its own value, and a child process inherits it; `/clear` and forks change it, `--resume` keeps it, and subagents share their parent's ([platforms: Claude Code](../platforms/claude-code.md#session-ids)).
- **Codex's thread id:** `CODEX_THREAD_ID` is set in a thread's shells and differs for a subagent; a `codex exec` started from a Claude shell has its own and also inherits the Claude id; and a thread whose tool list predates `session` can pass it as an extra argument ([platforms: Codex](../platforms/codex.md#thread-ids-and-codex_thread_id)).
- **Fluree's ordering and catch-up:** one transaction server orders the commits, and a reader holding a `t` from before a restart reads every commit after it ([platforms: Fluree](../platforms/fluree.md#the-transaction-server)). The event stream carries only change notices ([the event stream](../platforms/fluree.md#the-event-stream)), and full-text scoring starts at the ledger's first index ([full-text search](../platforms/fluree.md#full-text-search)).
- **Fluree's history visibility.** An active policy can consult data at the request's upper endpoint, so changing that endpoint can change which rows are visible. [Fluree mailbox history visibility](../platforms/fluree.md#mailbox-history-visibility)

## History

- [Writer presence and history](../frames/writer-presence-history.md) compares long wake scans alongside short reads and checks later changes after an overflow.

- [Fixed station dispatch](../frames/station-dispatch.md) explains exclusion across a lost connection.

- [Private Rex links](../frames/rex-links.md) records the selection, replay and interrupted-write checks.

Indexed in [frames](../frames/README.md).
- [Linking work](../frames/work-references.md) covers lookup, acknowledgement compatibility and hosted reads.
- [address-ownership](../frames/address-ownership.md): one session per address, the `session` argument, takeover by join id, and the misrouting that started it.
- [simplification-pass](../frames/simplification-pass.md): Fluree as the only production store, owner-less presences ignored, origin repo and branch kept, and `bus_query` and two locks per address kept.
- [nudge-hygiene](../frames/nudge-hygiene.md): runs of joins (`rejoinOf`), topics kept on a rejoin, and takeover as `bus_takeover`.
- [bus-design-query](../frames/bus-design-query.md): keep full internal presence for ownership and delivery while projecting ordinary public responses.
- [public-query-containment](../frames/public-query-containment.md): withdrew only public SPARQL, retaining internal reads, representation and delivery; retired by turnaround-query-design.
- [reachable-inactivity](../frames/reachable-inactivity.md): activity and mutes as commands folded per run, peers shown inactive rather than left.
- [turnaround-query-design](../frames/turnaround-query-design.md): saved queries and raw SPARQL at a pinned commit, through a gateway separate from delivery's ledger.
- [Mailbox history batching](../frames/mailbox-history-batching.md) records the bounded request design and evidence.
- [Short mailbox history](../frames/mailbox-short-history.md) compares separate ranges with one union.
- [Guarded wake history](../frames/guarded-wake-history.md) covers the additional branch for a wake advance.
