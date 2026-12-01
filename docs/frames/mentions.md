# Frame: mentions

This frame designs mentions as a general Agent Bus capability. A sender mentions a subscribed peer in an ordinary topic post; that post alone becomes eligible to wake the peer where its runtime has a wake; its activity, mutes and subscriptions do not change, and mentions-only subscribers stay quiet for routine traffic. Current behaviour stays in [messaging](../architecture/messaging.md) and [delivery](../architecture/delivery.md) until this ships.

Status: proposed design, 2026-11-28. Not accepted or implemented. DRA: Claude lead. Folded in: two challenge reviews, four Codex root points, root's Codex reviews of f8e58c5 (A-F) and corrections, the Gemini review, the owner clarification and two pierce verifier passes. Evidence: code and doc reads at main `01ea74d` and the DRA's read-only aggregate counts on the live ledger; the design lanes did not contact the live Bus.

**Reviews.** Gemini (`gemini-4-carbon-high`): 14 findings, C3 rejected (replay binds the whole intent, test/publish-operation.test.ts:238-271), none critical or high after code checks; its material points are open decision 6 and decision 4. The pierce verifiers confirmed the mechanism and corrected the non-subscriber limit, the DND analogy, A2's active variant, `pierce: "all"` labels, mixed mentions, an admission race, slice 0 on old serves and the missing opt-out.

## Owner brief

Matei's brief, relayed 2026-11-28:
- A mention is a general capability for peers on any topic, not an Opa workflow.
- The sender mentions a peer in the published message instead of separately adding that peer to the post.
- A peer can stay subscribed, keep the topic's context and not be notified or activated by routine traffic.
- A mentioned peer gets a direct, actionable signal for that post, and a wake where supported; the post stays in the topic; unmentioned quiet peers stay quiet, like Slack's mentions-only.
- Attention, not access control; no particular UI.

**Owner clarification (settled).** A mention makes that one post eligible for a wake where supported. Receiving it must not set an inactive peer active, unmute or subscribe it, or make later routine traffic on that or another topic newly wake it. Ordinary direct mail and an explicit preference change keep their meaning. A direct-address route is acceptable only if it behaves this way; a literal `to` entry does not.

