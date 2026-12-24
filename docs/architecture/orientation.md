# Orientation: explicit context and designated guidance

Find a repository's declared concerns, associated addresses and designated guidance. [Messaging](messaging.md) owns address and association lifecycle. [Interfaces](interfaces.md) defines the tools, and the [orientation runbook](../runbooks/orientation.md) shows how to use them.

## What it does

`bus_orient` shows the programme guidance at one ledger cut. A read leaves joins, subscriptions, wake state and mailbox positions alone. For a repository or concern, the tool can select an explicit id or discover a directory by checkout path.

A directory supplies checkout aliases, concern definitions and authoritative references. The matcher normalizes paths and compares them at path boundaries. It matches an alias and its descendants without inspecting the filesystem or resolving symlinks. A single match can select the directory when the first discovery page is exhaustive. Ambiguous or incomplete discovery stays visible. If no directory is uniquely selected, a requested concern stays unresolved and programme guidance still appears.

For the selected directory the result includes its definition once, the full programme bulletin, the full selected concern bulletin if requested, summaries of other concerns, and a page of explicit address associations. The association query labels directory and concern resolution at the same cut. Unresolved references are diagnostics, not members of a missing directory or concern. Presence, association and subscription are separate: the result points to the `peers` query for subscriptions. A membership projection avoids optional presence detail; a fuller association projection is available through the same saved query, and it alone carries each member's `activity`, `activeSince` and `mutes` at the cut ([messaging](messaging.md#activity-and-mutes)).

```mermaid
flowchart LR
  join["Join or rejoin"] -->|"optional independent read"| orient["bus_orient"]
  orient --> cut["One ledger cut"]
  cut --> directory["Directory and concerns"]
  cut --> bulletin["Designated bulletins"]
  cut --> associations["Explicit association page"]
  publish["Directory or bulletin write"] --> guarded["Guard publisher, pointer and operation witness"]
  guarded --> revision["Immutable revision and witness"]
  guarded --> notice["One ordinary notification"]
```