Acceptance example (#opa-managers): a normal post notifies no quiet peer; a mention notifies only that peer, without subscribing or reactivating it; recipients are previewed; replies are deliberate.

## What exists today

**Attention, not read access.** Every peer can read public mail through history and search (docs/architecture/connections.md:91, 94-95); nothing here changes access.

**Two routes pass quiet settings.** Delivery is once per message, to `*`, the address or a subscribed topic (`isFor`, src/domain.ts:203-209). Wake eligibility admits, before any activity or mute test, an address in `to` or in the stored `pierce` set (`eligibleOf`, src/Bus.ts:1103-1135, 1106-1107, 1119-1131). Only `to` reactivates: `qualifies` reads `to` alone (src/domain.ts:493-495) and the activity scan reads only the indexed `bus:to` (src/activity-read.ts:222-262). Pierce never routes (src/domain.ts:99-104); a named pierce names only joined peers the audience reaches at admission, else nothing is written (src/Bus.ts:1288, 1302-1311; test/activity.test.ts:425-434); `to` members are dropped, so direct wins (src/Bus.ts:637-638; test/activity.test.ts:155-165). `pierce: "all"` stores, as the same array, only members suppressed at the head, after a confirm digest (src/Bus.ts:1290-1301). A named pierce leaves an inactive recipient inactive (test/activity.test.ts:341-355). Pierce, mutes and activity arrived together (88b0f87); operation retry identity later (6785ede).

**Every wake path applies that law.** Claude's `bus_wake` (src/Bus.ts:2257-2290, into `deliver`, :1963-1993), the Codex deliverer (src/codex.ts:736) and `bus_observe_wake` (src/Bus.ts:1837-1838), used by hosted Events (src/private-web/peer.ts:134-140; src/private-web/events.ts:119, 217, 337-348), all use `eligibleOf`. A ring needs eligible mail not yet rung for, or a read since (`cover`, src/Bus.ts:306-327); Codex re-nudges unread eligible mail (src/codex.ts:681-697); `bus_read` and `bus_wait` apply no law (delivery.md:274).

**Readers cannot see pierce.** Inbox and history rows omit it (src/mcp-tools.ts:73-86); history participants are `bus:from` and `bus:to` (src/catalogue.ts:915-919); the `wake` notice covers `to` only (src/domain.ts:284-305). The CLI `publish` has no `--pierce` (src/bin.ts:388-427); the hosted wire keeps it (src/private-web/peer.ts:22). Guidance frames pierce as a rare override: "Use it only when the message can't wait" (plugin/skills/agent-bus/references/activity.md:45; the tool text, src/mcp-tools.ts:466-470).

**Mentions-only is subscribe plus topic mute** (src/Bus.ts:1980-1993): two calls, a wake possible between; each `mutes` value replaces the set (docs/frames/reachable-inactivity.md:67); a new session, takeover or join after leave clears it (src/domain.ts:449-457). One cursor, whole commits oldest first (src/mailbox-read.ts:102-156), so a muted backlog delays the actionable post.

**No preview:** a publish returns `{id, ts}` and the `wake` notice. Humans get no wake and no CLI read or ack. **Addresses are free strings** (`Address`, src/mcp-tools.ts:366-369): `@sam` can be joined today.

## Discovery

**Friction, ranked:** case-sensitive addresses; stale identity after `/clear`; no preview; replies restating audiences; the body-naming cue (src/mcp-tools.ts:444, 454); CLI `#`/`*` hazards; inert body `@name`; fragile mentions-only; `to` reactivates.

**Measurements** (DRA, read-only, body-free): of 698 topic posts, 376 (54%) also name a direct address; of 354 replies to topic posts, 99 (28%) keep the topic (routing, not intent); three body `@address` mentions; no `@` or `role/` addresses. 67.97% of replies to multi-recipient parents omit a parent recipient (docs/frames/bus-design-pilots.md:55).

**Prior art.** Chat and email separate delivery from notification; only GitHub subscribes on mention. Composers resolve mentions to stable identities; Matrix dropped body-matched notification; Slack's mentions view separates channel-wide overrides; replies do not inherit mentions. Chat DND suppresses even mentions; here a mention wakes through inactivity for that one post, and only the inactive setting survives. Inboxes have per-item Done; IMAP `\Answered` and JMAP `$answered` precede `replied`.

## Options compared

| Criterion | D1 literal `to` plus mute | D2 `mentions` field | D3 `Presence.quiet` | D4 body mentions | R recommended |
| --- | --- | --- | --- | --- | --- |
| Owner rule (no reactivation) | Fails (`qualifies`) | Only where every serve upgrades | Quiet storage only | As compiled | Met for subscribers |
| Sender friction | Literal address | Extra field | Unchanged | Lowest | `@name` compiled by the client |
| Quiet setting | Two calls | Unchanged | Survives `bus_activity` | Unchanged | One join, one commit |
| Stored shape | None | New field | New presence field | None | None: existing `pierce` |
| Mixed versions | Same everywhere | Old serves drop or misread it | Reader-first; no rollback | Old senders ignore tokens | Same on every serve since 88b0f87 |

## Recommendation and contract

Recommend R: a mention is a topic (or `*`) post whose `pierce` and body name the subscriber. Nothing resolves inside `bus_publish`; no field and no wake or activity rule changes. **Slice 0:** guidance, hand-composed, serves since 6785ede. **Slice 1, sender:** `bus_resolve`, the echo, CLI flags, the `@` refusal; meets the example with today's mute recipe (A0, A2). **Slice 2, recipient:** one-commit mentions-only, one mentions view. **Slice 3:** replies, a safely clearing human view, `replied`.

### 1. Mention

**Stored label.** Message M is a mention of P when M is not from P, M's stored `pierce` names P, and M's body names P as `@<address>` or `@<name>` (`<name>` is the part after the first `/`), bounded by whitespace, punctuation or the text's ends. It reads only stored fields, so it is the same on every serve and for entries stored before this ships. **Delivered mention:** additionally `isFor(M, P)` at P's read, through a topic or `*`; the mailbox applies it (src/mailbox-read.ts:74-75), so after an unsubscribe the label stays and the delivery goes.

The pierce is the route: eligible despite mutes or inactivity, never reactivating. The body name is the label P sees in `bus_read`, which omits pierce; body and subject never route or notify alone. A mention never subscribes, unmutes or reactivates P, or routes a reply.

The label proves "pierced and body-named", not personal intent. A `pierce: "all"` override whose body names a stored member in passing ("as @x reported, everyone stop") is a mention for x; so are named pierces stored before this ships whose body names the recipient. Not mentions: a pierce whose body does not name P (an override); a literal address in `to` (ordinary direct mail that reactivates, unchanged for every stored topic-plus-address post).

### 2. Resolve, compile, echo (slice 1)

**`bus_resolve {from, to, body?}`** is read-only; `@`-leading entries are tokens. `RESOLVED` returns `to` (tokens removed, order and duplicates kept), `pierce` (sorted, once each, as stored), `operation` (server-minted UUIDv7, as `nextReadId`, src/Bus.ts:998), `tokens` (address, name, holder), `preview`, warnings and `cut`; with `body`, an unnamed mention warns `unnamed` (it would be a `pierce` item). `UNRESOLVED` gives each non-clean token's class and full `@address` candidates.

**Grammar.** `@<address>` or `@<name>` against joined presences. Clean: one match, reached at the cut by a topic or `*` in the compiled `to` (`isFor`, sender excluded). Blocking: ambiguous (two or more matches, an address that is another's name included: `sam`, `codex/sam`); namesake (a left presence holds that name); unknown (case and NFKC suggestions); left; self; group; not-individual; **not-subscribed** (one match nothing in `to` reaches). Namesake and left apply only to name matches: `@claude/sam` with `codex/sam` left is clean. A held `@`-leading address is reported reserved, never blocking; an NFKC case-fold twin warns `confusable`. A token for a literal `to` entry warns `already-direct` and adds no pierce (direct wins, reachable-inactivity.md:113). At most 16 tokens; `@here`, `@all`, `@channel` are refused, pointing to `*` and `pierce: "all"`.

**Non-subscribers.** `not-subscribed` says: "<peer> is not subscribed to #topic, so a mention cannot reach it on this post alone. Options: send direct mail (`--direct <peer>`: reactivates it if inactive), add a topic it follows (when the resolver sees one: that topic's subscribers receive the post too), or ask it to follow #topic with mentions only." Nothing falls back silently: one gesture would carry two wake laws, chosen by a subscription the sender cannot see change. Mixed subscribed and unsubscribed mentions are refused whole, nothing written (src/Bus.ts:1302-1309); with `--direct` for the unsubscribed one, the others stay pierced. Limits: section 7.

**Body name.** The CLI refuses a mention the body does not name, nothing sent, and never edits the body, so retries stay byte-identical; `bus_publish` does not check a label.

**Preview.** "will mention <peer> on #topic: eligible to wake for this post only; activity, mutes and topics unchanged"; direct mail: "will address <peer> directly", plus "reactivates <peer>" when predicted true or unknown. Never "via" or "stored"; after a receipt only "stored; wake not confirmed", optionally with a known standing. `detail` adds per-recipient standing, activity, quiet topics and per-topic counts. Zero-subscriber topics and case variants warn. Concern and directory mutes depend on the designation at a commit: eligibility at the cut, or `eligible: unknown`. A `successor` hint is advisory, never for interactive or hosted presences.

**A separate tool,** because `bus_publish` is not Strict (src/mcp-tools.ts:443-486): an old serve strips an unknown flag and sends, but refuses an unknown tool.

**Server rule: new serves refuse `@`-leading `to` entries and join addresses,** writing nothing, pointing to `bus_resolve`: publish after the stored-entry lookup (src/Bus.ts:1272-1277, 1286), so stored entries replay; join and takeover beside unjoinable (src/Bus.ts:849). Leave and `bus_activity` on a held `@` address stay allowed (src/Bus.ts:1002-1005).

**Client contract.**
- Compile once: publish the returned `to`, `pierce` and `operation` with the same body, and reuse all of them on every retry; re-resolving mints a new operation. A stored send replays only on the whole intent, pierce set as stored included (`isThisSend`, src/Bus.ts:1210-1228); else `IDENTITY_MISMATCH`, nothing written. No operation, no safe retry (src/mcp-tools.ts:480-484).
- `pierce: "all"` (through its confirm step) with body names labels only members suppressed at the head; a body-named peer outside that set gets no label, item or echo, its wake only predicted. A guaranteed mention uses a named pierce.
- Never send an `@`-leading entry to `bus_publish`; without `bus_resolve`, compose topic, pierce and body name by hand (slice 0).
- **Audience changes refuse, never reroute.** Admission reads the pierce audience again (src/Bus.ts:1288): a mentioned peer no longer reached refuses the send, nothing written by this attempt (src/Bus.ts:1302-1309). The client reports "not sent: <peer> is no longer reached by #topic" and never moves it into `to`. After a commit the stored-entry lookup runs first, so an identical retry replays whatever the subscription now is; nothing duplicates. Today's "Nothing was sent" also shows on a retry; slice 1 words it like the ownership refusal under an operation (src/Bus.ts:1162-1166).
- **The audience check is not fenced** (admit fences only the sender, src/Ledger.ts:200-207): a peer unsubscribing before the commit leaves a stored pierce outside the audience; the mailbox drops it (src/mailbox-read.ts:74-75), no delivery, wake, reroute or duplicate; the echo may still list it.
- A result with an id is sent (a not-joined notice is not a refusal); never resend.
- `IDENTITY_MISMATCH` means an entry exists under that id, not that this request was sent. Today's "use a new operation for a new message" (src/Bus.ts:1201-1205) invites a duplicate; slice 1 names the stored entry; a new send is a new decision with a fresh resolve. Old serves: `bus_run_query messages {ids: [operation]}` (src/mcp-tools.ts:569).
- **CLI:** `agent-bus publish --to '#opa-managers' --mention example-reviewer --body "@example-reviewer please confirm the hero photo."` stores `to: ["#opa-managers"], pierce: ["claude/example-reviewer"]`. Before the attempt it prints on stderr the preview and `--to '<compiled>' --pierce '<addresses>' --operation <id>` to reuse, which a kill after commit cannot lose (today output follows the call, src/bin.ts:405-424); never subject, body or session. Slice 1 adds `--pierce`, `--direct`, `--detail`, `--dry-run`.
- **MCP agents:** `bus_resolve` (with `body`), then `bus_publish` with its `to`, `pierce` and `operation`; or mint a lowercase UUIDv7 before the first submit (src/Ledger.ts:27-28). Operation lost after a possible commit: read sent mail first.

**Receipt echo.** Optional `direct: [{address, holder, standing, activity, reactivates, quietOn?}]` per `to` recipient and `pierced: [{address, mentioned, holder, standing, activity, quietOn?}]` per stored pierce member (`mentioned` by section 1's label), predicted at the publish's reads (src/Bus.ts:1170-1174, 1288), never "woken" or "read"; `pierced.standing` alone reports missing wake prerequisites. The CLI `Sent` decode tolerates both (src/bin.ts:100-114).

**Ownership is not frozen.** The client prints "changed since you chose it" where the echo differs, "already sent" on a replay, and after a send re-resolves read-only: "sent to <literal>; @<token> now also matches <other>" (present tense: `Posted` has no commit t, src/Bus.ts:1186-1190). Nothing re-sends.

**Rejected: resolving inside `bus_publish`.** **E:** a namesake joining before the append commits the send but refuses a re-resolving retry as ambiguous (src/Ledger.ts:200-207). **F:** an old serve takes `@sam` as an address, reaching a legacy holder unwarned (src/domain.ts:203-209, 292-303), or commits a topic copy a resend duplicates.

### 3. Mentions-only (slice 2)

- **Input.** `bus_join` and `bus_takeover` accept optional `quiet: [topic]`, a subset of the effective topics, else refused, nothing written.
- **One commit.** The join's guarded presence write (`admit` or `admitWithStart`, src/Bus.ts:969-971) gains a command node in its fenced transaction: join id as operation, the new run (src/Bus.ts:957). A continuing rejoin (src/domain.ts:449-453) keeps non-topic mutes read at the decision cut and replaces only topic mutes; after a reset (:454-457) it writes only quiet topic mutes. `admitWithStart` already writes two records in one transaction (src/FlureeMailbox.ts:830-840).
- **Existing keys only** (`AddressCommand`, src/domain.ts:387-395); the presence gains no field. A `01ea74d` reader decodes commands strictly; one bad node fails the whole log read (src/activity-read.ts:54-56, 205-211).
- **Why it folds everywhere.** At one commit the fold reads presences before commands (src/activity-read.ts:193-219, every reader since 88b0f87) and applies a command only for the joined holder's runtime, session and run (src/domain.ts:468-485); that order becomes a tested rule. **No wake from the join:** eligibility uses the mutes at the pass's cut (src/Bus.ts:1112-1131, 1970-1982), which precedes the commit or holds both writes.
- **After UNKNOWN (src/Bus.ts:777-780): inspect, don't repeat.** A plain repeat keeps run and cursor (src/Bus.ts:938-958, 799-807) but rewrites topic mutes, undoing an intervening `bus_activity`. Note the presence `t` (src/catalogue.ts:205-211) first; afterwards check owned addresses, peers and mutes: intended, stop; no quiet, the late fallback; absent, a new decision. No client `join_id`: old serves strip it (src/mcp-tools.ts:418-428).
- **Rejected.** Two writes under the join lock (a kill between leaves level all); re-applying a pending quiet on restart (needs D3).
- **Old serve.** Join and takeover are not Strict (src/mcp-tools.ts:419-441): `quiet` is stripped, no echo (src/Bus.ts:992-999), so unconfirmed: inspect peers, add missing topic mutes with `bus_activity`, keeping others (the late fallback). The CLI checks the advertised schema (composed-orientation.md:33); the hosted strict wire refuses `quiet` until rebuilt (src/private-web/peer.ts:66-68).
- **Levels:** all = subscribed, unmuted; mentions = subscribed, topic-muted, woken only by mentions and other pierces; none = unsubscribed, where a mention is refused. **No subscribed opt-out:** pierce passes inactivity and every mute (src/Bus.ts:1106-1107, 1119-1131); only level none or leaving declines it, losing delivery too (open decision 11). Each `mutes` value replaces the set: start from the last echo or peers; before `bus_takeover` pass the topic mutes as `quiet`. The CLI `peers` printer (src/bin.ts:429-438) gains `(mentions only: #t)`.

### 4. One mentions view (slice 2)

**`bus_mentions {address, session, limit?, maxResultBytes?}`**, read-only, owner-scoped: `{items: [{message, reason, routes, via}], otherUnread, position, acknowledged: false}` over the unread slice, oldest first (`limit` keeps the newest); never moves the cursor or wake marks.

**Three disjoint reasons**, exactly the mail eligible despite quiet (src/Bus.ts:1106-1107):
- `mention`: section 1's stored label.
- `pierce`: in the pierce set, not named: an override, named for another reason or from `pierce: "all"`. Never called a mention.
- `direct`: named in `to`. `routes` lists its topics or `*` (empty: direct mail); `via`, those that also reach the peer (`ambientRoutes`, src/domain.ts:212-213). Stored topic-plus-address posts appear here.

Pierce sets exclude `to` members (src/Bus.ts:637-638, 1295). The receipt's `mentioned` uses the same label. History shows no reason: find a mention there by topic and body text, never by participant.

**What a read-only view cannot prevent.** Claude rings again on new eligible mail, a partial read, a compaction hook or a restart (src/Bus.ts:306-327, 553-575; src/claude.ts:67-68); Codex re-nudges unread mail at 5, 15, then every 60 minutes (src/timing.ts:84-88); each wake returns the same items. So act, then read through: the cursor is the only durable handled mark, covering every earlier entry. Reply with `replyTo` only to a `mention` or `direct` item asking for an answer, after checking `bus_run_query thread` (src/catalogue.ts:1172-1179); answer a `pierce` only if asked, to its sender. Beyond guidance: open decision 4.

**Wake text unchanged** (a count would go stale in a waiting Codex nudge, src/codex.ts:718-724). Instructions: with quiet topics, on a wake call `bus_mentions` (slice 1: read through for your `@address`); a mention never changes your activity; direct mail does.

### 5. Replies: author intent, alternatives, no prescribed default

The owner asked for tradeoffs, not a default; the 28% is routing. Any reply is readable in history.

| Intent | Audience | Receives it unread | Eligible for a notification |
| --- | --- | --- | --- |
| Continue in the topic | parent's topics | every subscriber | active subscribers at level all |
| Answer only the sender | parent's sender in `to` | the sender | the sender (direct, reactivates) |
| Call a peer in again | the topics, mentioning that peer | as "continue" | as "continue", plus the mentioned peer, not reactivated |
| (Copy the parent's whole `to`) | parent's `to` | everyone the parent reached | every named address, reactivating: the re-ping prior art avoids |

**Alternatives:** R-a, the author writes `to` (today); R-b, `agent-bus reply <id> --audience topic|sender|lane|same` with previews; R-c, server reply modes in a separate tool; R-d, `bus_resolve` previews. **For now the audience is an explicit choice;** helpers preview it, never copy a pierce, and flag a parent sender or mentioned peer not subscribed at the cut ("<peer> is not subscribed to #t and will not receive this"); a sender-only preview adds "still readable in history". Default: open decision 9.

### 6. Human recipients (slice 3; does not block slices 1-2)

`agent-bus mentions` prints one line per unread item, with its reason. Humans have no CLI read or ack (src/bin.ts) and are never woken (delivery.md:42), so a view acknowledging nothing only grows. Clearing must not acknowledge unseen mail: reading through to `position` marks every earlier unread entry read (src/mailbox-read.ts:102-156), unseen routine posts included. Open decision 6: a stored per-item handled set (reader-first), a client-local shown mark (one machine), or a view that never clears.

### 7. Mixed versions and the non-subscriber limit

| Situation | Behaviour |
| --- | --- |
| Topic plus named pierce, recipient serve since 88b0f87 (`01ea74d` included) | Identical: eligible despite mutes or inactivity, never reactivating |
| Recipient serve before 88b0f87 | Strips pierce (src/domain.ts:99-104); no quiet exists, it wakes like any post |
| Hand-composed mention, sender serve since 6785ede | Accepted unchanged (MCP, hosted); the CLI gains `--pierce` in slice 1 |
| Hand-composed, sender serve before 88b0f87 | Not Strict: pierce stripped silently, a plain topic post, quiet recipient not woken, no error; slice 0 checks the stored entry |
| Hand-composed, sender serve before 6785ede | `operation` stripped: a retry duplicates; slice 0 reads sent mail instead |
| New client, old serve | `bus_resolve` refused; nothing sent |
| Old client or raw call | New serve: `@`-leading `to` or join refused. Old serve: unchanged, F included |
| Literal `to`, any serve | Direct mail, reactivating, unchanged |
| `quiet` on an old serve | Stripped, no echo; the late fallback |
| One-commit join read by `01ea74d` | Folds as applied (existing keys; A11) |
| Rollback | No stored shape or law change; activity re-folds identically |

**The non-subscriber limit.** An unsubscribed peer receives a post through `*`, its address in `to`, or another topic it follows (`isFor`); only the address reactivates (`qualifies`; the `bus:to` scan). So **no stored route reaches only the topic's audience plus that peer without reactivating it.** Two broader routes do not reactivate, at a cost: `*` plus a named pierce delivers to every peer and wakes every active peer without a programme mute (src/Bus.ts:1058-1060), leaving the topic; adding another #topic the peer follows delivers to that topic's subscribers too. The resolver may offer the second (section 2); the first is a broadcast a sender may choose deliberately, never offered as a mention.

The smallest law change for the exact case stores the address in both `to` and `pierce`, with `qualifies` skipping an address its message pierces. Stored history keeps its meaning (no serve stores a `to` member in a pierce set, src/Bus.ts:637-638). But it reverses "direct wins" (reachable-inactivity.md:113); a `01ea74d` sender drops the address from `pierce` and stores reactivating direct mail; and since activity folds at read time (delivery.md:67, 295), a `01ea74d` reader or a rollback folds the new entries as reactivating. It needs a reader-first release and a sender gate: open decision 3, not adopted.

## Decision record

1. **Mention = a topic or `*` post, a named pierce of the subscriber, its body name.** The only stored route through quiet that never reactivates, on every serve that can be quiet. Dissent: the exact non-subscriber case is unreachable; the label proves no intent; subscribers cannot opt out.
2. **Tokens compile client-side via `bus_resolve`, which mints the operation; new serves refuse `@` in `to`.** Because of E and F. Dissent: MCP agents make two calls.
3. **Mentions-only = join-time `quiet` in the join's commit,** existing keys. Dissent: `Presence.quiet` survives later mutes (open decision 2).
4. **Changed 2026-11-28: a mention no longer reactivates.** The earlier frame stored a mention as a literal `to` entry, which reactivates (src/domain.ts:493-495); the owner clarification forbids that. Met by pierce, not by changing `qualifies`: activity folds at read time, so a changed rule would re-fold history per serve version and on rollback. Direct mail keeps reactivating; the reactivation open decision is removed.
5. **Non-subscribers: refused `not-subscribed`;** explicit alternatives are direct mail (reactivates) or a topic the peer follows (wider audience); never warn-and-fall-back, which hides a wake-law change; `*` plus pierce is not offered.
6. **One mentions view, reasons `mention`, `pierce`, `direct`;** an unnamed override is never labelled a mention (open decision 4).
7. **Pierce becomes a routine route,** so guidance and tool text separate a mention from an override.
8. **Settled:** no wake-text count; preview is not a publish flag; retries reuse `to`, `pierce`, operation; audience changes refuse; `IDENTITY_MISMATCH` never cues a resend. Replies unsettled; D4 not now.

## Acceptance criteria

Fixture, #opa-managers: `codex/example-peer` at level all; `claude/example-reviewer`, `codex/example-quiet`, `human/example-owner` at level mentions (today's recipe in slice 1, `quiet` from slice 2); `chatgpt/example-assistant` unsubscribed; `claude/example-reviewer` also at level all on a noisy `#opa-kitchen`. Checked separately, both backends: delivery; eligibility (the `eligibleOf` set, ring and nudge records, `bus_observe_wake` `ready`); client receipt (hook output, a Codex turn, a hosted notice), claimed only where a runtime test drives it; stored state (activity anchor, mutes, topics).

- **A0 Owner outcome.** One `--mention example-reviewer` previews, then stores 1 post with `pierce: ["claude/example-reviewer"]`: 1 delivery, 1 ring; `codex/example-quiet` 1 unread, 0 rings; `codex/example-peer` 1 nudge; stored state unchanged. **A0m:** the MCP pair, same. **A0s:** the hand-composed form via a `01ea74d` serve, same entry and counts. **A0b:** mentioning the unsubscribed hosted assistant: not-subscribed, 0 writes; `--direct`: 1 direct mail, echoed `reactivates`, no ring claim (hosted is interactive, src/domain.ts:261-266). **A0q:** behind 50 muted posts the mention is found by reading through; history by own participant finds nothing, by design.
- **A1 Routine.** 50 topic posts: each quiet peer 50 unread, 0 rings; the unsubscribed peer 0; stored state unchanged.
- **A2 Owner sequence.** `claude/example-reviewer` inactive. (1) Ordinary #opa-managers post: 0 eligible, 0 rings. (2) A post there mentioning it: eligible set exactly that post; 1 ring (Claude) or 1 nudge (Codex re-nudges only for that unread post). (3) Next ordinary #opa-managers post: eligible set unchanged, no ring (`cover`). (4) Routine #opa-kitchen posts, before and after a read-through: 0 eligible, 0 rings. Stored activity anchor `t` and value unchanged, mutes and topics byte-identical, no command node written. **Active variant**, muted on #opa-managers only: step 2 rings once; steps 1 and 3 ring 0; step 4's #opa-kitchen eligibility and rings equal a control run without the mention; stored state unchanged. Control: a literal `to` reactivates the inactive peer and step 4 rings (the unchanged direct-mail law).
- **A3 Several and overlapping.** One post mentioning three subscribers: 1 entry, sorted pierce, each eligible once, unmentioned quiet peers 0. A token for a literal `to` entry: `already-direct`, no pierce, reactivates.
- **A3m Mixed subscription.** Mentioning `claude/example-reviewer` and `chatgpt/example-assistant` on #opa-managers: `UNRESOLVED` not-subscribed for the assistant, 0 writes; a raw publish with both in pierce is refused as a whole, 0 writes; with `--direct example-assistant`: 1 entry, `to: ["#opa-managers", "chatgpt/example-assistant"]`, `pierce: ["claude/example-reviewer"]`, `reactivates` only for the assistant.
- **A3s Subscription changes.** (a) Unsubscribed between resolve and publish: refused, 0 writes, nothing moved into `to`. (b) Committed, response lost, unsubscribed: identical retry `replayed`, 1 entry. (c) First attempt absent, unsubscribed: refused, 0 writes, "this attempt wrote nothing". (d) Unsubscribed after commit, before reading: its mailbox drops the post (src/mailbox-read.ts:75); history keeps it. (e) Unsubscribed between the audience read and the commit (fault-injected): 1 entry with that pierce, 0 deliveries, 0 rings, no reroute.
- **A3h Stored meaning.** A `01ea74d`-era fixture (topic-plus-address posts, direct mail, named pierces, `pierce: "all"`) folds identical activity, eligibility and delivery after slices 1-2; body-naming pierces label `mention`, the rest `pierce`.
- **A4 Mentions view.** 200 quiet posts plus a mention, a direct mail, an unnamed named pierce and an unnamed `pierce: "all"`: 4 items, oldest first, reasons `mention`, `direct`, `pierce`, `pierce`, `otherUnread: 200`; cursor, marks, ledger end unchanged; after the read-through, 0 rings. A `pierce: "all"` whose stored set holds the peer and whose body names it is `mention`; a body-named peer outside the set gets no item.
- **A5 One-commit quiet.** Every commit holding a quiet join's presence holds its mutes; a post racing a fresh or already-quiet rejoin never rings unless an earlier ring was in flight; a reset join writes only quiet topic mutes; a continuing rejoin and the late fallback keep non-topic mutes. Recorded race: no command fence.
- **A5k Kill and restart.** Killed before the write: nothing stored. After commit, before the reply: after restart, quiet mutes shown, 50 routine posts ring 0. Lost reply after 10 reads: inspection writes nothing; the next read starts after them. A non-replay repeat keeps run and position. Two-call fallback killed between calls: level all, the printed `bus_activity` restores quiet.
- **A5m Other machine.** A second installation reading 100 quiet joins sees no joined presence without its mutes.
- **A6 Resolve and echo.** `bus_resolve` writes 0 entries; `UNRESOLVED` gives full `@address` candidates for each blocking class, an address shadowing a name and a left namesake included; `@claude/sam` with `codex/sam` left is clean; warnings `confusable`, zero-subscriber and `unnamed` fire. The CLI refuses a mention its body does not name. `pierced` lists each holder with `mentioned`; CLI stdout is one id line.
- **Concern fixture:** a concern moved from `#a` to `#b`, mutes unchanged: the preview reflects it or says `eligible: unknown`.
- **A7E Retry ambiguity.** Resolve `@sam` with only `codex/sam` joined and subscribed; join `claude/sam`; publish; drop the response. A fresh resolve would be ambiguous; the identical retry is `replayed`, 1 entry, `claude/sam` 0. Another `to`, pierce, body or subject under it: `IDENTITY_MISMATCH`, 0 writes. A CLI killed after commit, rerun with the printed routing: 1 entry; no subject, body or session printed.
- **Absent first attempt (root's control):** `@sam` resolved to `codex/sam`; request lost before commit; `codex/sam` leaves, `claude/sam` joins: the kept retry is refused, 0 writes.
- **A7F Legacy literal.** `@sam` joined on a `01ea74d` serve: `--mention sam` compiles to `codex/sam`, `@sam` 0 copies, reported reserved; a raw `@sam` publish on a new serve is refused; a `01ea74d` CLI on an old serve, `@sam` unheld, stores 1 entry, prints `@sam: not-joined at t=<t>` (src/bin.ts:421-422), and its identical retry is `replayed` on either serve.
- **A8 False notifications.** 50+ synthetic bodies (prose `@name`s, code, quotes) without pierce: 0 eligibility changes, 0 `mention` items.
- **A9-A10 Replies and repeats.** Previews match section 5; no helper copies a pierce. N mentions before a read: N items, at most 1 ring per pass; a second wake, the same items; an answered item `replied: true` after a restart.
- **A11 Mixed versions.** Every section 7 row holds; on Fluree each version reads the other's ledger.
- **A12 Humans.** Routine R0 commits, then mention M1 for `human/example-owner`: `agent-bus mentions` prints M1 only, no bodies. Under every option R0 stays unread, cursor unchanged, in `otherUnread`; where the option clears, M1 is then gone.
- **A13 Wording.** No new string claims a wake or read, implies subscription or confidentiality, or calls a `pierce` item a mention; "reactivates" only for direct mail.
- **A14 Performance.** 20 runs: with 5,000 unread quiet entries, median deliver, wake and read latency within 10% of drained, else read-through becomes mandatory; `bus_mentions` over 1,000 unread within the read timeout.
- **A15 Accessibility.** Stable lead words ("mentions", "direct mail", "reactivates", "not subscribed", "unresolved", "already sent"); no colour-only status.

**Live checks,** owner-run for two weeks after slices 1 and 2; Matei accepts thresholds before slice 1.

| Measure | Threshold | Notes |
| --- | --- | --- |
| Routine rings per quiet subscriber | 0 | New per-ring span attribute (address, ids rung; src/Bus.ts:1997, 2355 lack it) |
| Activity anchors moved by a mention | 0 | Structural; any is a defect |
| Ambiguous or namesake | at most 10% of tokens | Above it, an alias registry |
| `not-subscribed` refusals | reported | Sustained demand reopens open decision 3 |
| Named pierces per sender per recipient per day | reported | No rate limit exists; informs open decision 11 |
| Quiet mutes lost to a whole-set `bus_activity` | 0 | If any, D3 behind a reader-first gate |

## Validation plan

- **Unit and integration:** resolver classes; the label function; the fold rule; the `quiet` merge across reset, rejoin, replay and takeover; the `@` refusal; A0-A5, A9, A10 on both backends with a fake clock. Topic-post versions of test/activity.test.ts:341-355 and 693-707 (which use `*`) are new tests.
- **Faults:** a fault-injecting Ledger wrapper (as test/wake-observation.test.ts:110-121) for the combined write, the audience race (A3s e) and a real restart (A5k); a CLI killed after commit (A7E); a second installation (A5m).
- **Mixed versions:** A3s, A7E, A7F and the slice 0 rows as multi-serve scripts with `01ea74d` and pre-6785ede serves and CLIs; A11 on Fluree (the JSONL ledger is single-version, test/jsonl-ledger.ts:738-770).
- **Surfaces:** token-free sends byte-identical to `01ea74d`; the hosted allowlist (src/private-web/peer.ts:19-37). The lane briefs the testing-design steward.

## Rollout plan

1. **Slice 0 (guidance, now).** The body cue (src/mcp-tools.ts:444, 454), the `pierce` description (:466-470), activity.md:41-45 (a mention pierce versus an override) and a server-instruction line (src/mcp.ts:320-322): "To call in a subscriber without reactivating it, keep the topic in `to`, name it in `pierce` and as `@address` in the body; an address in `to` is direct mail and reactivates." Recipes: quiet follow and its resets; never `@` in `to`; check the stored entry carries `pierce`; an id means sent; after an unknown join, inspect.
2. **Slice 1 (sender; owner outcome).** `bus_resolve`, the `@` refusal, the refusal texts, `direct` and `pierced`, CLI `--mention`, `--direct`, `--pierce`, `--dry-run`, the MCP recipe, the ring span attribute. Gated by A0, A2, A3, A3m, A3s, A6, A7E, A7F.
3. **Slice 2 (recipient).** One-commit `quiet`, the missing-echo rule, `bus_mentions`, instructions, the peers display. Gated by A4, A5, A5k, A5m, A11.
4. **Slice 3.** The chosen reply surface, `agent-bus mentions` with its clearing path (A12), `replied`.
5. **Measure.** Only measured pain justifies an alias registry, D3, a handled set, the non-subscriber law change, a subscribed opt-out or D4.

## Open decisions for Matei

1. **Sender gesture.** Do the CLI's `--mention` and the MCP pair satisfy "instead of separately adding that peer"? If not, D4 next, compiled client-side.
2. **Quiet storage.** The one-commit join command (recommended), `Presence.quiet` (survives whole-set mutes; a new key fails strict decode on `01ea74d`, src/FlureeMailbox.ts:249: reader-first, no rollback), or the two-write window.
3. **Non-subscribers.** Refuse, offering direct mail or a followed topic (recommended); warn and fall back with "this is direct mail and will reactivate" (decision 5 rejects it); or, later, section 7's law change.
4. **Repeat handling.** Re-wakes with guidance, a read-only `replied` marker, a cursor-only acknowledgement (marks every earlier entry read), or a stored handled set.
5. **`@` refusal.** Recommended; otherwise F stays open for raw and old-client sends.
6. **Human surface (material, slice 3).** A CLI `mentions` command, or also a viewer label; and how it clears without acknowledging unseen mail (section 6, A12): a stored handled set, a client-local shown mark, or never.
7. **Thresholds.** Accept or replace the live thresholds.
8. **Attention, not access.** Confirm; who may read stays with the Fluree workstream.
9. **Replies (later).** Which helper form, and whether any default is ever added.
10. **Resolver options, not adopted.** A token with `/` matching by exact address only; the sender excluded from matching.
11. **Subscribed opt-out (new).** Accept that a subscriber cannot decline mentions or overrides (recommended for now, measured per sender), or later a "nothing" level or sender mutes: a wake-law change with section 7's cost.

## What this does not claim

- **No live contact** by the design lanes; no fleet serve-version inventory. **No confidentiality:** a smaller audience limits notification, not visibility.
- **No proof of rings or reads.** Previews and receipts predict at a cut. Eligibility is not client receipt: Claude needs a waiting hook, Codex a loaded or borrowable thread, hosted an accepted Events watch; humans are never woken (delivery.md:36-48).
- **No exact mention of non-subscribers** (section 7); **no subscribed opt-out or rate limit:** any topic poster can wake a do-not-disturb subscriber repeatedly.
- **No proof of intent:** the label is "pierced and body-named", retroactive for stored pierces. **No fenced audience:** a pierce stored for a peer that just unsubscribed is not delivered, though the echo may list it.
- **No fix for old serves.** Slice 0 before 88b0f87 loses pierce silently, before 6785ede a retry duplicates; a raw `@name` via `01ea74d` can reach a legacy `@` holder or commit a duplicable topic copy. **No frozen ownership.**
- **No retraction on a quiet rejoin:** one queued Codex nudge can survive (src/codex.ts:694-697, 707-724). **No command fence** (src/Ledger.ts:200-207, 240-244): another serve's same-session `bus_activity` between a quiet rejoin's cut and commit is overwritten. **The one-commit join is unbuilt:** one-t Fluree commits are unproven until A5, A5k, A11.
- **Out of scope:** hosted ChatGPT presentation, thread or sender mutes, hosted rebuilds or deployment.

## Moved into current docs

- [ ] Contract (`bus_resolve`, grammar, the `@` refusal, echoes, `quiet`, `bus_mentions`, refusal texts): [interfaces](../architecture/interfaces.md) and tool descriptions, `pierce` included.
- [ ] Rules (label and delivery, no reactivation, retries, audience refusals, one-commit quiet, fold order, reasons, replies): [messaging](../architecture/messaging.md), [delivery](../architecture/delivery.md).
- [ ] Guidance: [the skill](../../plugin/skills/agent-bus/SKILL.md), [addressing](../../plugin/skills/agent-bus/references/addressing.md), [activity](../../plugin/skills/agent-bus/references/activity.md) (mention pierce versus override). Platform claim, once tested: [Fluree](../platforms/fluree.md).