The displayed cut names a ledger incarnation and transaction. All sections, including partial results and embedded [saved pages](interfaces.md#bus_run_query), use the commit selected at that transaction. An embedded page reuses the opening check and confirms the selected commit when it finishes. The enclosing read checks again even if a section failed. If either check fails, the reply withholds every section and offers a fresh lookup without the old transaction or cursor. A later successful check cannot restore confidence in an earlier failed check.

Evaluation time says when expiry was assessed. The catalogue version names the query code. A withdrawn bulletin retains a tombstone revision. An expired bulletin remains designated but is labelled expired.

The Bus service owns orientation reads and publication. The [orientation store](../../services/bus/src/service/db/stores/orientation.ts) resolves directories and bulletins for join enrichment, direct reads, saved queries and mute decisions. Nested queries use the caller’s selected commit. The [publication store](../../services/bus/src/service/db/stores/publication.ts) validates the scope and operation, checks the expected revision and any parent directory revision, and prepares the pointer, immutable revision and [witness](messaging.md#looking-up-a-write) linked to the same notification.

The Fluree provider adds the ordinary message projection, requires a vacant message ID and fences the sender at the authorized position. It sends one conditional update and owns the connection, deadline and ledger identity checks. After an acknowledged update, the publication store checks the witness at that transaction. Only an absent witness permits checking for a conflicting pointer at the same transaction. If the acknowledgement is missing or names a transaction older than the head observed before dispatch, the store makes one fresh witness lookup. A later pointer alone cannot establish a conflict.

## Rules

1. **Relationships are declared, not inferred.** Aliases discover candidates and association identifies an address's declared context; neither creates a subscription, assigns authority or proves availability. Each directory id and concern id is explicit. [Messaging rule 13](messaging.md#rules) defines association lifecycle.
2. **Orientation is read-only.** It does not join or alter unread position. A requested orientation after a join is a separate read after the join commits and releases its locks. If the read is unavailable, the result still says the join committed and offers a read-only retry; it never rejoins automatically.
3. **One result uses one cut.** Its directory, bulletins, association rows and continuation name the same incarnation and commit. A historical cut, evaluation time and catalogue version are labelled separately. An exhausted result is complete only when its declared projection was read without unchecked or encountered damage.
4. **Writes designate complete revisions.** `bus_directory` registers or replaces one complete directory; it has no withdrawal action. `bus_bulletin` publishes programme guidance or a registered concern, and can withdraw an existing designation even after its concern was removed. Initial publication expects absence; replacement names the exact current revision. Expiry does not change that expectation. Concern publication fences the directory revision that registered it; withdrawal uses the original validated scope and audience, without requiring current registration. Re-registering the same concern id retains its prior designation and provenance, not a new publication; a new meaning needs a new id.
5. **A guarded write and its notification are one commit.** The server checks the expected designation and absence of the global operation witness, then writes the immutable revision, pointer, witness and exactly one ordinary message. Metadata is not typed or encoded as mail. The current joined owner must make every call. The writer holds the publisher’s local lock and records the ledger position at which it checked ownership. The update requires the publisher’s presence at that position to have no successor. A takeover on another writer therefore prevents the stale publication, while an unrelated join can proceed.
6. **Retry identity is semantic and address-based.** A caller supplies one globally unique UUIDv7 operation id, reusing it only for an identical action, scope, expectation, validated payload and declared audience by the same publisher address. Set-valued input and accepted UTC expiry instants are canonicalized; object key order and generated time or origin do not alter identity. An identical replay returns the original revision and notification receipt without another entry, including after a later revision or an authorized takeover of the same address. A changed intent or different publisher is an identity mismatch.
7. **Outcomes say what is known.** `APPLIED` means a matching witness and original receipt, not that its revision is still current or that a record later damaged is usable. Current and historical reads validate the record, scope and notification at their own cut, and require the witness at that cut to agree on the fields shared by its intent and record. Concern-topic and withdrawal audiences are not reconstructed from the current directory. Agreement is a coherence check against the same provider, not independent proof of authenticity or completeness. `CONFLICT` requires a completed successful attempt, no witness and a different target designation observed at or after its response cut. A transport loss, unqualified server failure, damaged witness or unexplained no-op is `UNKNOWN` unless one fresh witness read proves the operation. Retry the same intent with the same id; never automatically rebase, change id or loop.
8. **Audiences are deliberate.** Programme publication notifies `*`. A concern publication notifies its registered topic and only the direct addresses explicitly named; a directory write names a nonempty audience. Withdrawal notifies the prior revision's audience. A committed notification is neither delivery nor a read receipt, and later arrivals get guidance from orientation rather than old mail.
9. **Limits preserve whole units.** A directory document is at most 16,384 UTF-8 JSON bytes, with at most eight aliases and twenty concerns; its publication metadata is at most 4,096 bytes. A bulletin body is at most 4,096 UTF-8 bytes and its complete projected unit at most 16,384. Nonempty effective associations require an address of at most 512 UTF-8 bytes and associations of at most 16,384 UTF-8 JSON bytes; older unassociated addresses are unchanged. An orientation request is at most 16,384 UTF-8 JSON bytes; its structured logical result is at most 65,536. Candidate and association pages emit at most twenty and fifty rows respectively.
10. **Partial results require a verified cut.** Ordinary page or byte capacity returns `INCOMPLETE` with a continuation and whole rows. A fault, damage or required unit that cannot be admitted returns `UNAVAILABLE` with the affected section, a message and a recovery action. Already verified guidance may remain visible only if every commit check succeeds. An omitted section has unknown contents. When a full association row cannot fit, it remains unconsumed. Start the membership-only projection at the original cut as a new traversal. Projection changes discard the old cursor.
11. **A capability-dependent CLI join checks fresh capability first.** Association input requires both discovered input and effective-association output schemas; requested join orientation also requires the advertised output and read-only retry tool. An absent or ambiguous descriptor refuses before mutation. An absent or mismatched echo reports the committed join and uncertainty without rejoining; a failed transport may also have committed, including for an ordinary join. Cached native clients must reconnect before relying on the new fields.

## Why

Explicit current designation lets a participant find the handoff without ranking old conversation as authority. Directory definitions, associations and bulletins compose around the existing ledger and presence rather than creating another membership registry. The operation witness guards replay independently of a pointer, so an old operation cannot reinstall an earlier revision or create a second notification. A single saved association relation owns ordering and continuation; neither orientation nor a changed projection invents another membership pager.

## Limits

- **No ACL or membership lifecycle.** A joined address can publish; the tool does not establish project authorization. Association is not activity, availability or topic delivery.
- **Currentness is designation, not truth.** A published link or body can be wrong; the bus does not inspect a repository or approve the guidance.
- **Logical bytes are not wire or host bytes.** Text and structured MCP outputs may duplicate content and escaping adds bytes. Host-visible completeness requires its own qualification.
- **Oversized legacy presence can obstruct a full association page.** The membership projection is a separate traversal at the original cut; it does not advance the failed full cursor.
- **Reads are bounded in time and scan work.** Candidate discovery inspects at most 200 directory scopes per page under a ten-second deadline. The twenty-second deadline for the whole orientation read includes waiting for a shared query permit. If that deadline expires or the bus cannot verify the selected commit, it returns `UNAVAILABLE` without guidance. Recovery keeps the requested path, directory and concern and starts again without `t` or `candidateCursor`. A failed section within a verified result can still offer a retry at the same cut. The deadlines do not bound provider cleanup time.
- **Expiry has millisecond precision.** Bulletin expiry accepts UTC instants with zero to three fractional digits. It rejects unsupported precision instead of rounding; query timestamp semantics are separate.

## Rests on

- [Fluree: conditional updates](../platforms/fluree.md#conditional-updates): the installed provider's transaction and query behavior.
- [Connections](connections.md#rules): pinned queries, bounded output and damage handling.

## History

- [Composed orientation](../frames/composed-orientation.md): the first orientation story and its acceptance boundaries.
