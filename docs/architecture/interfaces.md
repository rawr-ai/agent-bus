# Interfaces: tools, CLI and configuration

The contract of every way into the bus: the MCP tools and their parameters, annotations and refusals, the CLI, and the configuration and environment `serve` reads. What the tools do to addresses and the ledger is in [messaging](messaging.md); what protects each connection is in [connections](connections.md); how a session learns it has mail is in [delivery](delivery.md).

## What it does

### Ways in

| Way in | What it is | Who uses it |
| --- | --- | --- |
| MCP over Streamable HTTP | The tools below, at `http://127.0.0.1:<port>/mcp` on loopback, served by `serve` | Claude, Codex and Antigravity sessions |
| Private hosted peer | A separate authenticated bridge forwards an allowlist of participation and lookup tools, excluding `bus_wake`, `bus_observe_wake` and `bus_check_wake_binding`, to loopback `serve` | Authorized interactive ChatGPT conversations; [connections](connections.md#private-hosted-peer) |
| `agent-bus` CLI | `join`, `orient`, `publish` and `peers` from a shell, each an MCP client of the local `serve`; and `serve` itself | People, scripts and shell-only agents |
| Local installation commands | Verify or attach a store, initialize an installation or [manage Rex links](#rex-commands) | Installation operator |
| Plugin hook | `agent-bus claude-wake`, a CLI command that calls `bus_wake` and wakes a Claude session | Claude Code, through the agent-bus plugin |
| Compact hook | `agent-bus compact-context --runtime`, with claude or codex, a synchronous ownership observation and guidance route | Native sessions through their plugin compact hook |
| Writer `GET /health` | Returns `ok`; no authentication. It reports only that `serve` answers, and stays `ok` while Fluree is down, so `agent-bus peers` is the end-to-end check ([operate](../runbooks/operate.md)) | The installer's waits, operators |
| Optional local viewer | A separate loopback browser app and four fixed read-only RPC procedures; it does not add a browser route to `serve` | People observing public coordination; [viewer](viewer.md) and its [runbook](../runbooks/viewer.md) |

Each machine’s `serve` is its local client endpoint. The writer grants the [station](#private-station-reads) a subset of these tools. Participant commands and hooks use its tools. Installation commands perform separate, explicit binding checks. The server answers the MCP revisions listed in `apps/agent-bus/src/listener.ts` under the name `agent-bus`, and sends the `instructions` described under [Instructions and wake texts](#instructions-and-wake-texts). Its tool list never changes while it runs, and it offers no subscriptions.

Both the native endpoint and the private hosted peer publish the authored `agent-bus` skill through MCP Skills. `skills/list` and `skills/get` name `skill://agent-bus/SKILL.md` and a manifest of all seven Markdown files with their byte sizes and SHA-256 digests. `resources/list`, `resources/read` and `resources/directory/read` expose the files and the `skill://agent-bus` and `skill://agent-bus/references` directories. Relative links keep their authored paths; clients resolve fragments within the retrieved document. The files are bundled from `plugin/skills/agent-bus/` when the server is built. A client with ordinary MCP resource support can list and read the files; Skills support is needed for the skill-specific methods and server loading flow. The same authored files can also be carried in an installed plugin, including the existing hosted workspace plugin ([deploy](../runbooks/deploy-hosted-guidance.md#update-the-existing-hosted-plugins-skill)). Publication does not establish that a particular client activates the skill. The transport and hosted-tool boundaries are in [connections](connections.md#rules).

### Viewer

The optional viewer is a separate application, not a CLI subcommand or MCP forwarding endpoint. Its only RPC paths are `POST /rpc/history`, `POST /rpc/peers`, `POST /rpc/thread` and `POST /rpc/investigationPage`, using native oRPC JSON framing on the same origin as its built assets. Each reads [`bus_run_query`](#bus_run_query). The first three return a deliberate public projection, the `snapshot` it was read at (`ledger`, `t`, and `currentHeadT` when the bus moved on during the read) and an independent viewer receipt time. `omitted` counts records the viewer's projection excluded from this particular response because validation or duplicate-identity quarantine failed; `damaged` and `complete` are the bus's own answer and are reported apart from it.

| Procedure | Input | Successful observation |
| --- | --- | --- |
| `history` | Required integer `limit` from 1 to 200; optional nonempty `query` up to 256 characters and exact `participant` up to 512 characters; no unknown fields | `messages` in commit order, effective `criteria`, `observedAt`, `omitted`, `snapshot`, `window` (`all`: every matching entry at `t`; `latest`: the newest, older ones exist; `ranked`: best text matches, never complete), `damaged` and `complete`; no cursor |
| `peers` | Empty object, no unknown fields | `peers` joined at `t`, independent `observedAt`, `omitted`, `snapshot`, `damaged`, `complete`; no liveness or historical membership marker |
| `thread` | Required `id`, `ledger` (each 1 to 512 characters) and commit `t`, normally the history observation's own; no unknown fields | The reply tree containing `id` at that commit: `messages` in commit order, the `request`, `observedAt`, `omitted`, `snapshot`, `missingReplyTargets`, `damaged`, `exhausted` (false past 200 entries) and `complete`. A snapshot of another ledger or commit than asked fails |
| `investigationPage` | Required `reference`: `name` `history`, `catalogueVersion`, `ledger`, commit `t` and `criteria`, the bus's echoed `history` arguments without `limit`, with `kinds` `["message"]`, `direction` `forward` and optional sorted `participants`, `fromTs` and `toTs`; optional `cursor`, the bus's `next` unchanged, at most 1,024 characters of `A`–`Z`, `a`–`z`, `0`–`9`, `.`, `_` and `-`; no unknown fields | One `history` page read at the reference's `t` with `limit` 200: `entries` (each its commit `t` and the public message) in the bus's order, `omitted`, `damaged`, `damagedTotal`, `exhausted`, `complete`, `next` while more remain and `currentHeadT` when the bus has moved on. A page for another `name`, `catalogueVersion`, `ledger`, `t`, criteria or page size fails as an identity mismatch naming the field; a bus refusal and an unreadable page each fail with their own code, apart from unavailable |

The normal context-reading request is up to 200 messages. History reads backward from head (or ranked search), following each next page at the first page's commit until the limit or eight pages (ranked pages continue the one ranking the bus holds for that search, and a refused continuation fails the observation: see [limits](#limits)); a page that overshoots is cut, and the window is then `latest`. Peers are read in pages of 500, at most 1,000 in all, and must reach the end. The viewer preserves literal text, case and audience rather than trimming or expanding an exact participant. Ordinary message fields and all named optional public origin fields remain available; private/internal and unknown nested fields do not cross the projection. Invalid envelopes and excessive counts fail the observation. An all-omitted response is separately visible from an ordinary successful empty response. Topic/address context selection is a local projection over the active observation, not an upstream inbox filter.

A pinned investigation replays an agent's own forward message `history` result. Its link carries the reference in the fragment only, exactly `#investigation=` followed by `encodeURIComponent(JSON.stringify(reference))`; the host refuses query strings. A reference that asks for other kinds or backward order is refused as unsupported, anything else not in the bus's echoed form as invalid, and neither reads a page. The browser follows the pages itself, passing each `next` back unchanged; the server keeps no traversal state and checks each page's identity against the reference. Every page is read at `limit` 200, and at most 200 entries are kept. The reading is complete only when the bus says `exhausted` with nothing damaged and the viewer omitted nothing. The entry bound, damage, an omitted record, a malformed page sequence, a transport stop, a deadline, a refusal, an unreachable bus and a cancel each stop it, with the entries read so far labelled as partial, from the start of the window. Before the first page the browser checks that the serialized request, with a 1,024-character continuation reserved, fits the 4,096-byte body; a reference that does not fit is not read, and the reader is asked for one with fewer participants. A returned `next` outside the supported continuations stops the reading as a transport stop.

| Viewer boundary | Value |
| --- | --- |
| Default bind and browser address | `127.0.0.1:4317`; exact Host, and exact same Origin when present |
| Viewer port override | Server-owned `AGENT_BUS_VIEWER_PORT`, integer 1 through 65535; a port already held on `127.0.0.1`, `0.0.0.0` or `[::]` is refused at startup |
| Upstream | Existing `127.0.0.1:<AGENT_BUS_PORT>/mcp`, default port 8096; fixed stateless MCP `2026-07-28`, no fallback |
| RPC methods and media type | POST and `application/json` only; no batch or generic call route |
| Request body | At most 4,096 bytes, including streamed/chunked bodies |
| Whole request / upstream operation | 10 seconds each; abort and cleanup are explicit; an expired read answers 504, shown as timed out |
| Browser resource deadline | 12 seconds independently for history, peers and the selected conversation's tree; late generations cannot replace the current observation |
| Automatic observation interval | 15 seconds while enabled and visible; one timer, pending resources skipped independently, no catch-up queue |
| Retained reading | At most one previous conversation or literal context flow, at most 200 messages, frozen at the commit it was read at; original criteria/time, persistent visible state, no union with the current observation. Another ledger or an earlier commit never replaces it |
| Pages per observation | At most 8 `bus_run_query` pages, all at one commit, under one permit and one deadline covering every page; a thread's pages are followed until 200 entries |
| Active reads | At most eight; excess intake is refused |
| Investigation pages | At most one in flight across the viewer process. Another is refused with 429 before it takes a host slot or upstream permit, so live observations keep at least seven; a page that finds every host slot taken is also 429, never 503. The browser shows 429 as waiting and retries after 750 ms; a retry is not a page call. A cancelled page holds its slot until its handler settles, so a rerun can briefly wait |
| Investigation reading | Page size always 200; at most 200 entries kept, and so at most 200 page calls; 10-second request and upstream deadlines per page, and 12 seconds in the browser per page |
| MCP message bytes | At most 8 MiB; excess is unavailable, never silently truncated text |
| Peer records per observation | At most 1,000; excess is unavailable |
| Markdown preview per body | At most 100,000 UTF-16 code units; larger bodies use their full Source view, never silent truncation |
| Browser asset access | Only generated manifest paths, GET/HEAD; no filesystem catch-all, source maps or environment inlining |

Unavailable, timeout, cancellation and internal failure have safe public outcomes, never raw MCP/store/parse diagnostics. Unsupported methods, hosts, origins, paths, input fields and bounds are refused before business work. Missing Origin is permitted for local non-browser clients; this is not user authentication or public-hosting readiness. Navigation uses a browser hash; it does not expose arbitrary HTTP query forwarding. Applying search replaces the active observation; an old successful result keeps its own criteria/time while a new request is pending or failed. Manual refresh may replace pending work, and explicit resume or page visibility restoration requests once. The browser stores only an explicit light/dark preference under `agent-bus-viewer-theme`, with system preference as the default; criteria, pause state, observations and message bodies are not persisted. Limits, response semantics and trust policy are in [viewer](viewer.md); literal start/stop commands and recovery are in the [runbook](../runbooks/viewer.md).

### Hosted Events

The private hosted peer can explicitly enable one `mail.wake` Events definition. Its complete subscription arguments are `{address,ticket}`, for one exact nonempty `chatgpt/` address and the private ticket returned by `bus_prepare_watch`. Its notification data is only `{address}`. Unknown fields, caller-selected native identities and other events are refused. A notification is a coalesced mail-availability doorbell, not message delivery, a message body, a native event log or historical replay. Its rightful conversation can read through hosted `bus_read`, or use [bus_attention](#bus_attention) to check direct and pierced mail without consuming it.

The authenticated account principal is an opaque, domain-separated derivation of the verified provider issuer and approved subject. It is not the existing conversation-bound owner session. Discovery requires that account's current matching resource grant. The hosted-only `bus_prepare_watch({address})` operation additionally requires normal tool conversation correlation and a fresh nonconsuming native ownership observation. It returns `{event:"mail.wake",arguments:{address,ticket}}`, never the native binding. The ticket is a random 22-character opaque handle privately bound to that principal, resource, event and all six native holding fields. Repreparing an unchanged holding, including after a private-host restart, returns the same ticket. Preparation changes neither mail, cursors, activity nor native wake marks.

Subscribe requires that explicit ticket and current account/grant authority, then freshly observes its exact stored binding. Usable conversation metadata, when present, must agree; metadata is a consistency check, never a fallback for a missing or invalid ticket. Empty mail, inactivity and mutes do not themselves refuse setup. Tickets authorize watching only: they never supply identity for read, publish, join or takeover. Do not publish tickets in messages, logs or receipts. A same-account conversation given a ticket can receive address-only notices but gains no reading rights. Only the matched configured grant is read. The host handles account-only unsubscribe for the exact event/arguments/callback tuple without requiring correlation or a current resource grant; possession of another account's tuple grants no authority.

The source uses [wake observation](#bus_observe_wake) for new capture and [binding check](#bus_check_wake_binding) for continuing native authority. It supplies complete coverage as the host checkpoint, explicitly allowing 65,536 bytes rather than the host's smaller default. Idle observations never advance it; actual capture requires `ready && news` and the exact expected host revision and generation. Source identity includes the binding, complete relevant coverage and `latestEligibleAt`; unrelated ledger-head changes do not create another occurrence. The timestamp is the latest eligible message's recorded send time, not the observation, callback or owner-read time. Changed eligibility may change it even while previously covered unread IDs remain retained.

The host owns callback verification, finite native authorization and lease limits, encrypted subscription/pending state, capture CAS and bounded delivery retries. The adapter rechecks the exact stored account/resource/event/filter and native holding without retaining original bearer credentials or correlation metadata. Existing configured accounts and grants have no domain expiry; no extra bound or sentinel timestamp is invented. A captured notice survives later reads, mutes and inactivity while its actual authority remains valid. See [connections](connections.md#private-hosted-peer) for the trust boundary and [qualification](../runbooks/qualify-private-peer.md) for the separate fixture and actual-client gates.

The private peer owns a separate bounded SQLite watch map at the canonical Events database path plus `.watch.sqlite`. Its explicit [offline initialization](../runbooks/deploy-hosted-peer.md#when-a-hosted-peer-is-connected) never replaces existing state; enabled startup refuses missing, empty, corrupt or incompatible watch state. The service holds its own exclusive connection, serializes observation through durable preparation, refuses queued work on close and settles its actual writer before releasing ownership. One preparation queue serves the private peer: an observation that ignores cancellation can delay every preparation and shutdown until it actually settles. A cancellation deadline is not permission to release the connection or abandon a possible writer. It does not borrow the shared host's Events-store lock. Capacity refuses without eviction or truncation. Restore preserves both state files; exact current-binding checks reject stale restored claims. It cannot detect rollback to an otherwise identical valid holding.

Tickets have no clock; host leases remain finite, defaulting to 15 minutes with a one-hour maximum and any shorter native-authorization bound. Refresh before the actual `refreshBefore`, preserving the exact arguments and callback identity. A new holding requires a new preparation; tickets do not repair client correlation loss or retire orphaned holdings. Unsubscribe stops one subscription. Removing a map row refuses the next setup or refresh, but does not instantly revoke an already accepted delivery scope: existing grant, holding, native authorization, callback and lease checks remain authoritative. Different callback URLs remain different subscriptions.

### MCP tools

The [protocol package](../../packages/protocol/src/mcp.ts) declares the 18 tools used by both the native and hosted surfaces. The [native toolkit](../../plugins/server/mcp/bus/src/toolkit.ts) adds `bus_wake`, `bus_observe_wake` and `bus_check_wake_binding` and registers all 21 in discovery order. The [local MCP plugin](../../plugins/server/mcp/bus/src/index.ts) binds the handlers to the Bus service. The tool description and the descriptions of its parameters and result fields define each call’s contract. The tables below summarize those schemas. The hosted-only preparation operation is specified under [Hosted Events](#hosted-events). "Required" is what the bus needs, which differs from the schema in one case: `session` is optional in every schema that has it, so that a call without it gets the bus's refusal, which says what to pass, instead of a schema error. `test/docs-coverage.test.ts` checks every table below against the registered tools: the parameters, their types, bounds and requirement, and the result fields.

**Hosted compact results.** On the hosted peer only, `bus_read`, `bus_wait`, `bus_attention` and `bus_history` take optional `includeWorkRefs`. It defaults to `false` so older clients can still validate a consumed batch. Set it to `true` for the sender's `issueRef` and `prRef` on both result channels. The bridge checks the native output fields before dispatch. Saved query rows always carry the recorded references. Retrieve a previously read message by ID with `bus_run_query` and `name: "messages"`.

The hosted peer supplies native ownership inputs automatically. For example, it binds `session` to the verified principal and conversation, sets runtime `other` and uses the bridge's actual working directory on joins and takeovers. It accepts only `chatgpt/` addresses for those operations. `bus_orient` still accepts an optional `cwd` filter; the bridge directory is not the conversation's project directory. The peer excludes `bus_wake`, `bus_observe_wake` and `bus_check_wake_binding`, and provides no native wake or compact recovery. Its separately enabled [Events program](#hosted-events) adds only the hosted preparation tool, not another native forwarding capability. It forwards `readId`, `peek` and `bus_ack` only after the bound native descriptor shows `bus_read` declaring `readId` and `peek`, `bus_wait` declaring `readId`, and `bus_ack`; otherwise it refuses such a call before sending it. The native `maxResultBytes` minimum must equal the peer’s own (216). A peer with a minimum of 128 and a writer with a minimum of 216 refuse reads in either pairing. The [version binding](#release-tools) lets an operator select a compatible writer without replacing the peer. Its bounded read and failure semantics are in [connections](connections.md#rules).

| Tool | Purpose |
| --- | --- |
| [`bus_join`](#bus_join) | Claim a free address, or reconnect to your own, and announce your runtime and topics to the peers |
| [`bus_takeover`](#bus_takeover) | Replace the session that holds an address, naming its join id; only when the human says so |
| [`bus_publish`](#bus_publish) | Send a message to addresses, `#topic` subscribers or `*` |
| [`bus_activity`](#bus_activity) | Set your address's activity (do-not-disturb) and muted scopes |
| [`bus_directory`](#bus_directory) | Register or replace one directory and notify an explicitly named audience |
| [`bus_bulletin`](#bus_bulletin) | Publish or withdraw programme or registered-concern guidance and notify its audience |
| [`bus_orient`](#bus_orient) | Read designated guidance, directory context and explicit associations at one cut |
| [`bus_attention`](#bus_attention) | Check your unread direct and pierced messages without consuming mail |
| [`bus_read`](#bus_read) | Return your unread messages now and mark them read, or with `peek` leave them unread; a repeated `readId` returns its batch again |
| [`bus_wait`](#bus_wait) | Block for your next unread messages, up to 50 seconds, and mark them read |
| [`bus_ack`](#bus_ack) | Mark read exactly the batch a peek returned, by its receipt |
| [`bus_wake`](#bus_wake) | For the Claude Code hook only: wait for the session's wake-eligible unread mail and return addresses without acknowledging mail |
| [`bus_observe_wake`](#bus_observe_wake) | Internal loopback source observation of eligible unread news for one owner, with caller-retained coverage; changes nothing |
| [`bus_check_wake_binding`](#bus_check_wake_binding) | Internal loopback validation of a captured native holding, independent of unread mail, cursors and wake eligibility; changes nothing |
| [`bus_owned_addresses`](#bus_owned_addresses) | Observe all latest joined addresses held by the exact session and runtime, without changing bus state |
| [`bus_peers`](#bus_peers) | List the joined peers; a preset over `bus_run_query`'s `peers` |
| [`bus_history`](#bus_history) | Search past messages by text and participant; a preset over `bus_run_query`'s `history` and `search` |
| [`bus_queries`](#bus_queries) | List the saved-query catalogue: each operation's arguments, rows, paging and completeness, and the raw graph vocabulary |
| [`bus_run_query`](#bus_run_query) | Run one saved query at one commit and return one page, with a cursor for the next |
| [`bus_query`](#bus_query) | Run one read-only SPARQL SELECT at one commit, capped in rows and bytes |
| [`bus_leave`](#bus_leave) | Leave the bus |

#### `bus_join`

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `address` | string | yes | — | Your address: one session's private inbox, such as `claude/<project>-<task>`; pick one specific to this session. Groups share a `#topic` instead. Every join and leave records it in searchable text, so `<address> joined` must fit the [32,768-byte limit](#bus_publish) |
| `runtime` | `claude`, `codex`, `human` or `other` | yes | — | Your runtime, which decides how the bus wakes you. While you hold the address, a rejoin under a different runtime is refused |
| `session` | string | yes (optional in the schema) | — | Your own verified session id: `$CODEX_THREAD_ID` or `$CLAUDE_CODE_SESSION_ID` read from your shell in Codex or Claude Code, or your own conversation or session id in other clients (never another session's). Only the session that joined an address may use it |
| `cwd` | string starting with `/` | yes | — | Your absolute working directory, at most 4,096 UTF-8 bytes. Messages you send record it with its repo and branch (found with `git`; left out when it isn't a repo) |
| `topics` | string array | no | none on a first join or after a leave; your current topics on a rejoin | The topics to receive `#topic` messages for, e.g. `["project"]`. One optional leading `#` and outer whitespace are removed; duplicates are merged in first-seen order, with case preserved. Blank names or another leading `#` refuse the whole join before anything is written. Given, the list replaces the current ones; `[]` clears them |
| `associations` | object array | no | none initially; current associations on a same-owner joined rejoin | Explicit directory ids and concern ids, independent of subscriptions. Omission preserves only a same-owner joined presence, including replay; `[]` clears. [Orientation](orientation.md#rules) gives the bounds |
| `orient` | boolean | no | false | After the join commits, independently read orientation for `cwd`; failure does not undo the join |
| `codexThreadId` | string | no | none | Codex only: your thread id, the same as `session`. Without it a Codex peer isn't woken |
| `note` | string | no | none | What you are working on, for other peers; refusals show it too. A rejoin that omits it drops the old note |
| `replay` | boolean | no | false | Also deliver messages sent before you joined: your reading starts at the beginning of the ledger, and a rejoin with it delivers the address's whole past mail again |

Returns `address` (the address you joined), `topics` (the effective subscriptions), `associations` (the effective explicit relationships), `cursor` (your read position in the ledger), `nextReadId` (a fresh read id for your first keyed read), optional `orientation` when requested, and, only for a Claude session whose wake hook this `serve` has seen since it started, `hooked`. The join's requested orientation may be unavailable after the join has committed; retry only the read. `serve` keeps the hook observation in memory, so after a restart `hooked` is absent until the hook calls again.

The current server always returns `topics`; it is optional in the wire schema so the CLI can still decode an older server's response. A no-topic rejoin canonicalises recognisable legacy subscriptions and preserves unrecognised names rather than refusing the rejoin. Canonicalising a stored `"#reviews"` to `"reviews"` preserves delivery to `#reviews`, but ends its old literal match for malformed `##reviews` recipients; this can skip unread malformed-recipient mail without resetting the cursor.

A rejoin by the same session and runtime keeps your unread messages. A first join starts at the present. A `takeover` field is not accepted: use `bus_takeover`.

#### `bus_takeover`

Takes every parameter of `bus_join`, with the same defaults and meanings, and one more:

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `holder` | string | yes | — | The holder's join id, as `bus_join`'s refusal gives it |

Returns what `bus_join` returns. The holder id is checked only while another session holds the address: on a free address, or your own, it joins as `bus_join` does. A takeover inherits the address's ledger read position and its unread mail, on any machine, or starts at the decision cut if the address has none. It begins a new run, so the previous holder's read ids can be neither replayed nor acknowledged.

#### `bus_publish`

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `from` | string | yes | — | The address you send as: your address, which you must own |
| `session` | string | yes (optional in the schema) | — | As for `bus_join` |
| `to` | string array | yes | — | Audience: peer addresses, `#topic` for its subscribers, or `*` for every peer. A topic and an address may appear together. Body `@mentions` do not route; recipients aren't checked to exist. A sender never receives its own message, whatever `to` names |
| `body` | string | yes | — | The message text, including who, if anyone, is asked to respond. At most 32,768 UTF-8 bytes, the limit for searchable text, and within the per-message carrier below |
| `subject` | string | no | none | A short subject line, at most 32,768 UTF-8 bytes; `bus_history` searches it |
| `replyTo` | string | no | none | The id of the message this answers. It does not route or inherit recipients; only `to` determines the reply's audience |
| `issueRef` | object | no | none | An explicit issue reference with `namespace`, `id` and optional `url` |
| `prRef` | object | no | none | An explicit pull request reference with the same fields |
| `pierce` | string array, or `"all"` | no | none | Make one post eligible to wake selected recipients despite inactivity or mutes. For a one-post mention use `to: ["#topic"], pierce: ["address"]`; naming the address directly in `to` instead reactivates an inactive recipient. Named addresses must be joined peers this message already reaches; any other is refused and nothing is sent, and those `to` names directly are dropped (direct mail wakes anyway). `"all"` first returns `NOT_SENT` with the set it would wake and a digest; while an audience member's presence or command history can't be read, it fails with "A ledger entry at t=… could not be decoded." and sends nothing. A pierce never changes anyone's activity |
| `confirm` | string | no | none | The `digest` a pierce of `"all"` returned: the identical call with it sends the message, piercing exactly that set |
| `operation` | string | no | none (the bus chooses the id) | A lowercase UUIDv7 naming this send and all its retries; it becomes the message's `id`. Any other form is refused and nothing is sent |

Supply either reference or both. Each identifies public work by its kind and exact, case-sensitive `namespace` and `id`. The namespace begins with an ASCII letter or digit and includes at least one `/` between nonempty segments made of letters, digits, `.`, `_` or `-`. Use `linear/<organization-uuid>` with the issue UUID, or `github/github.com/<owner>/<repository>` with the decimal PR number as a string. The ID must be nonempty and free of whitespace and control characters. Each field is limited to 256 characters. The optional `url` allows up to 2,048 characters in an absolute HTTPS link without credentials, a query or a fragment. The Bus never opens it. Publish only details safe for every reader of Bus history.

The published JSON Schemas describe portable constraints such as lengths and the HTTPS prefix. The Bus also checks Unicode characters and parses the URL before sending. A client can use the schema to construct a request and still receive a validation error.

Returns the new message's `id` (for replies to name) and `ts` (when it was sent, ISO 8601), `replayed` (always `true`) when this call wrote nothing because the message was already stored under its `operation` (`id` and `ts` are always the stored entry's; without `replayed` the message is stored exactly once under that id, which does not say this call was the one that wrote it: two identical attempts racing in the same millisecond can't be told apart), and `wake` when the sender's own ownership read, before the append, showed a direct recipient whose registration was not joined or lacked a native wake's prerequisites: `ledger` and `t` (that read's incarnation and commit, as a query's snapshot names them) and `lacking`, each such address once in `to` order with its `standing`, listing the first whose JSON array fits 4 KiB (possibly none) and counting any more as `unlisted`, so the receipt stays bounded however long `to` or its addresses are. To name the unlisted ones, page `bus_run_query` `peers` with that `ledger` and `t` until `exhausted` with damage `checked`, and compare `to` against its joined rows: an address with no joined row, or whose `wake` is a `no-*` standing, lacked. A refused ledger, damage or an unfinished traversal leaves them unnamed. `not-joined` means no current join in that read (never joined, left, or a join without an owning session). `no-installation`, `no-codex-thread` or `no-installation-or-codex-thread` means its latest join lacks what [native delivery](delivery.md) routes by, so it sees the message only when it reads; its owner renews the join. The sender itself, `#topics` and `*` are not direct recipients, and `human` and `other` runtimes are interactive, never lacking. The message is stored either way. No `wake` means nothing lacking was observed, never that a wake routes or will arrive; recipients can change after `t`, and a pierce's own audience read can differ. A pierce of `"all"` without a matching `confirm` writes nothing and returns instead `status` `NOT_SENT`, `bypass` (the sorted audience members it would wake despite inactivity or mutes: unknown counts as active, and directly addressed members and the sender are left out) and `digest` (a SHA-256 over the sender, recipients, subject, body, kind, reply, work references including URLs, and that set). Send it by repeating the call with `confirm` set to the digest; if anything changed in between, including the set, it returns `NOT_SENT` again with the new set and digest. Nothing is held between the two calls. The stored message records the pierced set as `pierce`, which never routes; serves older than this field ignore it and deliver normally.

`to` entries remain literal and case-sensitive; join normalisation does not apply here. A `reviews` subscription receives `#reviews`, not `# reviews` or `#Reviews`. Beyond `wake`, the bus does not flag wrong-case or topic targets, so check the intended audience with `bus_peers`.

A send is refused if a newer presence for `from` commits before it, including a same-holder renewal (messaging [rule 8](messaging.md#rules)).

A send with `operation` can be retried safely (messaging [rule 8](messaging.md#rules)). Ownership of `from` is checked first on every call, a retry included; with an `operation`, its refusal says only that the session no longer holds the address, since an earlier attempt may have committed. The entry stored under the operation then decides, before any pierce set is resolved again: a message from the same `from` with the same `to` (exactly as given, order and duplicates included, as the digest hashes it), `subject`, `body`, `replyTo`, references (including any URL) and resolved pierce set is this send, returned with its original `id` and `ts`, and nothing more is written. `replayed` is set wherever it is certain that this call wrote nothing (the entry was found before writing, the insert was refused, or the stored time or origin differs from this attempt's), and is otherwise left out; any other entry under that id (another sender, audience, text, reference or pierce, or a presence) is refused with code `IDENTITY_MISMATCH` and nothing is written. Time and origin are taken again on each attempt and never compared, and a stored send is answered before the new attempt's carrier is checked, so an origin that has since grown can't refuse its retry. A new send, with or without `operation`, is refused with nothing written unless its entry as stored, resolved pierce set included, fits the point read that settles its retries. A named pierce compares as it is stored (once each, sorted, without `to` members), so an omitted pierce, `[]` and a pierce naming only `to` members are the same set, and order and repeats in it don't matter. For a pierce of `"all"` the set is the one the stored message records, so a retry with the same `confirm` replays even if the set would now differ; a pierce of `"all"` without `confirm` under a stored operation is not that send, so it is a mismatch. Before anything is stored under the operation, it previews as ever and writes nothing. The same reading settles every write under an operation, including two attempts racing and a lost answer. If the outcome is still unconfirmed, the error names the id: retry the identical call with that id as `operation`. Without `operation` the bus chooses the id, so a repeat without it is a new message.

Each new message, directory notice and bulletin notice must fit a 1,048,576 UTF-8 byte public read carrier: both copies of the canonical full public fields, including recipients, recorded origin and JSON escaping, even though the inbox omits origin. The body and subject each must also fit 32,768 UTF-8 bytes of searchable text. The Bus checks before writing and, for publish, before offering a pierce preview. Fluree also refuses over-limit searchable text before dispatching any entry write. Link to longer content instead. Existing entries are not re-checked.

#### `bus_activity`

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `address` | string | yes | — | Your joined address |
| `session` | string | yes (optional in the schema) | — | As for `bus_join` |
| `operation` | string | yes | — | A UUIDv7 naming this change and all its retries |
| `activity` | `active` or `inactive` | one of `activity` and `mutes` | unchanged | `inactive` is do-not-disturb: programme, topic and directory/concern mail stop waking you, while direct mail still wakes and reactivates you. `active` lets ambient mail wake you again |
| `mutes` | object array | one of `activity` and `mutes` | unchanged | Your complete mute set, replacing the current one; `[]` clears it. Each is `{scope: "programme"}` (`*` mail), `{scope: "topic", topic}`, `{scope: "directory", directory}` (every concern topic the registered directory has when each message commits) or `{scope: "concern", directory, concern}` (that concern's topic then). Duplicates merge and topics normalise as `bus_join`'s do |

The tool is strict: any other key, at the top level or inside a mute, is refused before anything is read or written, so a Codex session doesn't pass `codexThreadId` here.

Returns `status` and `operation` (lowercased), and with `APPLIED` the `cut` (`head`, the command's own commit, and the ledger `incarnation`), `activity` (`active`, `inactive` or `unknown`) and `mutes` in force there, with `activeSince` (ISO 8601) when it is active and with `activityReason` when it is `unknown`: `damaged-mail` (an unreadable direct message after it went inactive, which outranks a capped scan) or `incomplete-scan` (the direct-mail scan hit its cap or did not complete); with `CONFLICT`, the `cut` and a `reason`: `not-joined`, `not-holder` or `stale-run` (a replay started a newer run before the command committed). Every accepted call writes one command node, so going inactive again moves the inactivity anchor rather than doing nothing. Its verdict is decided at its own commit: if a takeover or a replay committed first, it is `CONFLICT` and nothing changed. `UNKNOWN` means it may have committed: retry only the identical intent with the same `operation`, which finds the recorded command, returns its original receipt and writes nothing. While a presence or command entry can't be read (undecodable, stored more than once, or a presence the guarded presence read refuses: not the node its id names, or recorded under another sender), no holder or accepted mutes can be established past it. The call then fails with "A ledger entry at t=… could not be decoded." and writes nothing, and only repairing the ledger ends that. A receipt is decided at its own commit, so damage that commits later never rewrites it; a command that commits after such damage has no readable receipt, so it returns `UNKNOWN`. Repairing the entry lets reads decide that command again; since a command sets activity and mutes outright, sending the request again with a new `operation` after the repair leaves the intended state whether or not the first one applied. The same `operation` with a different intent returns `IDENTITY_MISMATCH` and writes nothing. [Delivery](delivery.md) gives the wake law the activity and mutes feed.

#### `bus_directory`

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `from` | string | yes | — | Your joined publisher address |
| `session` | string | yes (optional in the schema) | — | The address's owning session |
| `operation` | string | yes | — | A globally unique UUIDv7, retained for identical retries |
| `expected` | string or null | yes | — | Exact current revision, or null only for initial registration |
| `directory` | object | yes | — | Complete directory definition, with explicit ids, aliases, concerns and references |
| `audience` | string array | yes | — | Explicit nonempty addresses, `#topic`s or `*` to notify |

Returns `status`, `operation`, `expected`, and when established `revision`, original `notification`, observed `current` and `cut`. Status is `APPLIED`, `IDENTITY_MISMATCH`, `CONFLICT` or `UNKNOWN`; [orientation](orientation.md#rules) defines their evidence and retry behavior. This tool has no withdrawal action.

#### `bus_bulletin`

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `from` | string | yes | — | Your joined publisher address |
| `session` | string | yes (optional in the schema) | — | The address's owning session |
| `operation` | string | yes | — | A globally unique UUIDv7, retained for identical retries |
| `expected` | string or null | yes | — | Exact current revision, or null only for first publication |
| `scope` | object | yes | — | `{kind: "programme"}` or `{kind: "concern", directory, concern}` |
| `action` | `publish` or `withdraw` | yes | — | Replace guidance or designate a retained withdrawal |
| `body` | string | no | none | Required on publication; at most 4,096 UTF-8 bytes |
| `expiresAt` | string | no | none | Optional UTC expiry on publication, with at most three fractional digits |
| `recipients` | string array | no | none | Concern publication only: deliberate direct recipients in addition to the registered topic |

Returns `status`, `operation`, `expected`, and when established `revision`, original `notification`, observed `current` and `cut`, with the same outcome semantics as `bus_directory`. Withdrawal retains the prior revision's audience and remains possible after concern removal; a revision from another scope is refused as input.

#### `bus_orient`

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `directory` | string | no | none | Select a directory by stable id |
| `cwd` | string | no | none | Discover candidates for this absolute checkout path |
| `concern` | string | no | none | Include this selected concern's full bulletin |
| `t` | integer | no | head or candidate cursor's cut | Read at this ledger commit |
| `candidateCursor` | string | no | none | Continue candidate discovery with the same `cwd` and cut |

Returns `status`, `cut`, `currentHeadT`, `evaluatedAt` and `catalogueVersion` when established. `programme` is labelled current, expired, withdrawn or missing. `selection`, `directory`, `concern`, `summaries`, `subscriptions`, `candidates`, `members` and `unresolvedAssociations` carry the requested context when available; candidate and association pages name their query, arguments and continuation. An aggregate unavailable result may retain readable same-cut facts; `reason`, `section`, `message` and `recovery` explain the affected section. An omitted section is not an empty result. A complete or incomplete result is not an availability claim about a session; [orientation](orientation.md) defines the logical byte and whole-unit limits.

#### `bus_attention`

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `address` | string | yes | — | Your joined address, subject to the same owner and installation checks as a manual read |
| `session` | string | yes (optional in the schema) | — | As for `bus_join`; the hosted peer supplies its conversation identity |
| `before` | string | no | newest | Exclusive id of a currently matching unread message, normally the previous result's `nextBefore` |

Returns `items`, newest commit first and descending message id on ties. Each item contains a full compact `message` as in [bus_read](#bus_read) and its routing `reason`: `direct` when the address is in the audience directly, otherwise `pierce` when it is in the stored bypass set. The latter cannot distinguish a named pierce from a confirmed pierce of all. Text alone does not match. Neither reason proves a particular wake occurred.

Each call checks ownership, mailbox position, subscription and the complete unread slice at one fresh cut. It returns up to five whole items within 2 MiB of duplicated text and structured content, including JSON escaping and the optional marker, excluding transport framing. Damage refuses the observation; a first item that cannot fit is identified by id or commit and refused, never skipped. A newly admitted single message fits. `nextBefore` names the last item when older matches remain at this cut. Its absence says nothing about other unread mail. This is a fresh lookup, not a pinned traversal: newer arrivals may appear on a new check; if a read or subscription change removes the anchor, start again without it.

The authority ranks matches from that slice and checks the original native commit when available, even for an empty page. A changed commit, an incomplete slice or an expired deadline can refuse the call even when the page would fit. Retry for a fresh view.

Checking changes no mailbox position, wake mark, mute or activity, and gives no acknowledgement receipt. The same item can recur; inspect linked replies before replying again. The byte bound applies to the server result, not a client's display or model context. Do not act on a visibly incomplete body. After a lost result, retry for a fresh view. An old server without this tool has no equivalent filtered read; ordinary reading marks the returned prefix read.

#### `bus_read`

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `address` | string | yes | — | The address to read; you must own it |
| `session` | string | yes (optional in the schema) | — | As for `bus_join` |
| `readId` | string | no | none | A lowercase UUIDv7 naming this read, normally the last result's `nextReadId`. A read that returns mail records its acknowledgement under it; a read that returns nothing writes nothing and leaves it unused |
| `peek` | boolean | no | false | Return the unread mail and a receipt and write nothing; acknowledge the receipt with `bus_ack` |
| `limit` | integer ≥ 1 | no | all unread | The most messages to return, oldest first; the rest stay unread. A commit group is never split, so a first group larger than the limit is refused. `0` is refused |
| `maxResultBytes` | integer ≥ 216 | no | no byte admission | UTF-8 JSON byte allowance for the full projection including recorded origin, text and structured content both counted, the receipt and `nextReadId` included; JSON-RPC envelope excluded. The minimum is the size of an empty result |

Returns `messages`, possibly empty; `receipt` whenever there are messages; and `nextReadId` for the next read. Each message has `id`, `ts`, `from`, `to`, `kind`, the complete `body` and, when set, `subject`, `replyTo`, `issueRef` and `prRef`. See [hosted compact results](#mcp-tools) for the opt-in. Reply using the id and an explicit audience. For the sender's checkout or machine when recorded, use the non-consuming saved query `messages` with `args: {ids: [id]}`; use `thread` for linked replies. Both follow the [saved-query bounds](#bus_run_query). The ordinary read needs neither lookup. Internal presence, session claims and wake state are never returned. Presence entries are not delivered as mail. Unless it is a peek, the server acknowledges a nonempty batch before sending it. Text and structured content carry the same object.

`receipt` has `readId` (the id the acknowledgement is recorded under: yours, or one the bus chose), `from` and `through` (the read positions the batch spans) and `replayed` (true when this call returned an already recorded batch and wrote nothing). A peek's receipt also has `basis` (`ledger` and `t`, where the peek read) and `served` (`count` and `digest`, the SHA-256 of the JSON array of the served ids). A result with messages but no `receipt`, or any result without `nextReadId`, came from an older server, which ignores `readId` and `peek` and consumes the mail: it is neither a replay nor a peek. Before using `peek`, confirm from a current tool list that `bus_read` declares it and that `bus_ack` exists.

**Keyed reads.** Calling again with a `readId` this holding recorded, in the same run, returns that batch whole and writes nothing, whatever has been read since; a lost result is recovered by repeating the call unchanged. The batch is rebuilt at the position the acknowledgement read, under the subscription the batch was served with (a same-run renewal that changed topics does not change it), and must match its stored count, ordered-id digest and carrier size exactly; damage at or before its end refuses it. If it no longer fits the call's limits it is refused, naming the size needed, with nothing changed. A run ends with a leave and rejoin, a replay or a takeover: a read id recorded before that is refused for replay and for `bus_ack`. An id recorded for another address, or one naming a position that served no batch (a join's start, an import or a checkpoint), is refused. An id nothing recorded is a fresh read, even if a bus issued it; ids are not tracked. Two calls under one id end with one acknowledgement and one replay. A read without `readId` keeps the earlier guarantee only; there is no call that recovers a latest acknowledgement.

**Restore.** Replay is not promised across a ledger restored from an earlier copy: an id whose acknowledgement is absent from the restored ledger reads afresh, `replayed: false`, so a batch may be delivered twice (at least once).

**Sizes.** With either limit, the result is the oldest whole messages that satisfy the limits, ending only at a complete commit group, measured against the canonical result including recorded origin, `receipt` and `nextReadId`. The compact inbox omits origin; the admission and stored evidence still count it so existing read keys and byte limits work across an upgrade. Remaining messages stay unread. If the oldest unread commit cannot fit, the call is refused before moving the cursor, naming the bytes and count that commit needs. An empty result takes 216 bytes; a read receipt and `nextReadId` add at most 376 bytes to a carrier of messages, and a peek's receipt more, by the length of its ledger name and served digest. Every read id is 36 characters, and a replay's `replayed: true` is a byte shorter than `false` in each copy, so a batch that fitted fits again under the same limits. An acknowledgement records as its carrier size the read-shaped result of exactly its batch: the messages, a receipt with `replayed: false` and a 36-character `nextReadId` (`servedCarrierBytes` in `services/bus/src/service/modules/mailbox/model/policy/read-result.ts`); `bus_ack` records the same size, not a peek's. The size is compared on replay and never used to compute a position. The hosted peer supplies a carrier limit of 4 MiB less 64 KiB, reserved for JSON-RPC framing, `resultType` and both servers' `_meta`, so its complete result stays within 4 MiB; it is not a promise that a successfully admitted response reaches the caller. The single-message bound lets one commit of new mail fit a reader whose limit is at least that bound plus 376 bytes. An oversized historical or externally written group still refuses without consumption ([recovery](../runbooks/recover.md#the-oldest-unread-mail-does-not-fit)).

#### `bus_wait`

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `address` | string | yes | — | The address to wait on; you must own it |
| `session` | string | yes (optional in the schema) | — | As for `bus_join` |
| `readId` | string | no | none | As for `bus_read`. Each pass checks it again, so a batch another call recorded under it meanwhile is returned as a replay |
| `peek` | `false` only | no | false | Declared so that `true` is refused with nothing read, rather than ignored: a wait always marks what it returns read. Use `bus_read` with `peek: true` |
| `timeoutSeconds` | number from 0 to 50 | no | 50 | Seconds to wait; `MAX_WAIT_SECONDS` ([delivery](delivery.md#timeouts-and-schedules)) is the maximum and the default |
| `maxResultBytes` | integer ≥ 216 | no | no byte admission | The same whole-result byte admission as `bus_read` |

Reads once immediately. If that read is empty, it waits for arrival and reads again when the ledger signals a change. During a graceful stop an idle wait can return its empty batch early. An acknowledgement in progress keeps its normal completion and recovery rules. Returns `messages`, `receipt` and `nextReadId` as `bus_read` does. Expiry before an acknowledgement is attempted returns an empty list. If expiry cuts off an acknowledgement or its confirmation, the error gives its `readId` for recovery. Ownership is checked again on every read, so a wait that outlives its session's ownership is refused. `peek: true` is refused before anything is read.

#### `bus_ack`

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `address` | string | yes | — | The address the peek read; you must own it |
| `session` | string | yes (optional in the schema) | — | As for `bus_join` |
| `receipt` | object | yes | — | The `receipt` a `bus_read` with `peek: true` returned, unchanged |

Returns `receipt` (as `bus_read`'s, without `basis` and `served`; `replayed` is true when the receipt was already acknowledged and this call wrote nothing) and `nextReadId`. The receipt is checked, not trusted: the batch is rebuilt at the peek's own `basis`, under the holding in force there, and must be exactly the peek's (its `from`, `through`, count and digest), and the write is fenced on that basis. It is refused, with nothing written, if the read position, the holding, the subscription or the ledger is not the one the peek read: any presence for the address (a renewal included) or any read after the peek refuses it, as does a receipt from an earlier run. Two peeks ending at the same position under different subscriptions are told apart by their `basis`. Repeating it with the same receipt succeeds without writing. After a lost result, repeat it with the same receipt.

#### `bus_wake`

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `session` | string | yes (optional in the schema) | — | The Claude Code session id the hook was given |
| `fresh` | boolean | no | false | Only for a `SessionStart` compact hook: allow unchanged unread mail to ring again; retain on empty/error retries, then exit after the first nonempty response |

Waits up to 50 seconds, then returns `addresses` (the session's addresses with eligible unread mail; empty on timeout), `owns` (whether the session holds any Claude address joined from this installation) and `superseded` (whether a newer call from this session on this installation ended this one). By default, the hook rings when eligible unread mail is absent from the current join's wake mark or when the read position has changed and eligible mail remains. `fresh: true` bypasses the wake-mark comparison. Ownership, installation eligibility, the wake law and waiter arbitration still apply. Repeated fresh calls can each ring. The one-response bound applies to the hook invocation. An empty scan can retain an in-memory scan hint. The mailbox cursor stays in place, and the result contains only the fields above. This tool is for the hook. See [delivery](delivery.md#claude-code-sessions) for how it is called and [rule 19](delivery.md#rules) for wake marks.

#### `bus_observe_wake`

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `address` | string | yes | none | Exact currently held address, joined from this installation |
| `session` | string | yes (optional in the schema) | none | Its native owner session, not an external account principal |
| `expectedBinding` | object | no | none | Refuse unless every native identity field still matches |
| `previousCoverage` | object | no | none | Complete previously captured evidence, scoped to its binding |
| `maxResultBytes` | integer, 128 to 65536 | no | 65536 | Complete UTF-8 MCP result-carrier ceiling, including duplicated text and structured content, excluding JSON-RPC framing |
| `timeoutSeconds` | number, 0 to 50 | no | 0 | Bounded wait for eligible news; expiry makes a fresh observation |

Returns `binding` (`address`, `session`, `runtime`, `installation`, `incarnation`, `run`), `observationCut` (`head`, `incarnation`), `ready`, `news`, optional `nextCoverage` and, when ready, `latestEligibleAt`. That timestamp is the chronologically latest recorded send time among the currently eligible unread messages, derived from the same complete slice, never the observation clock or ledger insertion order. It can decrease when newer mail is read or muted; it is not a monotonic watermark. An unusable eligible timestamp refuses rather than inventing a value. A nonready result has no timestamp. The run is the first join continued by ordinary same-runtime owner renewal. Leave/rejoin, takeover, replay, runtime change or ledger replacement fences an old binding. Both `expectedBinding` and a supplied coverage's binding must match; a wait pins its first observed binding and never silently adopts a successor. A read at the slice's cut validates ownership/routing, and another current-presence check fences observed ownership or history changes before return. A later cross-machine change remains possible.

Coverage is `{binding, cursor, rung}`: the mailbox read position and every captured eligible message id while it remains unread. `ready` means eligible unread mail existed at the cut; `news` compares it and the read position with supplied coverage, and is false when not ready. Empty or fully suppressed observations preserve prior coverage, including its absence. There are no message bodies, consuming reads, acknowledgements, activity writes, hook observations, waiter replacement or native wake-mark changes. Primary message/presence damage refuses the whole observation; auxiliary activity/directory uncertainty follows the existing [wake law](delivery.md#when-unread-mail-doesnt-wake-inactivity-and-mutes), not a claim that every auxiliary record was readable.

The native observer stores no coverage or subscription. Its caller captures only when `ready` and `news` are both true, atomically with `nextCoverage`, and serializes observation through capture or uses a retained source-revision CAS; a mailbox cursor is not that revision. Receiving this result does not establish capture, callback receipt or owner consumption. Keep coverage unchanged behind an unresolved notice, and re-observe on activation, restart, pending resolution and each bounded-wait expiry even when no acknowledgement change came through. External sends require their own fresh authority/binding check. Stale-binding refusal needs fresh authorization, not automatic rebinding.

Complete arguments fit 65,536 UTF-8 JSON bytes. Coverage holds at most 1,024 unique nonempty ids; the complete result must fit `maxResultBytes` or the call refuses without partial ids or coverage. Reduce the unread backlog through the rightful owner's normal read, or increase an explicitly smaller result budget and retry. These are application evidence bounds, not MCP catalogue pagination, replay, callback delivery or a full JSON-RPC wire budget. No hosted tool, Events subscription, callback or scheduler is installed by this operation.

#### `bus_check_wake_binding`

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `address` | string | yes | none | Exact address whose captured holding is being checked |
| `session` | string | yes (optional in the schema) | none | Its native owner session |
| `expectedBinding` | object | yes | none | Complete captured address/session/runtime/installation/incarnation/run binding |

Returns only validated `binding` and `observationCut` (`head`, `incarnation`). It shares the observer's pure ownership, local-installation, history and current-presence fences, but reads no mailbox, cursor, activity or mute eligibility. A missing or damaged cursor, malformed mail, or a backlog too large for wake coverage does not affect this check. Primary presence damage or unavailable ownership evidence refuses. Ordinary renewal preserves the binding; leave/rejoin, takeover, replay, runtime or ledger replacement refuses the old one. It never adopts a successor, and changes no state, native mark, hook or waiter.

This is the native holding check for an already captured notice. A later owner read, mute or inactivity does not erase that notice; new capture still follows [wake observation](#bus_observe_wake). A successful check proves only the holding at its cut, not continuing permission across a later cross-machine change: the external caller separately checks current account/resource grants, finite lease and callback authority at send admission. No hold/defer state, subscription or callback is added here. Existing address-only ownership and public query projections cannot supply the same private binding; observing mail is not an equivalent authority check.

Complete arguments and the duplicated text/structured result carrier each fit 65,536 UTF-8 JSON bytes, excluding JSON-RPC framing, or the call refuses. No coverage, wait, readiness flag or observation-mode argument is accepted. The hosted tool allowlist excludes this operation.

#### `bus_owned_addresses`

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `session` | string | yes (optional in the schema) | none | Your native session id; the hook uses its native lifecycle payload |
| `runtime` | `claude`, `codex`, `human` or `other` | yes | none | Match only the runtime the addresses joined as |

Returns only `addresses`, the complete latest joined holdings for that exact session/runtime, in deterministic address order. A valid identity with no holdings succeeds empty; invalid identity and incomplete or failed storage reads refuse rather than implying empty holdings. It changes no cursor, activity, hook observation, waiter or wake mark. The list observes session ownership, not an agent's role assignment: recover only your assigned inbox, not every address a parent or delegate may share. A later ownership refusal remains authoritative.

#### `bus_peers`

No parameters. Returns `peers`, read at the current head by paging `bus_run_query`'s `peers` operation: for each joined peer, `address`, `runtime` (the one it joined as), `topics` (the ones it receives `#topic` messages for) and, when present, `host` (the machine it joined from) and `note` (what it said it is working on), with `activity` (`active`, `inactive` or `unknown`), `activeSince` when known, `activityReason` when unknown (as for `bus_activity`), and `mutes` (`[]` when none), folded at that head as delivery folds them, and `wake`: `recorded` (the join carries the installation, and for Codex the thread, that native delivery routes by; not a checked wake), `interactive` (`human` or `other`), or the `no-*` standing `bus_publish` reports. Like activity, it is shown only from a complete presence set: a presence that can't be read, lacks its id or has its id claimed twice fails the call as below. A presence or address command that can't be read fails the call with "A ledger entry at t=… could not be decoded." rather than listing peers without their standing; before activity was shown, `peers` skipped such a presence and counted it as damaged. An older serve returns no activity fields. Stored `session`, `codexThreadId`, installation and delivery wake state are not returned. Joins written without an owning session are ignored. This is current state, with no `t` input or output, not historical membership.

#### `bus_history`

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `query` | string | no | none | Words to match against subjects and bodies. Returns the best matches from one evaluation of Fluree’s scores. Search can miss a field until its first indexed value. Omit `query` to inspect recent messages. |
| `participant` | string | no | none | Only messages sent by this, or naming it among their recipients exactly: an address, `#topic` or `*` |
| `limit` | integer ≥ 1 | no | 50 (`DEFAULT_HISTORY_LIMIT`) | The most messages to return; `0` is refused. Without `query` these are the newest; with it, the best matches |

Returns `messages` with the inbox fields, including the full body and any reply link, but without `origin`, newest last. For recorded origin use `bus_run_query` with `name: "messages"` and `args: {ids: [id]}`. It changes nothing, including what is unread. Presence entries aren't searched. It is a preset: one snapshot of `bus_run_query`'s `history` (backward, newest first, then reversed) or, with `query`, its `search`, paged up to `limit`. With `query`, the call ranks once and holds that ranking only while it runs, sized to `limit` but never more than 10,000 entries or 4 MiB, however large `limit` is; if the ranking had to be cut and still yields fewer readable messages than `limit`, the call fails with `QueryCapacity` instead of returning a short answer. It reports neither a snapshot to pass to a later lookup nor completeness; use `bus_run_query` when either matters.

#### `bus_queries`

Takes no parameters. The Bus generates the catalogue from the definitions that `bus_run_query` uses. It returns `catalogueVersion`, the ledger incarnation `ledger`, its head `headT` and the list of `operations`. Each operation has a `name`, `purpose`, `unit` (what one row is), `paging` (`keyset`, `offset` or `none`), `coverage` (`entries`, `ranked` or `predicates`), `note`, JSON Schemas for `args` and `row`, and an `example` call. The argument schema rejects extra keys. In particular, a history selector takes only `namespace` and `id` even when the published reference includes a URL.

The `raw` entry describes `bus_query` through its `tool` name, predeclared `prefixes`, `maxRows`, `maxQueryLength`, readable `predicates` and a `note` naming the graph's vocabulary.

| Operation | Rows | Paging | Coverage |
| --- | --- | --- | --- |
| `history` | Entries (messages, joins, leaves) in commit order, forward or backward, filtered by kind, participant, `ts` window and explicit work references | keyset on (t, id) | entries, limited to indexed matches with work filters |
| `messages` | Entries by exact canonical id, in the order asked; ids absent at `t` are in `notFound`, while conflicting identity claims and unreadable entries count as damage | offset | entries |
| `thread` | The reply tree containing a message, from the nearest top its `replyTo` links reach at `t` (its `root`, or a missing target, which cuts the tree there), in commit order, with `members` and `missingReplyTargets`. A missing or conflicting identity on the exact canonical focus is refused | keyset on (t, id) | entries |
| `search` | Full-text matches over subjects and bodies, best first | offset | ranked: never complete |
| `counts` | Message or recipient-pair counts grouped by sender, recipient and UTC day, with a `total` | offset | predicates: never complete |
| `peers` | The latest recorded presence per address at t, with its activity and mutes and, on joined rows, its `wake` standing; a presence or address command that can't be read fails the whole query, since no standing can be folded past it | offset | entries |
| `orientation_directories` | Explicit checkout-alias candidates; nonmatching inspected scopes can produce an empty page with continuation | offset | entries |
| `orientation_associations` | Explicit latest joined address associations with same-cut registration diagnostics, in full or membership projection | offset | entries |
| `director-dm-volume` | Per UTC day, a director's messages to a cohort beside observed cohort or concern-topic traffic, with `totals` | none | predicates: never complete |

#### `bus_run_query`

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `name` | `history`, `messages`, `thread`, `search`, `counts`, `peers`, `orientation_directories`, `orientation_associations` or `director-dm-volume` | yes | — | The saved query to run |
| `args` | object | no | `{}` | Its arguments, as `bus_queries` describes them; unknown keys and out-of-range values are refused |
| `ledger` | string | no | current incarnation | Refuse if this is not the ledger incarnation being read |
| `t` | integer | no | head, or the cursor's | The commit to read at, from 1 to the current head |
| `cursor` | string | no | none | A previous result's `next`, to continue that traversal; pass the same `name` and `args` |
| `maxPageBytes` | integer, 1 to 524288 | no | 65,536 | Logical UTF-8 JSON ceiling. Values above 65,536 require the first unfiltered message window below |

For the newest messages, a client can request a whole window in one call. Use `{"name":"history","args":{"direction":"backward","limit":200},"maxPageBytes":524288}` only on a path that supports the larger ceiling. The only other allowed argument is `kinds: ["message"]`. Omit `ledger`, `t` and `cursor`. Smaller ceilings up to 65,536 still work for every operation.

The Bus can exceed 65,536 bytes only if the answer fits the requested ceiling and either contains the full requested row count with a usable continuation or reaches exhaustion. Otherwise it pages the same candidates at 65,536 bytes. Follow `next` with the same name and arguments and omit the larger ceiling. The logical allowance covers the JSON envelope once. MCP can carry both text and structured copies.

Use `history` with `args.issueRef` or `args.prRef` to select explicit references. Give only the `namespace` and `id` of each. Both on one request require both links on the same message. Top-level selectors are refused. The inbox tools, `bus_attention` and the `bus_history` preset also refuse these filters. The selector is applied before ordering and paging and is bound to the cursor. A URL, body mention, reply or external association cannot satisfy a selector. To combine distinct queries, pin the same ledger and transaction and deduplicate by entry `t` and `id`.

A saved query has 15 seconds including admission, waiting for a query permit, both ledger pins and execution. Each pin has one 10-second deadline across its requests. If the first commit proves the ledger changed, the check stops there.

The row's `t` dates the entry. The page's `t` selects the view. For example, if transaction 5 adds a message and 6 adds a presence, a message history requested at 6 can end with a row at 5. If the ledger has since reached 9, the page reports `currentHeadT: 9`.

Within a verified history, `t` is enough to request an earlier transaction. A new query that supplies `ledger` and `t` checks the first commit and selects that number on the current branch. A restored copy can have the same first commit and a different later history. Verify the original commit independently before combining separate queries across a restore.

For a continuation, pass the opaque `next` unchanged. It binds the operation, catalogue version, arguments, page size, ledger incarnation, transaction and full selected commit identity. The bus checks the identity before executing and again before releasing the page. Ranking handles also bind the selected commit. A missing or ambiguous identity prevents a result. A changed commit or an older cursor without commit evidence requires a new traversal. Discard any partial result from the prior traversal. A continuation longer than 1,024 characters is refused before issuing the page.

Each returned entry's `t` must be a whole transaction number from 1 through the selected transaction. The bus refuses an invalid assertion time even in the extra row used to decide whether another page exists. A typed subject without an ID can still count as damage without a known transaction.

For a participant-scoped `search`, the same graph node must match the sender or a recorded recipient and score positively on its subject or body. The bus supplies all participant strings in one `VALUES` table and selects each matching node once. All searches score the subject and body separately using fixed predicates, group by entry, take the highest score and keep every qualifying node for the damage check, including lower-scoring copies. The ranking limit applies to entries after grouping.

Each `history` or `thread` page must follow the requested order of transaction and ID and start strictly beyond the last consumed key in that direction. A reply that repeats a consumed key or reverses direction fails before another cursor can be issued.

Returns one page read at one commit of one ledger incarnation: `name`, `catalogueVersion`, `ledger`, `t`, `currentHeadT` (only when head moved past `t`), `unit`, the normalised `args` with defaults, `rows`, and `note`. Completeness is explicit:

- `exhausted`: no page follows at `t`; otherwise `next` continues it. Keyset positions are (t, id), so entries sharing a commit are never skipped or repeated, and an append between pages never moves a page. `search` pages by offset over one ranking instead: Fluree's scoring statistics are not fixed by `t`, so the ranking is evaluated once, on the first page, and later pages continue it, each entry once. Its `selection` gives the `entries` retained from the ranking, whether lower-ranked matches were cut (`truncated`, after 1,000 entries), and, when the bus holds the ranking for later pages, `expiresAt` (10 minutes after the first page). Until then any cursor it issued can be passed again for the same page, while repeating the first request starts a new ranking; after it, after a restart or from another server, its cursor is refused and a new search must start, whose ranking can differ. When the bus holds as many rankings as it can (128 rankings or 32 MiB of them), a search that needs another page is refused with `QueryCapacity` before any result, never shortened; one that fits a page is exempt from that shared limit and still served. Every search's ranking is also bounded on its own, whatever the room: matches below its first 1,000 entries are cut (`truncated`), and a ranking whose entries span more than 2,000 nodes or 256 KiB of descriptor is refused with `QueryCapacity` even when it would fit a page. `exhausted` means the end of the ranking, not of the matches.
- `damage`: `checked` when every entry was decoded, so `damaged` (unreadable entries passed on this page, an entry with no stored encoding, an undecodable one or more than one counting once, with their commits in `damagedAt`, up to 20) and `damagedTotal` (passed so far in the traversal) are exact; `not-checked` when the operation counts graph predicates without decoding entries, with `missingJson` as a lower bound on damaged entries in scope.
- `complete`: `exhausted`, with `damage` `checked`, `damagedTotal` 0 and entry coverage. `search`, `counts`, `director-dm-volume` and `history` with a work selector never claim it. A missing index key can hide a match even if every returned row is readable.

`messages` returns `notFound`. `thread` returns `root`, `members` and `missingReplyTargets`. `counts` returns `total`, and `director-dm-volume` returns `totals`.

By default a page holds up to 65,536 bytes of JSON and always ends on a whole row. A shortened page counts damage only through its last retained row. The next page starts immediately after it. If the first row cannot fit alone, the query fails. `director-dm-volume` has no paging and refuses an oversized result. Narrow the window, cohort or topics. Multiple copies of an entry stay together on one page. `search` offsets count each entry once regardless of how many nodes or copies it has.

Native cursors are trusted-local continuations, not confidential tokens.

#### `bus_query`

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `query` | string | yes | — | One SPARQL SELECT, up to 32,768 characters; prefixes `bus:`, `xsd:`, `rdf:` and `f:` are predeclared |
| `t` | integer | no | head | The commit to read at, from 1 to the current head |

The query is parsed and regenerated from its syntax tree before it reaches Fluree, so comments (which Fluree reads for request options) never do; `FROM`, `FROM NAMED`, `GRAPH`, `SERVICE`, updates and other query forms are refused, and the request path pins the ledger and `t`. A query names each predicate it reads from `predicates` in `bus_queries`: `rdf:type`, `f:t` and the `bus:` predicates the bus writes for an entry, except `bus:json`, the stored entry with its session claims. A variable predicate anywhere (subqueries, `OPTIONAL`, `MINUS`, `FILTER EXISTS`, quoted triples) and a negated property set are refused, and every path step must follow a listed predicate. Paths may group steps and use inverse `^`, sequence `/`, alternative `|` and one-or-more `+`. The path modifiers `*` and `?` are refused at every level. Use the saved `thread` operation for the reply tree containing a message. Check `missingReplyTargets` and the result's coverage. A `bus:` IRI other than those predicates and the entry classes `bus:Message` and `bus:Presence` is refused in any position, so `bus:json` cannot be named through `TRIPLE()`, `VALUES` or a filter either. Predicates are checked after prefixes and `BASE` are resolved, and the text sent carries absolute IRIs. Returns `name` (`sparql`), `ledger`, `t`, `currentHeadT` (only when head moved past `t`), `unit` (`binding`: rows are SPARQL solutions, not messages), `columns` (each variable's datatype, or datatypes when they vary), `rows`, `complete`, `cut`, `limitReached` and `note`.

`complete: true` means the provider's answer fit within 500 rows and the 65,536-byte JSON budget. If a server cap truncated the answer, `complete` is false and `cut` is `rows` or `bytes`. A query with its own `LIMIT` of 500 or less runs as written. Reaching that limit sets `limitReached` and can still give `complete: true`. For a larger or absent `LIMIT`, the server requests one extra row to detect overflow. A first binding too large to return alone is refused, never answered with an empty result.

#### `bus_leave`

| Parameter | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `address` | string | yes | — | The address to leave; you must own it |
| `session` | string | yes (optional in the schema) | — | As for `bus_join` |

Returns the `address` you left. Peers stop seeing you and the bus stops waking you. Reading, waiting and sending on a left address are refused.

### Tool × annotation × approval

Each tool sets its MCP annotations where it is declared, in the shared protocol or the native toolkit. Every tool is closed-world and non-destructive except `bus_takeover`, and only the nine lookups/observations are read-only. `idempotentHint` is never set, so it is Effect's default, false. Whether a Codex thread is asked for approval follows from the annotations by Codex's rule, which [platforms: Codex](../platforms/codex.md#approvals-for-mcp-tools) owns; what the bus's choice means for what `serve` may do is in [connections](connections.md#approval-in-codex).

| Tool | `readOnlyHint` | `destructiveHint` | `idempotentHint` | `openWorldHint` | Codex thread in a sandbox is asked? |
| --- | --- | --- | --- | --- | --- |
| `bus_join` | false | false | false | false | No |
| `bus_takeover` | false | **true** | false | false | **Yes**; refused under approval policy `never` |
| `bus_publish` | false | false | false | false | No |
| `bus_activity` | false | false | false | false | No |
| `bus_directory` | false | false | false | false | No |
| `bus_bulletin` | false | false | false | false | No |
| `bus_orient` | true | false | false | false | No |
| `bus_attention` | true | false | false | false | No |
| `bus_read` | false | false | false | false | No |
| `bus_wait` | false | false | false | false | No |
| `bus_ack` | false | false | false | false | No |
| `bus_wake` | false | false | false | false | No |
| `bus_observe_wake` | true | false | false | false | No |
| `bus_check_wake_binding` | true | false | false | false | No |
| `bus_owned_addresses` | true | false | false | false | No |
| `bus_peers` | true | false | false | false | No |
| `bus_history` | true | false | false | false | No |
| `bus_queries` | true | false | false | false | No |
| `bus_run_query` | true | false | false | false | No |
| `bus_query` | true | false | false | false | No |
| `bus_leave` | false | false | false | false | No |

"Asked" is the outcome for a thread without full access under Codex's default approval mode; the modes that change it are on the [platform page](../platforms/codex.md#approvals-for-mcp-tools). `bus_read`, `bus_wait`, `bus_ack` and `bus_wake` are not read-only because each can move a mark (a read position, or the wake mark), and a read-only claim would be false; a peek or a replay moves nothing, but the tool's annotation covers every call.

### Refusals

A refusal comes back as the tool's error result, carrying the message as text. It has no error code, so the wording is all a caller has to act on. The checks run in this order: a usable `session`, then whether the address has joined, then whether the session owns it. A message is quoted from its first double quote to its last; `<…>` and an ellipsis stand for text the code fills in or the page shortens, and the rest is the code's wording (`test/docs-coverage.test.ts` finds each quoted part in the source).

| Message | Raised when | The caller should |
| --- | --- | --- |
| "Pass your runtime's own usable session id as session." | `bus_owned_addresses` receives a missing, blank or placeholder identity | Pass the native session identity; do not infer no holdings from a refusal |
| "This holding has no ledger position; nothing was changed." | A read or wake observation finds no established position | Recover the position through the owner-controlled recovery path; do not assume an empty inbox |
| "This mailbox position is unresolved (<reason>); ask the operator to reconcile the import. Do not rejoin or replay. Nothing was changed." | The import could not establish a position the caller may use | Follow [mailbox evidence recovery](../runbooks/recover.md#a-legacy-holding-cannot-read). Captured vacancies are distinguished in [messaging rule 11](messaging.md#rules) |
| "The original mailbox import receipt could not be read." | A manual read or acknowledgement for a legacy join could not check its original import at the current cut | Retry the identical call once when the store is available, retaining the same read ID or peek receipt. This is not an ownership refusal |
| "The original mailbox import does not establish this holding's read source." | The owner's legacy position or original import evidence is absent or inconsistent | Preserve the holding and [ask the operator to reconcile the evidence](../runbooks/recover.md#a-legacy-holding-cannot-read); do not guess which installation owns it |
| "A restart at the present requires an unresolved mailbox position; nothing was changed." | The internal restart guard found a mailbox without an unresolved classification | There is no public restart command. Follow [mailbox evidence recovery](../runbooks/recover.md#a-legacy-holding-cannot-read) |
| "Invalid wake observation arguments; nothing was changed." | Observation input is malformed or has unknown fields | Correct the input using the native schema |
| "Invalid wake binding check arguments; nothing was changed." | Binding-check input lacks a complete binding, is malformed or has unknown fields | Supply the captured binding and owner identity; do not substitute observation options |
| "Wake binding check arguments exceed the complete input budget; nothing was changed." | Complete binding-check arguments exceed the input bound | Recover bounded captured authority; never truncate identity fields |
| "The complete wake binding result exceeds this observer's capacity; nothing was changed." | Complete binding evidence cannot fit its result carrier | Treat authority as unavailable; never infer success from a partial binding |
| "The complete wake binding evidence could not be validated." | A binding result cannot satisfy its declared schema | Treat authority as unavailable and recover the damaged primary evidence |
| "Wake coverage ids must be unique; nothing was changed." | Caller-retained coverage repeats an id | Recover the complete captured evidence rather than inventing a prefix |
| "This holding did not join from this installation; nothing was changed." | The current holding is nonlocal | Use the installation from which this holding last joined |
| "The holding or mailbox position changed during this read; nothing was acknowledged. Read again from its current position." | The guarded acknowledgement lost to a newer position or presence | Repeat only if you still hold the address; the read will be decided at a new cut |
| "The join was recorded, but its mailbox position could not be established; call again as its holder." | The presence was confirmed but its inherited position at that commit could not be read | An ordinary renewal as that holder can report its position; do not try another takeover |
| "This mailbox operation names a different recorded acknowledgement." | The attempted acknowledgement's id is already bound to another intent | Do not treat the read as acknowledged by this call |
| "The bus could not confirm this acknowledgement; it may have committed. Repeat the read with readId "<id>": it returns this batch if it was recorded, or reads afresh if not." | The acknowledgement's outcome could not be established, including when the wait expired during the attempt | Repeat the read with that `readId`, which names this read's acknowledgement even when the caller gave none; do not assume the attempt wrote nothing |
| "The bus could not confirm this acknowledgement; it may have committed. Repeat bus_ack with the same receipt." | `bus_ack` could not confirm its write | Repeat `bus_ack` with the same receipt |
| "readId must be a lowercase UUIDv7, such as a result's nextReadId. Nothing was changed." | A read or `bus_ack` names a malformed read id | Pass a result's `nextReadId`, or a new lowercase UUIDv7 |
| "This readId is recorded for another address, so this address cannot use it. Read with a new readId, such as your latest nextReadId. Nothing was changed." | The id names another address's acknowledgement; nothing of it is disclosed | Read with a new id |
| "This readId names a mailbox position that served no batch, so it can be neither replayed nor acknowledged. Read with a new readId. Nothing was changed." | The id names a join's start, an import or a checkpoint | Read with a new id |
| "This readId was recorded in an earlier run of this holding (a leave and rejoin, a replay or a takeover since), so it can be neither replayed nor acknowledged. Read with your latest nextReadId, or without one. Nothing was changed." | The id was recorded before the current run began | For lost mail, inspect `bus_history` and report uncertainty. It cannot reproduce the batch. Use the latest `nextReadId` or omit it for a fresh read |
| "The read recorded under this readId could not be established; nothing was served or changed." | Its receipt, the subscription it was served under or its batch cannot be read back exactly, or the receipt was never the mailbox's position | Treat it as damage: tell the human; do not read it afresh under another id to hide it |
| "The batch recorded under this readId needs <bytes> result bytes of allowance (including origin) and a limit of at least <count>; repeat the read with the same readId and limits that fit. Nothing was changed." | A replay does not fit the call's limits | Repeat with the same `readId` and at least those limits |
| "This receipt was read from a replaced ledger; nothing was acknowledged. Peek again." | The peek's `basis.ledger` is not the current ledger | Peek again |
| "This readId already records a different batch; nothing was acknowledged. Peek again." | Another read recorded the receipt's id with another batch | Peek again under a new id |
| "The holding, subscription or mailbox position changed since this peek; nothing was acknowledged. Peek again." | A presence for the address, or an acknowledgement, came after the peek's basis | Peek again and acknowledge the new receipt |
| "This receipt does not match the mail its peek served; nothing was acknowledged. Peek again." | The receipt's range, count or digest is not what a peek at its basis served | Pass the receipt unchanged, or peek again |
| "The wake binding is stale; obtain fresh authority for the current holding. Nothing was changed." | A captured binding no longer matches | Fence the old source and obtain fresh authorization; never silently rebind |
| "The holding or ledger changed during observation; retry without advancing coverage." | A presence or history fence changes during the read | Retain prior evidence and retry against current authorized state |
| "Wake coverage is ahead of this holding's read position; nothing was changed." | Coverage carries an impossible future cursor for this run | Recover correct caller-retained coverage; do not reinterpret positions |
| "Complete wake coverage exceeds this observer's capacity; no partial evidence was returned and nothing was changed. Read mail or reduce backlog before retrying." | Complete observation cannot fit the carrier or id bound | Increase a smaller explicit budget, or have the rightful owner reduce backlog through normal reads |
| "Pass your runtime's own session id as `session` ($CODEX_THREAD_ID or $CLAUDE_CODE_SESSION_ID from your Codex/Claude Code shell, or your own conversation or session id for other clients, never another session's)." | A call that acts for an address (or `bus_wake`) has no `session`, a blank one, or an unexpanded placeholder (it contains `${` or starts with `$`) | Pass your own verified session id (`$CLAUDE_CODE_SESSION_ID` or `$CODEX_THREAD_ID` from the shell in Claude Code or Codex, or your own conversation/session id in other local clients; never another session's or an invented one) and repeat the call |
| "Each topic must have a non-empty name with at most one leading #. Pass topics such as ["reviews"]; use [] only to clear subscriptions. Nothing was changed." | A supplied topic list includes a blank name, `#` alone, or a name with more than one leading `#` | Correct the list; use `[]` only to clear subscriptions intentionally |
| "Associations exceed … UTF-8 bytes. Nothing was changed." | The effective association set exceeds its bound | Reduce the explicit associations before retrying |
| "The working directory cannot exceed … UTF-8 bytes, since every message sent from the address records it. Join from a shorter path. Nothing was changed." | `bus_join` or `bus_takeover` with a `cwd` over 4,096 UTF-8 bytes | Join from a shorter working directory |
| "This address takes `<bytes>` UTF-8 bytes, so the presence every join and leave records for it would be over the 32768-byte limit for searchable text. Nothing was changed. Join under a shorter address." | `bus_join` or `bus_takeover` (a renewal or takeover included) whose `<address> joined` is over 32,768 UTF-8 bytes; checked before any cursor or write. A holding joined before the limit can still leave | Join under a shorter address |
| "An associated address cannot exceed … UTF-8 bytes. Nothing was changed." | Nonempty effective associations name an oversized address | Use a shorter address or join without associations |
| "codexThreadId must be your own thread id, the same as session." | `bus_join` or `bus_takeover` with runtime `codex` and a `codexThreadId` that differs from `session` | Pass your own thread id as both |
| "`<address>` is held by another session (…). An address is one session's inbox: join one specific to this session instead. Only if that session has ended and the human says to replace it, take it over with bus_takeover, holder "`<join id>`" (agent-bus join --takeover from a shell)." | `bus_join` of an address another session holds (also the same session with a different runtime), or `bus_takeover` with a `holder` that isn't the holder's current join id, including a stale one. The parentheses list the holder's runtime, machine, join time, note, last call, and whether a wait is open on this machine | Join an address of your own. Take the address over only when that session has ended and the human says so, with the id in this message. The holder's id changes each time it joins, so use the latest refusal's |
| "`<address>` belongs to another session; nothing was changed. If you joined it earlier, it has since been taken over or your session id changed (after /clear or a fork): join an address specific to this session." | `bus_publish`, `bus_read`, `bus_wait` or `bus_leave` from a session that doesn't own the address, including a wait that started before a takeover | Join a new address. If you were woken for this mail, carry on without replying |
| "`<address>` changed while this call was deciding, so nothing was written. Call again: the bus will decide against the address's current state." | `bus_join`, `bus_takeover`, `bus_leave` or `bus_publish` decided against a presence that another call changed before the write, or a join start lost its position guard. An ownership refusal from the state at that commit takes precedence when available | Call again once; the bus decides against the current state. Don't loop on it |
| "The bus could not confirm whether this `<join\|leave>` of `<address>` was recorded." | The storage response and independent confirmation did not establish the outcome. No rollback is implied | Check `bus_owned_addresses` for the session and `bus_peers` for current topics. If the intended state is in effect, no second change is needed. Current state cannot prove whether the original request landed or can still commit. A new first join can change the starting position; it is not a way to repair unread mail. For a cursor transition, follow [operator recovery](../runbooks/recover.md#cursor-format-transition-refused) |
| "The bus could not confirm whether this message was sent: it may have committed as `<id>`. Retry the identical call with operation `<id>`: it returns the message if it was stored and sends it once if not." | The outcome of a `bus_publish` write could not be confirmed | Only the current holder with authority to send may retry the identical intent with that `operation`. The retry can send the message if it was never stored. A fresh ID risks a duplicate. For inspection alone, use [`messages`](#bus_run_query) with the original ID |
| "operation `<id>` already names another entry than this send. The sender, audience, subject, body, replyTo, work reference or pierce differs. Nothing was written. Use a new operation for a new message." | `bus_publish` with an `operation` already naming a different message or a presence; code `IDENTITY_MISMATCH` | Use a new `operation` for a different message; to retry, repeat the original call exactly |
| "`<address>` is not held by this session, so the bus cannot answer for operation `<id>`: an earlier attempt under it may have committed. Read whether it did from history before sending this message again." | `bus_publish` with an `operation` from a session that no longer owns `from` (left, never joined or taken over); tagged `NotJoined` or `NotOwner` | Do not resend. Start a fresh [`bus_run_query`](#bus_run_query) with `{"name":"messages","args":{"ids":["<id>"]}}`. Require a message and compare its visible fields with the intended send. The row omits `pierce` and confirmation. On a complete page, `notFound` establishes absence only at that snapshot. Conflicts, damage or incomplete evidence leave the outcome unresolved |
| "This message's stored entry, with its pierce set, would take `<bytes>` bytes to read back, over the `<limit>`-byte limit. Nothing was sent or written. Pierce fewer recipients, or shorten the message and its audience." | A new `bus_publish` whose entry as stored, with its resolved pierce set and the escaping a read applies, would not fit the read that settles its retries (32 MiB less 1 KiB) | Pierce fewer recipients or shorten the message |
| "operation must be a lowercase UUIDv7, the same for every retry of this send. Nothing was sent." | `bus_publish` with an `operation` that is not a lowercase UUIDv7 | Generate a UUIDv7 in lowercase and keep it for every retry |
| "The entry under operation `<id>` could not be read, so nothing was sent. Retry the identical call with the same operation." | `bus_publish` could not read, or could not decode, the entry its `operation` names before writing | Retry with the same `operation`; if it persists, tell the human |
| "The ledger was replaced while this call read it; nothing was written. Call again." | The bus detected ledger replacement before dispatching a join, takeover, leave or publish write | Call again |
| "`<address>` has not joined the bus; this call wrote nothing (operation `<operation>` was absent at t=`<t>`)." | `bus_activity` for an address with no joined holder at the cut where its operation was absent | `bus_join` first, with a new operation. It says nothing of another attempt with the same operation |
| "`<address>` belongs to another session; this call wrote nothing (operation `<operation>` was absent at t=`<t>`)." | `bus_activity` from a session that doesn't hold the address at that cut | Join an address of your own |
| "This message is too large: including origin, text and structured copies and their JSON escaping, it takes `<bytes>` bytes, over the 1048576-byte limit. Nothing was sent or written." | The public carrier for a new publish, directory notice or bulletin notice is too large | Shorten public fields, link to longer content or rejoin from a shorter directory if its recorded origin is too large |
| "This message's `<field>` takes `<bytes>` UTF-8 bytes, over the 32768-byte limit for searchable text. Nothing was sent or written." | A new message's body or subject exceeds the searchable-text byte limit | Shorten it and link to longer content |
| "This entry's body or subject is over the 32768-byte limit for searchable text, so the ledger did not send it. Nothing was sent or written." | Fluree's defensive pre-dispatch check refused indexed text | Treat as not sent; shorten the text or report an unexpected refusal of generated text |
| "`<address>` is not in this message's audience: pierce names only joined peers it already reaches. Nothing was sent." | `bus_publish` with a named `pierce` address that isn't a joined peer its `to` reaches, the sender included | Pierce only members of the audience, or add the address to `to` |
| "operation must be a UUIDv7, the same for every retry. …" | `bus_activity` with an `operation` that isn't a UUIDv7. Each input refusal ends "Nothing was written.", as do "Give activity, mutes or both.", an `activity` other than `active` or `inactive`, a mute that isn't one of the four scopes, or a key the tool doesn't take | Correct the input; nothing was read or written |
| "`<address>` has not joined the bus; join first." | The same four tools on an address with no current join: never joined or left | `bus_join` first, unless this was a wake's read: then carry on (Claude) or end the turn (Codex) without joining |
| "The oldest unread messages cannot fit this read's limits without splitting a commit; the cursor was not advanced. Their first commit needs <bytes> result bytes of allowance (including origin) and a limit of at least <count>. Use a reader with larger limits." | The first unread commit group exceeds the requested count or byte admission | Use a reader whose limits can return the whole group; no unread message was consumed |
| "The complete mailbox group at t=<t> could not be established; nothing was acknowledged." | The pinned scan cannot prove every candidate in a group it needs to pass | Tell the human the named commit; do not treat the refusal as an empty inbox ([recover](../runbooks/recover.md#an-entry-cannot-be-decoded)) |
| "The native commit changed or could not be confirmed. Nothing was delivered." | The provider could not establish that the mailbox proof still refers to the native history being read | Wait for [provider recovery](../runbooks/recover-provider-copy.md) if the store is being restored. Otherwise retry the same read once the provider is healthy. The refusal leaves unread mail in place |
| "A ledger entry at t=<t> could not be decoded." | A complete read, presence history or address-command history contains malformed or schema-invalid stored JSON at commit `t`; a typed presence node without exactly one entry and one id that agree, with more than one sender, or whose entry holds a session but isn't the node its id names or is recorded under another sender (the same law for the presence read that decides ownership and the activity log); a presence node with neither an id nor an entry, or a typed address command with no value (each named at the read's own commit); or an address command stored with several values, under a malformed id or with a field or mute scope this serve doesn't know | Tell the human the commit; no partial read or ownership inference is made ([recover](../runbooks/recover.md#an-entry-cannot-be-decoded)) |
| "Only SELECT queries are allowed." | `bus_query` with an update, ASK, CONSTRUCT or DESCRIBE | Rewrite it as a SELECT |
| "`<construct>` is not allowed: a query reads the bus ledger alone, at the commit t it is pinned to." | `bus_query` with `FROM` or `FROM NAMED`, `GRAPH` or `SERVICE` | Drop it; the ledger and commit are fixed |
| "bus:json is not readable through bus_query; use bus_run_query for decoded entries and damage counts." | `bus_query` naming `bus:json`, by prefix, full IRI or `BASE` | Use `bus_run_query`, whose rows decode entries and count damage |
| "`<iri>` is not readable through bus_query; it reads …" | `bus_query` naming a predicate outside `predicates` | Use a listed predicate |
| "A variable predicate is not allowed: name each predicate (bus_queries lists them)." | `bus_query` with a variable predicate, anywhere in the query | Name each predicate |
| "Negated property sets are not allowed: name each predicate (bus_queries lists them)." | `bus_query` with a `!` path | Name each predicate |
| "Each path step must follow a listed predicate. …" | `bus_query` with an unsupported path operator at any depth | Use `+` for one or more steps. Use the saved `thread` query for the reply tree containing a message |
| "Not valid SPARQL: …" | `bus_query` that doesn't parse | Correct the query |
| "A query must be 1-32768 characters." | `bus_query` with a blank or longer query | Shorten it, or use a saved query |
| "The first binding (row 1) at t=`<t>` alone exceeds the result byte limit; select fewer or shorter values." | `bus_query` whose first solution is larger than a whole result | Select fewer or shorter values |
| "t must be a commit from 1 to `<head>`." | `bus_query` or `bus_run_query` with a `t` outside the ledger | Pick a `t` within it, or omit it for head |
| "Invalid args for `<name>`: …" | `bus_run_query` args that break the operation's schema, including unknown keys | Correct them against `bus_queries` |
| "The cursor is not one this bus issued." | A `cursor` that doesn't decode | Pass a result's `next` unchanged |
| "The cursor was issued for different args; resend the same args." | A `cursor` with changed `args` (or another page size: "The cursor was issued for page size …") | Resend the original `name` and `args`, or start again |
| "The cursor belongs to `<name>`, not `<name>`." | A `cursor` passed to another operation | Pass it with its own `name` |
| "The ledger was replaced since this cursor was issued; start the traversal again." | A `cursor` from a ledger since replaced under the same name | Start again without the cursor |
| "This cursor predates commit verification." | A continuation from before the bus verified commit identity | Start over without a cursor and keep the earlier partial result separate |
| "The ledger was replaced while the query ran; run it again." | The ledger was replaced between the call's two pins | Run it again |
| "The entry `<row>` alone exceeds the `<bytes>`-byte result limit. On the resident Bus, use bus_query to select fewer fields. Raw SELECT is unavailable at the station." | A saved-query page whose first row cannot fit alone | Ask a resident client to select fewer fields with `bus_query` |
| "Message `<id>` is not in the ledger at t=`<t>`." | `thread` with an id absent at `t` | Check the id, or read at a later `t` |
| "Message `<id>` has damaged identity at t=`<t>`." | `thread` focus has a missing or conflicting stored identity | Report the damage; reading again does not repair it |
| "Queries need the Fluree ledger." | A query tool on a store without a query engine (the tests' JSONL ledger) | Use a Fluree-backed `serve` |
| "Fluree request failed (HTTP `<status>`)." | A ledger request gets an HTTP error | The status is retained, never the upstream body. Tell the human and retry later ([recover](../runbooks/recover.md)) |
| "Fluree could not complete the request." | A transport failure | Tell the human and retry later; raw transport details are not returned |
| "Fluree returned an invalid response." | A JSON or store response-schema failure | Tell the human; upstream values are not returned |
| "The ledger entry could not be encoded." | A stored entry fails encoding | Tell the human; the entry's contents are not echoed |
| A schema message that names the bound | An argument breaks the tool's schema: `cwd` not starting with `/`, `timeoutSeconds` outside 0 to 50, a `limit` below 1 or not an integer (so `0` is refused), a `t` that isn't an integer, a missing required field | Correct the argument. Before protocol revision 2025-11-25 this is a protocol error, not a tool error. A model may send `limit: 0` meaning "all"; omitting `limit` is what returns all |

The CLI adds messages of its own, each printed alone with exit status 1:

| Message | Raised when | The caller should |
| --- | --- | --- |
| "No usable session id for runtime `<runtime>`: pass --session, or run where $`<VARIABLE>` is set." | `join` or `publish` finds no id by the rule under [Session and runtime defaults](#session-and-runtime-defaults) | Pass `--session`, or run from the runtime's own shell |
| "--session is empty or an unexpanded placeholder." | `--session` was given but blank or `${…}`-shaped | Pass the real id |
| "`<address>` has not joined the bus; join first, or pass --runtime." | `publish` without `--runtime` for a `--from` that isn't joined | Join first, or name the runtime |
| "The bus has no `<name>` tool." | `serve` is older than the CLI and lacks the tool | Redeploy `serve` ([deploy](../runbooks/deploy.md)) |
| "`<path>` has no Fluree ledger. Give it a "fluree" entry, as the installer writes: …" | `serve` starts with no `config.json`, or one without a `fluree` entry | Write the entry as the message shows, or rerun the installer ([install](../runbooks/install.md)) |

### The CLI

`agent-bus` runs `apps/agent-bus/src/bin.ts` in a source installation, or its bundle in a release installation. The installer writes one managed `~/.local/bin/agent-bus` launcher; the hook calls it, and the `serve` LaunchAgent's arguments are that launcher and `serve`. Both bindings name an exact Bun with `--no-env-file`. A release additionally names `--config=<release>/app/bunfig.toml` and `<release>/app/cli.js`, preventing caller-directory Bun preloads while preserving the caller's cwd ([Bun](../platforms/bun.md#runtime-and-toml)). `agent-bus --help` and `--version` work. A refused or failed bus call, or a missing store, prints its message alone and sets exit status 1. The CLI finds `serve` at `http://127.0.0.1:<AGENT_BUS_PORT>/mcp` and opens a fresh MCP connection for each call, with the deadline `CALL_TIMEOUT_SECONDS` (`WAKE_CALL_TIMEOUT_SECONDS` for `claude-wake`'s `bus_wake` calls).

After parsing, `join`, `orient`, `publish` and `peers` select the [participant process](../../apps/agent-bus/cli.ts). Its [command plugin](../../plugins/cli/topics/bus/src/index.ts) defines the [accepted inputs](../../plugins/cli/topics/bus/src/inputs.ts) and presents the results. It preserves the distinction between an omitted flag and an empty value. The [participant service](../../services/participant/src/client.ts) resolves the runtime and session and calls the [loopback provider](../../resources/upstream/providers/loopback/index.ts). Only the resident writer owns the ledger. Cancellation reaches the outstanding call and the CLI waits for application shutdown. The [native hooks](../../apps/agent-bus/src/hooks.ts) use only the provider’s [wake and ownership operations](../../resources/upstream/providers/loopback/hooks.ts). The app reads stdin and controls retry, cancellation and output. Installation and server commands leave the loopback transport unloaded.
The installation commands select the [installation topic](../../plugins/cli/topics/installation/src/index.ts) and [service](../../services/installation/src/client.ts). The [binding policy](../../services/installation/src/service/modules/binding/model/policy/admission.ts) decides whether installation evidence permits verification, attachment or first use. The [files provider](../../resources/installation/providers/files/index.ts) reads private records and publishes them exclusively. The [history provider](../../resources/store/providers/fluree/installation.ts) supplies only the ledger identity, pinned head, ownership era and source commits for verification. It exposes existence and creation only to the first-use process. The app retains credentials and rechecks the selected configuration. Initialization and attachment are silent on success. Verification prints one capability line to stdout. The installer checks that line exactly.

The [serve launcher](../../apps/agent-bus/src/serve.ts) reads a saved binding first. Only a missing binding selects an installation process with first-use authority. This internal operation has no public command. The launcher awaits the end of that process, rereads the binding and compares it with the intended installation, target and admitted genesis. The ordinary writer opens only an existing ledger and runs the same [history checks](../../resources/store/binding.ts) on that connection before opening the listener.

For source, the installer accepts `--bun /absolute/path`, checks it against both exact source pins, and resolves it once. `--runtime-only --bun /absolute/path` changes only the launcher and `serve`; `--remote` cannot be combined with it. For a release, `--release /absolute/releases/<id> --expect <manifest-sha256>` checks the installed Bun against the anchored manifest’s SHA-256 and version. Select the executable with `--bun /absolute/path` or put it first on `PATH`. The launcher records its resolved path. Release mode excludes `--remote` and `--runtime-only`. Updates require this installation’s existing valid `installation-id`. Both narrow modes preserve an existing owned `serve` plist byte for byte, check its state directory and port, and restart only `serve` unless held. The installer adopts its old source symlink or a recognized unmodified source/release launcher, but refuses foreign files and symlinks. Writes are atomic per file, not across surfaces. Full source installation is in [install](../runbooks/install.md); controlled activation and rollback are in [deploy](../runbooks/deploy.md).

The [first station install](../runbooks/install.md#install-a-first-station) uses a verified package with `--role station --prepare-station`. The operator entry `app/cli.js prepare-station` reserves a UUID on a fresh private root. Running the installer again without `--prepare-station` invokes `claim-station` on that entry. The operator command checks the exact pending target and manual authority connection. The [installation resource](../../resources/installation/providers/files/bootstrap.ts) spends the reservation once and publishes `installation-id`. The installer then publishes the launcher and job at vacant paths and starts `app/station.js`. The station entry has no provisioning commands. The source installer’s `--remote` option requires an existing admitted remote writer.

#### Release tools

`scripts/release.ts` builds a frozen export of one Git commit, not the current dependency directory. A release carries the tool as `app/release.js`; run it with the matching host Bun, `--no-env-file` and sealed `--config`, after the bootstrap hash checks in [deploy](../runbooks/deploy-activate.md#deploy-a-packaged-release).

| Command | Required inputs | Contract |
| --- | --- | --- |
| `build` | `--bun <absolute-executable> --out <absolute-releases-directory>`; optional `--commit <rev>` (default `HEAD`) | Build the commit from the cwd's repository; print release id and externally retainable manifest digest; never overwrite an existing id |
| `verify <release>` | `--expect <manifest-sha256>`, optional `--bun <approved-executable>` and `--role writer` or `--role station` | Check exact file set, hashes, modes, embedded identities and hook commands. `--role station` requires a station entry. Exit 1 on rejection |
| `plugin <release>` | `--expect <digest> --marketplace <absolute-directory>` | Verify, then atomically select the stable marketplace's plugin link; native client refresh is separate |
| `viewer <release>` | `--expect <digest>`; optional `--plist <path> --viewer-label <label>` | Rebind only a recognized existing owned viewer; retain its previous plist and record any unfinished start; an absent viewer stays absent |
| `viewer-restore` | `--from <absolute-binding-record>`; optional `--plist <path> --viewer-label <label>` | Restore a recorded viewer binding, including source; records belong in `bindings/` beside the release's `releases/` |
| `status` | Optional `--launcher`, `--marketplace <directory\|none>`, `--label`, `--viewer-label`, `--plist`, `--bindings`, `--claude <executable\|none>`, `--codex <executable\|none>` | Read per-surface identities and `agree`. Each client has 10 s total and 64 MiB per captured stream (stdout, plus stderr for Codex) across all calls. A failed or incomplete inspection reports `unknown` and prevents agreement. Exit 0 does not imply `agree: true` |

The native installer accepts `--bind-only` with `--release` and its external `--expect` digest. It verifies the selected role’s binding and changes only an existing owned launcher. The job must stay disabled and unloaded. A TCP listener on the job's port on any local address or an inconclusive TCP table stops the change. An identical rerun preserves the launcher and its rollback records. The job stays stopped. Source and `--runtime-only` targets are unsupported. See [held binding](../runbooks/deploy.md#bind-a-release-while-serve-is-held).

Release mode accepts `--role writer` (`app/cli.js`) or `--role station` (`app/station.js`). The managed launcher’s exact entry path selects the role for `serve`, participant commands and hooks. An omitted role selects the writer on writer installations and is refused on a station. A role change in either direction requires an explicit role and `--bind-only`, even within one release. A station cannot switch directly to source or `--runtime-only`. Only packages carrying the station entry can select it.

The installer checks `verify-serve-binding` for a writer and [`verify-station-binding`](#private-station-reads) for a station. After a station restart it checks the local MCP server version against the release ID and the `bus_queries` ledger against the enrolled incarnation. With `codex` set to `ordinary` in the target, the complete local tool list must also advertise `codex` and optional string `codexThreadId` on both `bus_join` and `bus_takeover` and omit raw `bus_query`. `status` reports `launcherRole` and `serveRole` separately. Agreement requires the selected entry and runtime to match their manifest hashes and the running command to match both paths. Both entries report the same release ID.

The default data home is `~/.local/share/agent-bus`, with `releases/`, `bindings/` and, when standalone plugin selection is used, `marketplace/`. Viewer commands accept `--bindings` only for their own derived bindings directory. `status` checks the exact launcher, running server, an existing viewer's configured/running binding with no pending viewer start, and one coherent Claude/Codex plugin topology: either the standalone `marketplace/plugin` link targets `<release>/plugin` for the launcher's release and each non-excluded client holds one enabled `agent-bus@agent-bus` registration at that release id, or the standalone `marketplace/` directory is absent (or excluded with `--marketplace none`) and each non-excluded client holds one enabled `agent-bus@rawr-hq` registration at one shared version (if both clients are excluded, `--marketplace none` must also be explicit). Mixed, duplicate (including identical-version duplicates across scopes), uninstalled-residue or foreign `agent-bus@...` registrations disagree. A client excluded explicitly with `none` does not block agreement; an executable neither named nor found on `PATH` does. `status` proves Claude/Codex registration topology only, not projected skill/hook file bytes, immutable `rawr-hq` tags, Antigravity plugins, session-loaded guidance or real wake/read behavior.

Claude uses `plugin list --json`. Codex status covers [local registrations](../platforms/codex.md#what-a-codex-plugin-can-carry). It runs `plugin marketplace list --json` and then `plugin list --marketplace NAME --json` for each discovered marketplace. It checks the configured sources and every Agent Bus registration, including disabled ones, against `config.toml` in `CODEX_HOME` (default `~/.codex`). The local roots and Agent Bus source directories must exist. A missing marketplace or Agent Bus source, conflicting or omitted Agent Bus registration, changed configuration, or incomplete listing prevents agreement. Only complete coverage of Agent Bus registrations can establish their absence. The report always includes `codexRemoteCatalogue: "not-checked"`, even when Codex is excluded. A remote-only warning leaves independently verified local results intact. A local load error prevents agreement even on exit 0. A local name that would select the remote catalogue makes the inspection incomplete.

Packaged `status` does not call Habitat. It checks every configured Codex marketplace but reconciles plugin preferences only for Agent Bus. An unrelated preference without an installed row can therefore leave [Habitat's broader inventory](../runbooks/deploy-activate.md#check-client-inventory) partial without preventing Bus agreement.

The separate hosted peer's private configuration selects `sources[binding]`, whose `port` and `expectedBusVersion` identify its loopback Bus. The private host fixes the source and port at startup. For each tool or wake exchange it reads the protected configuration before listing tools and again before dispatch. Only the selected source’s `expectedBusVersion` may differ from startup. Both reads must approve the version reported during discovery for this exchange. An unreadable or invalid file, other configuration drift or a mismatch prevents dispatch. The peer never learns an approved version from discovery or falls back to a previous pin.

The peer discovers the writer at `/mcp`. It lists tools and sends the call to [`/mcp/v-<version>`](../../packages/protocol/src/version.ts), with the approved version encoded by `encodeURIComponent`. The [listener](../../apps/agent-bus/src/listener.ts) maps only its own versioned path to the same MCP handler after the [loopback checks](connections.md#rules). A replacement advertising a different version cannot execute the call. The peer follows no redirects and never retries through the ordinary path. The path grants no access. It identifies a release, so two source builds advertising the same version are indistinguishable.

A discovery mismatch requires an operator to verify the selected version. A missing route during listing, a missing tool or cancellation before dispatch leaves the call unsent. Once dispatch begins, a missing result can mean the operation committed. Check the outcome before any retry, even if the writer changed between requests.

For a refusal before dispatch the peer writes a stderr line, `[agent-bus] hosted-peer-preflight` followed by a JSON record. A `version_mismatch` record carries `expected` and `observed`, each the identifier when it matches `[A-Za-z0-9._+-]{1,64}` and `unrecognized` otherwise; `observed` is `absent` when the Bus reported none. It is written once per distinct consecutive pair of expected and observed labels. A match re-arms it. An `unavailable` record is written once per tool until that tool reaches the Bus again, without naming the tool. It covers a failed binding read or comparison, a refused or timed-out connection, a failed tool listing, a missing tool, missing read-byte admission or wake capability, and an incompatible initialization such as an unsupported protocol or an undecodable server identity. Each reason has its own budget of eight records; one final `{"type":"exhausted","reason":...}` record then ends that reason's lines until the peer restarts, without silencing the other. A cancelled preflight writes nothing. Records hold only the reason, those identifiers and a timestamp, never caller identity, arguments, tool names, URLs or upstream error text. Release `status` does not inspect that host, connector, OAuth or tunnel. Their transition and rollback are in [deploy](../runbooks/deploy-hosted-peer.md#when-a-hosted-peer-is-connected).

The hosted peer requires `schema: "agent-bus-private-web-v2"` and a nonempty `principals` array of `{ "subject": "...", "grantFile": "/absolute/path" }`. Subjects and absolute grant-file path strings must each be distinct; the list has no fixed account limit. The configuration and each grant must be regular files owned by the current service user, with no final symlink and no group or other permission bits. The runtime does not require exactly mode `0600`; the [operator procedure](../runbooks/deploy-hosted-peer.md#when-a-hosted-peer-is-connected) prescribes it. A grant contains its subject, the configured resource, and a `permissions` array containing `agent-bus:peer` and no other permission values; repeated entries are allowed. The provider reads configuration at startup. For each operation requiring a grant, the hosted service checks a fresh read of only the matched account’s grant. Account control remains available after revocation so an authorized account can unsubscribe ([connections](connections.md#private-hosted-peer)). Legacy `ownerSubject` and top-level `grantFile` fields are refused, including when mixed with v2. A principal or grant change requires the appropriate decision and procedure in [deploy](../runbooks/deploy-hosted-peer.md#when-a-hosted-peer-is-connected); the principal list does not partition the Bus.

The optional top-level `requestDiagnostics` Boolean is forwarded unchanged to the direct host's configuration. Omission remains omitted and explicit `false` remains false; both leave host and consumer diagnostics disabled. Explicit `true` enables the host-owned bounded, fixed-shape stderr records for HTTP admission, OAuth token refusals and Events entry/completion categories. When Events is configured, it also enables private consumer authorization outcomes under the `[agent-bus] authorization-diagnostic ` prefix. A `token_refusal` record under the `[mcp-openapi] request-diagnostic ` prefix contains a timestamp, type, grant category (`authorization_code`, `refresh_token` or `other`) and a fixed reason. The reason identifies a failed check or a general OAuth error category. Admission records are not final HTTP status or authentication results. Records contain only timestamps and fixed control/callback/outcome enums, never identities, parameters, payloads, metadata values, scopes, credentials, callback URLs or raw errors. They cannot attribute a subscription or delivery to a participant. This is startup configuration, not an environment, CLI, tool or public Events-program option. Use the existing [protected rebind and rollback procedure](../runbooks/deploy-hosted-peer.md#when-a-hosted-peer-is-connected); diagnostics do not change authentication, grants, ownership, protocol or delivery policy.

The consumer has independent lifetime allowances of eight account outcomes, eight subscription outcomes and 32 continuing-delivery outcomes. One enabled control and at most one exhausted marker per callback make **52 total records**, each at most 256 UTF-8 bytes. Delivery workers cannot spend the subscription allowance. The host's separate budget is unchanged; this is not a shared budget or a complete worker history. A stage's exhausted marker, a failed sink or an unfinished callback makes its later absence non-evidence. Writing is synchronous and best effort; formatting or sink failure never changes authorization. No request IDs or background tasks are added.

| Consumer outcome | What it establishes |
| --- | --- |
| Subscription `watch_authority_refused` | The explicit private watch ticket, stored state or principal binding was refused; no ticket or claim is recorded |
| Subscription `correlation_mismatch` | Usable request correlation contradicted the explicitly prepared holding; no metadata value is recorded |
| Subscription `context_refused` | Provider identification, configured-principal or current-grant authorization failed; these remain deliberately merged |
| Subscription `native_observation_failed` | Context passed, but native observation, transport or result validation failed; no finer native cause is claimed |
| Subscription `scope_returned` | The consumer returned a binding, including for an empty or inactive inbox; this is not host scope admission, a lease commit or callback acceptance |
| Delivery `grant_refused` or `native_binding_failed` | A continuing domain check failed; a worker may have invoked it, so it is not automatically the cause of a concurrent subscribe refusal |
| Delivery `allowed` | Only some delivery check passed; the record cannot be linked to a request or narrow a concurrent subscribe refusal |

Account outcomes are `allowed` or `refused`; `input_refused` covers the consumer event/filter check, while `scope_refused` covers resource, address or binding shape mismatch. `cancelled` means an aborted signal was observed when the outcome was selected, including a refusal racing cancellation; it does not prove the cause. Account mismatch has its own fixed category. The enabled control proves observer construction, not callback wiring, an accepted lease or a healthy service. Discovery is not instrumented: a discovery-time grant denial has the existing host reason `not_found`, not `forbidden`, and does not call subscription authorization. Records follow callback completion, not request order. Never infer initial versus post-verification stages from counts, or conclude a host refused before the consumer from a missing record. Empty mail, inactivity and mutes alone do not refuse subscription authority.

The optional `events` object enables the separate [hosted Events program](#hosted-events); omission leaves ordinary tools and identity behavior unchanged and does not read an Events key or acquire its storage. Enabled configuration is explicit and startup failure never falls back to tools-only operation:

| Events field | Contract |
| --- | --- |
| `storagePath` | Absolute path to a pre-created service-user-owned regular Events database file (single hard link, no group/other permissions), in an owner-private immediate directory. The host initializes an empty file's schema but never creates the file. Preserve it across restart, separately from OAuth state; [first enablement](../runbooks/deploy-hosted-peer.md#when-a-hosted-peer-is-connected) is an exclusive create, never an existing-state reset |
| `maxBytes` | Integer database bound from 1 MiB through 64 MiB; journal and filesystem overhead are additional |
| `encryptionKeyFile` | Absolute owner-private regular JSON file containing `{key}` with a canonical-base64 random 32-byte key, independent from the session and OAuth keys |

The host owns private SQLite storage validation, writer exclusion and encryption; the adapter supplies no replacement backend. Damaged/wrong-key state refuses rather than resetting. This configuration is not native `serve` configuration, an environment/dotenv flag, a public subscription request or permission to alter an installed host. The exact package preparation/build procedure and unqualified release/client gates remain in [private peer qualification](../runbooks/qualify-private-peer.md).

Enabled Events also requires its independently initialized watch-map sibling, owned by the private peer rather than the shared host. It has at most 256 retained address rows, at most 16,384 UTF-8 bytes per complete serialized row and a 1 MiB database bound; journal/filesystem overhead is additional. Canonical paths, file identity and private modes must remain distinct from Events storage, keys, grants, configuration and OAuth state. State is not silently retired to make room. Capacity or uncertain recovery requires the attributed operator to preserve state and perform a separately scoped offline retirement or recovery, not delete the whole file or create fresh tickets automatically. Omitting Events reads or acquires neither Events state nor watch state.

| Subcommand | Purpose | Calls |
| --- | --- | --- |
| `rex enroll`, `rex link`, `rex inspect`, `rex retire` | [Manage an existing Rex session's local topic link](#rex-commands) | Installation service only |
| `serve` | Run this machine's bus: MCP at `/mcp` and native delivery to this installation's Codex and Claude peers. One per machine | none: it is the server |
| `verify-serve-binding` | Verify the configured existing ledger against the local binding without serving or writing. Exact success prints `serve-binding-v1`. A previously completed native bootstrap can establish only its verified era-1 incarnation | the configured existing ledger; none in the explicitly allowed first-create reservation check |
| `initialize-installation` | Create this installation's native delivery identity once without printing or replacing it. With both explicit target flags, only a genuinely new identity receives a one-shot, target-bound bootstrap grant; incomplete or established state refuses rather than receiving a new identity | none: it writes local state only |
| `bind-existing-ledger` | Bind a separately initialized identity to an independently identified existing history once; the same intact binding can be verified again, but a lost binding is recovered rather than reissued | the configured existing ledger, read-only; local binding and attachment spend |
| `join` | Join as an address from the current directory; prints the effective topic list when returned by the server | `bus_join`, or `bus_takeover` with `--takeover` |
| `orient` | Read orientation without joining or advancing a cursor | `bus_orient` |
| `publish` | Print the stored message ID on success. On stderr print one `address: standing at t=…` line per recipient listed in `wake`, then `N more not listed at t=…` when `unlisted` is set | `bus_publish` |
| `codex-path` | Print the absolute path of the default Codex queue helper | Local runtime |
| `check-desktop-routes` | Check a [proposed Desktop route file](../runbooks/operate.md#enroll-fixed-desktops) against the local installation and fixed enrollment. Exit zero means the files agree. Only the running writer can admit a route. | Local files only |
| `peers` | List joined peers, one per line: `address (runtime) on host #topics — note` | `bus_peers` |
| `claude-wake` | The plugin's hook: reads the hook input on stdin, waits for mail, then prints the nudge to stderr and exits 2, which wakes the session | `bus_wake`, repeatedly |
| `compact-context` | The synchronous compact hook: print fixed recovery context only for a complete nonempty ownership result; otherwise exit quietly | `bus_owned_addresses`, once |

#### Flags

| Subcommand | Flag | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `rex enroll` | `--socket` | yes | none | Absolute path of a running Rex server's private Unix socket |
| `rex link` | `--topic`, `--session`, `--operation` | all | none | Topic name, exact Rex session ID and a new link UUID |
| `rex inspect` | `--topic`, `--session`, `--operation` | exactly one | none | Current pair by endpoint, or a current or retired pair by operation |
| `rex retire` | `--operation` | yes | none | The link UUID to release |
| `serve` | `--codex` | no | The pinned Codex CLI from the Bus release or source installation | The Codex CLI whose app-server queues nudges. An explicit path overrides the pin |
| `check-desktop-routes` | `--routes` | yes | none | Absolute path of the complete private file to check, including all grants and held pairs. The command leaves the active file and journal untouched. |
| `initialize-installation` | `--fluree-url`, `--fluree-ledger` | together, for new-ledger bootstrap | none | The exact intended provider origin and ledger for a new identity's one-shot grant; neither changes an existing identity |
| `verify-serve-binding` | `--allow-first-create` | no | false | For local full installation only: recognize an unspent targeted reservation, printing `first-create-reservation-v1` without checking the provider or granting creation |
| `verify-serve-binding` | `--expected-recovery-head`, `--expected-recovery-commit` | together for a deliberate restore with an independently known cut | none | Also check that the recovered history contains the independently retained commit at that exact height, at or after its serving anchor. Mutually exclusive with `--allow-first-create`; this is not evidence about writes beyond the retained cut |
| `bind-existing-ledger` | `--expected-installation`, `--expected-incarnation`, `--expected-head`, `--expected-commit` | yes | none | The independently selected installation, first commit CID, exact commit number and native CID; the configured provider must match them |
| `join` | `--address` | yes | — | Your bus address |
| `join` | `--runtime` | yes | — | `claude`, `codex`, `human` or `other` |
| `join` | `--session` | no | By runtime, see below | Your session id |
| `join` | `--takeover` | no | none | Replace an ended session: the holder's join id from the refusal; only when the human says so |
| `join` | `--topics` | no | none on a first join; kept on rejoin | Comma-separated topic names. The current server accepts one optional `#` and refuses blank items; an older server does neither. `--topics ""` clears subscriptions |
| `join` | `--associations` | no | none initially; kept on a same-owner joined rejoin | JSON array of explicit directory and concern associations; `[]` clears them |
| `join` | `--orient` | no | false | Read orientation independently after joining |
| `join` | `--codex-thread` | no | none | The Codex thread id the bus wakes (`codexThreadId`) |
| `join` | `--note` | no | none | What you are working on |
| `join` | `--replay` | no | false | Also deliver messages sent before joining |
| `orient` | `--directory` | no | none | Select a directory id |
| `orient` | `--concern` | no | none | Include one concern's full bulletin |
| `orient` | `--cwd` | no | current directory | Discover matching checkout aliases |
| `orient` | `--t` | no | head or candidate cursor's cut | Read a historical commit |
| `orient` | `--candidate-cursor` | no | none | Continue the directory candidate query |
| `publish` | `--from` | yes | — | The address you send as |
| `publish` | `--to` | yes | — | Comma-separated addresses, `#topic`s or `*` |
| `publish` | `--body` | yes | — | The message text |
| `publish` | `--subject` | no | none | A subject line |
| `publish` | `--issue-ref` | no | none | One quoted JSON object for [`issueRef`](#bus_publish) |
| `publish` | `--pr-ref` | no | none | One quoted JSON object for [`prRef`](#bus_publish) |
| `publish` | `--reply-to` | no | none | The id of the message you answer |
| `publish` | `--operation` | no | Fresh UUIDv7 when supported | A lowercase UUIDv7 naming one send. A replay prints the original ID and reports `already sent: nothing was written` on stderr |
| `publish` | `--runtime` | no | The runtime `--from` joined with | Picks the session id's variable |
| `publish` | `--session` | no | By runtime, see below | Your session id |
| `compact-context` | `--runtime` | yes | none | `claude` or `codex`; identity and absolute cwd come from native compact stdin, never environment fallback |

Both CLI entrypoints check the local `bus_publish` descriptor before sending. If it advertises a string `operation`, the CLI supplies the key before the call. Otherwise an explicit key prevents dispatch and an ordinary unkeyed send has no recovery key. Supply and save your own key first if the shell process or its output could disappear.

If the reply is lost, the CLI exits unsuccessfully with empty stdout. Keep the `--operation` value from stderr and [check the send](../../plugin/skills/agent-bus/references/queries.md#check-an-uncertain-send). An authorized holder can repeat the identical command with that key if both calls support it. A retry can send a missing message. If the reported ID differs from the key, inspect both IDs without resending. With no key, inspect history. The CLI never retries a send automatically.

`peers` and `claude-wake` take no flags. `join` takes its working directory from where it runs. There is no flag for it.

`compact-context` accepts only native `SessionStart` input with `source: compact`, a usable `session_id` and absolute `cwd`. Its four-second deadline includes stdin, MCP connection, tool discovery and the call, and interrupts/finalizes pending work. Missing identity, non-compact or malformed input, no holdings, unavailable/older servers and errors exit 0 without output or retries. The complete fixed context, JSON-quoted address list and cwd, including the trailing newline, must fit 2048 UTF-8 bytes; overflow emits nothing. It names the runtime's own session variable, not its value, and routes to non-consuming `bus_orient`. No notes, bulletin bodies or raw failures enter hook context.

The CLI previously dropped blank comma-separated topic items silently. With the current server, `--topics "a,,b"` and `--topics "a,b,"` now refuse the join; change them to `--topics "a,b"`. Whitespace-only `--topics " "` now refuses rather than clearing subscriptions. The explicit `--topics ""` still clears them. Against an older server the CLI trims items but sends blanks and leading `#` literally: blank items can be stored, and `#reviews` will not receive `#reviews` mail. Until that server is upgraded, use nonblank bare names such as `reviews,ops`.

#### Rex commands

Use the [operator procedure](../runbooks/rex.md) to enroll, link, inspect or retire. These commands bypass the participant session defaults. `--session` must contain the exact lowercase `session:<uuid>` from Rex. `--operation` accepts a lowercase UUIDv4 or UUIDv7. `--topic` uses [topic spelling](messaging.md#addressing-and-replies) and rejects controls and unpaired surrogates.

Success prints one JSON object. A refusal prints a diagnostic on stderr and exits with status 1. An error provides no evidence of absence. A missing answer after a write calls for [recovery by the original ID](../runbooks/rex.md#if-it-fails).

| Field | Meaning |
| --- | --- |
| `state` | `enrolled` for successful initial setup, `current` for a saved claim, `retired` for a released operation or `absent` for an unmatched inspection |
| `topic`, `session`, `operation` | Canonical topic, exact Rex ID and link UUID, present on current and retired pairs |
| `history` | `verified` on enrollment and a newly committed link. `recorded-only` on inspection, retirement or replay, which check local installation evidence |
| `availability` | On a current pair, `observed` means the selected session and original server instance matched during this call. `unverified` covers an inconclusive check or a replay without a new observation |

The [Installation module](../../services/installation/src/service/modules/rex/module.ts) receives its private store from service middleware. The installation profile selects the [SQLite provider](../../resources/installation/providers/sqlite/index.ts) and [Rex observer](../../resources/native/providers/rex/index.ts) lazily. No command exposes socket, executable, host, instance or terminal contents in its result.

#### Session and runtime defaults

The CLI presents the session id of the runtime in question and never another runtime's (messaging rule 6, [messaging](messaging.md#rules)).

| Runtime | Variable read when `--session` is absent |
| --- | --- |
| `codex` | `$CODEX_THREAD_ID` |
| `claude` | `$CLAUDE_CODE_SESSION_ID` |
| `human`, `other` | `$AGENT_BUS_SESSION` |

- **`join`** uses `--session` if given, otherwise the variable of its required `--runtime`.
- **`publish`** uses `--session` if given. Otherwise the runtime is `--runtime`, or, when absent, the runtime the `--from` address joined with, found by asking `bus_peers`; then the variable of that runtime.
- **`claude-wake`** takes the session from the `session_id` in its stdin, not from the environment.
- A value that is blank, contains `${` or starts with `$` is refused as unusable.

### Configuration and environment

`serve` and the CLI read these. The server itself never reads a session id from its environment: callers pass it.

| Name | Default | Read by | Meaning |
| --- | --- | --- | --- |
| `AGENT_BUS_DIR` | `~/.agent-bus` | every `agent-bus` command; the installer | The bus's state directory: `config.json`, `installation-id`, `.serve-binding-v1`, `fluree-token`, and the installer's key, Fluree project and logs ([topology](topology.md#where-state-lives)) |
| `AGENT_BUS_PORT` | `8096` | `serve` (where it listens); the CLI and the hook (where they connect); the installer (health waits, LaunchAgent environment) | The loopback port of `/mcp` and `/health`. The hook inherits Claude Code's environment, so it needs the same value as `serve`, or neither set |
| `AGENT_BUS_FLUREE_PORT` | `8095` | the installer only | The port of the bus's own Fluree server. It reaches `serve` only through the `url` the installer writes into `config.json` on a first install |
| `AGENT_BUS_SESSION` | none | the CLI | The session id for runtimes `human` and `other` |
| `CODEX_THREAD_ID` | set by Codex in a thread's shell | the CLI; agents, who read it for `session` | The session id of a Codex thread ([platforms: Codex](../platforms/codex.md#thread-ids-and-codex_thread_id)) |
| `CLAUDE_CODE_SESSION_ID` | set by Claude Code in a session's shell | the CLI; agents, who read it for `session` | The session id of a Claude Code session ([platforms: Claude Code](../platforms/claude-code.md#session-ids)) |
| `AGENT_BUS_REPO` | Installer's checkout | installer | Absolute source root, including for a retained installer to bind restored source during rollback |
| `AGENT_BUS_RELEASES` | `~/.local/share/agent-bus/releases` | installer | Absolute parent directory of the selected release; release mode refuses a root elsewhere |
| `AGENT_BUS_LAUNCHER`, `AGENT_BUS_LABEL` | `~/.local/bin/agent-bus`, `ai.rawr.agent-bus` | installer | Managed launcher path and LaunchAgent label prefix; useful for isolated installations |
| `HOME` | the user's home | installer; also locates the Codex daemon's socket | Where the default launcher, state and `~/.codex` are; absent `--bun`, the installer selects Bun from `PATH` |

Files in the state directory that the code reads:

| File | Read by | Meaning |
| --- | --- | --- |
| `config.json` | Both roles | The writer requires `{ "fluree": { "url": "...", "ledger": "..." } }`. The station reads optional telemetry and native controls here. The installer writes `http://127.0.0.1:8095` and `agent-bus:main` only if the file is absent. The optional top-level `flureeRequestSummaryStart` selects [one request report](#fluree-request-reports) with a numeric start or an object specifying the version and start. See [Count Fluree requests](../runbooks/operate.md#count-fluree-requests-for-one-window) |
| `rex/links.sqlite` | `rex` commands | Optional private enrollment and local operation records. See [where state lives](topology.md#where-state-lives) |
| `installation-id` | `serve`, `initialize-installation` | Local native delivery identity. `serve` refuses missing or invalid state; it never creates or replaces it. See [deployment](../runbooks/deploy-transitions.md#switch-to-stable-native-delivery) and [recovery](../runbooks/recover.md#the-installation-identity-is-missing-or-invalid) |
| `.mailbox-bootstrap-*-v1` | initialization, admission without an existing serving binding, explicit attachment | Private one-time setup and spend records. A spent or incomplete attempt with no binding requires [recovery](../runbooks/recover.md), not another create or attachment |
| `station/` | authority and station | [Enrollment files and private socket](#private-station-reads). Only the authority holds the TLS private key. |
| `fluree-token` | Writer | The bearer token for the bus's Fluree server, trimmed. Absent means no `Authorization` header is sent. Never logged |
| `.serve-binding-v1` | `serve`, `verify-serve-binding`, `bind-existing-ledger` | Immutable private record of the local installation, configured origin and ledger, genesis CID, ownership-era commit number and an exact history anchor. This is a history floor, not a mailbox position or a recovery freshness receipt. It contains no credential |

The writer and the participant station use the same optional top-level settings in the private `config.json`. Each process reads them at startup. `writerTracePort` selects an integer port from 1 through 65535. Missing or invalid ports disable telemetry. Habitat sends OTLP/HTTP JSON to `http://127.0.0.1:<port>/v1/traces` and `/v1/logs`. Each process supplies its own build identifier, role (`writer` or `station`) and random process instance ID.

`writerTraceHost` adds a stable `host.name` attribute to traces and logs. Only the exact strings `mini` and `pro` are accepted. If the field is absent or invalid the process omits the attribute and keeps the selected collector. It never discovers a hostname from the operating system. This label describes configured placement. It grants no authority over a session or route.

The authority exposes `rpc.method=wake.dispatch`, `Bus.stationVisit` and `Bus.stationDispatch`. The station records local work in `Station.visit` with the proposed `station.action` and the resulting `station.outcome`. A completed visit can report a refusal or an uncertain result. Its Codex children describe the native requests. Neither process can infer that an agent ran or read a message from these spans.

The station emits a `station.forward` warning with one `station.failure` label. An HTTP or protocol error or an inconsistent result gives `response`. A returned tool error gives `tool`. Other failures to confirm a result give `exchange`. The wake loop reports a transition to `station.delivery=unavailable` and the first confirmed response after it (`restored`). A requested native route that starts in manual mode reports `manual`. Quiet polling produces no delivery logs. The [station procedure](../runbooks/operate.md#trace-station-delivery) explains how to read these records.

The writer allows fixed operation names, selected `rpc.method` values and fixed labels for mailbox deadlines, callers and interrupted requests. On `Bus.originFor`, `origin.git` identifies an expired command (`deadline`), a skipped retry (`cooldown`) or another active lookup (`busy`). For chronological history and ranked search, `QueryGateway.jsonld` spans distinguish the ordered page (`query.stage=history`), ranking (`rank`) and retrieval of ranked messages (`encodings`). `query.scope` records whether a participant filter applies (`participant` or `unfiltered`). Other criteria can still restrict the result. Only a timer that expires reports a deadline. Its sibling can record an interruption without a timeout. Addresses, message bodies, session identifiers, error text and query inputs have no place in the export. Telemetry delivery is best effort. [Operate writer tracing](../runbooks/operate.md#trace-the-local-writer)

One `Codex.listPages` span covers a pass through the native queue, including continuation pages. A failed span carries `codex.queue.refusal=archived` or `no_rollout` only when a matching `thread/queue/list` error reply has the [verified code and wording](../platforms/codex.md#the-shared-queue) for the requested thread. A later `thread/read` failure can surface as a queue listing error without changing the successful listing span.

On a failed `Codex.resume` span, `codex.resume.refusal=active_writer` means the caller received a `thread/resume` error matching the daemon’s active-writer wording. The attempt keeps its error status even when the borrower returns `held`. A refusal during the preceding residency check or a reply after caller interruption leaves the label absent. The label says nothing about current ownership or liveness.

A `Codex.status` span covers an ordinary home check when the writer calls the manager before adding an input, starting the daemon or resuming a thread. `codex.status.action` identifies that proposed action (`add`, `start` or `resume`). `codex.status.outcome` records the result of the check (`ok`, `timeout`, `interrupted` or `error`). Only the check’s own deadline gives `timeout`. A successful check cannot establish that the later action ran. A fixed Desktop uses a separate holder check.

Events under `Codex.status.` mark the spawn call (`spawn`), its return (`spawned`), the first observed output (`stdout`), each stream ending (`stdoutEnd`, `stderrEnd`) and observation of process exit (`exit`). `release` closes these observations before cleanup. `released` marks the end of cleanup. The caller observes each stage locally. The events carry no output or process identity. See [how to interpret a deferral](../runbooks/operate.md#locate-a-slow-home-check).

An acknowledgement can emit three spans under its caller. `Ledger.ack.inspect` checks the selected snapshot, receipt and mailbox. `Ledger.ack.update` covers the conditional update. `Ledger.ack.settle` checks the result against the stored receipt, including a fresh lookup if the update response was inconclusive. A prior receipt can settle the operation during inspection. An update error alone cannot establish whether the transaction committed. A peek emits none of these spans.

These labels describe a mailbox scan without exporting its positions or adding a span per request.

| Trace attribute | Meaning | Values |
| --- | --- | --- |
| `mailbox.range` | On `Ledger.mailboxAdvanceAt`, the unfinished window plus new commits under consideration. On `Ledger.mailboxEvidenceAt`, `Ledger.readAt` and `Ledger.mailboxCandidatesAt`, the range after any prefix reuse, before splitting into requests. Invalid ranges omit the label. | `0`, `1-500`, `501-4000`, `4001-32000`, `32001+` |
| `mailbox.type_elapsed` | On `Ledger.mailboxCandidatesAt` for `32001+`, elapsed time to fetch and validate all type windows before checking routes. An empty pass counts. A later route interruption preserves the label. An unfinished type pass omits it. | `under_250ms`, `250ms_to_500ms`, `500ms_to_1s`, `1_to_2s`, `2_to_4s`, `4_to_6s`, `6_to_8s`, `8s_or_more`. Each lower bound is inclusive. |
| `mailbox.request_age` | Elapsed time from starting one mailbox history request until its headers or body interruption handler runs. Each request starts its own clock. | `under_1s`, `1_to_5s`, `5_to_9s`, `9s_or_more`. Each lower bound is inclusive. |

`codexOwnerInstance` optionally names an existing Codex Instance Manager (CIM) instance for ordinary Codex wakes. `serve` reads this top-level key in `config.json` once at startup. Use the exact local instance ID, starting with a lowercase letter followed by up to 31 lowercase letters, digits, `_` or `-`. `all` and `local` are reserved. Only omission leaves the existing wake behavior unchanged. An invalid value (including `null`), missing command or inconclusive reply [defers new dispatch](delivery.md#checking-the-codex-listener). No join, tool argument or environment variable selects a different instance. The setting neither enrolls a profile nor switches logins.

**Fixed Desktop queues.** Use `codexDesktops` in `config.json` only with [operator enrollment](../runbooks/operate.md#enroll-fixed-desktops). Omit it elsewhere. The value `true` enables the enrolled routes. The object form adds [helper exclusion](delivery.md#excluding-short-lived-helpers) for managed account changes.

Use `{"helperAdmission": [...]}` with one complete result of `codex-instance-manager helper-admission <instance>` for each enrolled home. Keep the results private. Each result contains exactly `protocol` equal to 1, `instance`, `home`, `state`, `gate`, `lifetime` and `intent`. The home and manager state directories and the two lock files each carry a canonical absolute `path` and decimal strings for `dev`, `ino` and `birthtimeNs`. The intent is an absolute path. The writer checks only its presence.

All four objects must belong to the writer’s user. The home forbids writes by group and others. The manager directory must be the canonical `~/Library/Application Support/CodexInstanceManager` with mode `0700`. Its files `<instance>.helpers.gate` and `<instance>.helpers.lock` must be single-link regular files with mode `0600`. The intent path is `<instance>.switch.json` in the same directory.

The [operator](../runbooks/operate.md#protect-managed-homes-during-account-changes) must match the instance and home to the original enrollment. A missing or invalid descriptor leaves that home without direct helper access. Conflicting entries can affect both homes. An invalid outer setting disables automatic Codex dispatch. Keep the stored identities through restarts and upgrades.

The private `codex-desktops/` directory in the Bus data directory has mode `0700`. Its two operator files are single-link regular files owned by the account with mode `0600`.

| File | Contents |
| --- | --- |
| `enrollment.json` (8,192 bytes maximum) | `version: 1`, local `installation`, nonempty `homes` and optional `helperSha256`. Each home has an `instanceId` following the CIM rules above, a canonical absolute `home`, an `oldGenerationId` (1–64 lowercase letters, digits, underscores or hyphens, starting with a letter or digit) and `aliases: []`. An explicit helper override requires the lower-case SHA-256 of the exact file. |
| `routes.json` (65,536 bytes maximum) | `version: 1`, `assignments` and `held`. Each assignment names an enrolled `instanceId`, its matching `generationId`, the exact current `joinId` and the complete [observed binding](#bus_observe_wake). Each held pair has `address` and `session`. Use canonical lowercase UUIDs for thread and join IDs. No address or thread can occur twice. |

An entry for the canonical default home also selects its `instanceId` for [ordinary dispatch checks](delivery.md#pausing-ordinary-dispatch), even if no fixed assignment is active. Bind that ID to the correct home during enrollment. The status reply cannot establish the mapping. Without a default-home entry, ordinary dispatch keeps its existing behavior unless a helper descriptor claims that home. Such a claim defers direct helpers until the operator reconciles it with enrollment. Reserved identities stay out of ordinary dispatch in either case.

The writer owns the enrollment marker, lifetime lock and journal. Keep the original seed unchanged. The first reconciliation records reservations in the journal. A successful join can precede that observation. [Confirm the current inventory](../runbooks/operate.md#enroll-fixed-desktops) before letting new originals join. The journal remembers reserved addresses and originals across replacement of the route file. Replacing that file withdraws the running inventory. Restart to admit the replacement. Invalid or conflicting configuration, including a simultaneous `codexSwitch` or `codexOwnerInstance` setting, disables automatic Codex delivery. A marker left without its opt-in also disables it. Manual reads remain available.

**Private Codex switch control.** For a pre-enrolled disposable installation, `codexSwitch: true` in `config.json` enables the resident writer’s [switch control](delivery.md#holding-one-codex-home). Omit the key for ordinary operation. Invalid configuration, an unusable control or omission after enrollment disables native dispatch and leaves manual reads available. Only the private switch socket accepts switch commands.

The writer uses `codex-switch/` under the Bus directory, owned by the writer with mode 0700. Seed a private immutable `enrollment.json` with `version` equal to 1, local `installation` and a nonempty `homes` array. Each row gives a unique `instanceId`, canonical absolute `home`, initial `oldGenerationId` and an array of unique `aliases`. Instance names and aliases follow the CIM selector rules above. Include the writer's existing home exactly once. Neither a sibling row nor an alias grants a new delivery route. Keep the enrollment, first-use marker, writer-created `helper.lock` and exclusive journal together across restarts. A disposable installation using a verified direct executable override can pin its absolute-path executable with a top-level `helperSha256` in the enrollment (64 lowercase hexadecimal digits). Verify its descriptor lifetime independently before enrollment. An explicit mismatch refuses launch. An unpinned override provides no witness for an interrupted helper.

Send one `POST /switch` with `Content-Type: application/json` to `control.sock` in that directory. The absolute socket path fits in 103 bytes. The body limit is 4096 bytes. Every command names `instanceId`, `oldGenerationId` and `attemptId`. Generations, attempts and receipts match `^[a-z0-9][a-z0-9_-]{0,63}$`. Use a new opaque generation even when keeping the same login.

| `action` | Additional fields | Result |
| --- | --- | --- |
| `hold` | Optional `settlement` on an existing unresolved attempt | Saves the attempt. Repeat the same request to finish a drain. Only `held` returns an actionable Bus receipt. |
| `status` | None | Observes the original attempt without advancing it. A historical `released` result includes its `replacementGenerationId`. |
| `release` | `receipt`, `replacementGenerationId` | Compares independent evidence against the held attempt. A match records `released` and installs a fresh gate. |

The reply names the canonical instance, original generation, attempt and `phase`. Neither `draining` nor `unknown` authorizes progress. Retain the same key after any inconclusive result. Malformed commands get a client error. The socket and evidence files use mode 0600. Files must have one link. The enrollment limit is 8192 bytes. The final verification limit is 1 MiB.

An eligible `unknown` response includes `caseId` and `cohortId` together. They identify the unresolved revision and its group of native scopes. To settle it, only `hold` accepts a nested `settlement` object containing those two fields and a fresh CIM `challenge`. Each is 64 lowercase hexadecimal digits. Use the canonical instance for the guard even when a Bus request used an alias. Status never issues a challenge or launches a reader.

The writer connects to the independent CIM supervisor’s `retirement.sock` in that directory (0600, absolute path up to 103 bytes). Each step sends one UTF-8 JSON object ending in LF, at most 8192 bytes including LF. Allow 15 seconds for the exchange on a single connection. Reject duplicate fields and pipelined frames. Every step carries `caseId` and `cohortId`.

| Sender | Field | Value | Other fields |
| --- | --- | --- | --- |
| Bus | `action` | `begin` | `version` equal to 1, `installation`, canonical `home`, `instanceId`, `oldGenerationId`, `attemptId`, `challenge` |
| CIM | `phase` | `guarded` | None |
| Bus | `action` | `ready` | None. Any list helper has exited. |
| CIM | `phase` | `commit` | None. CIM has consumed permission and keeps launches closed. |
| Bus | `action` | `done` | None. Sent after durable settlement. |

The challenge is single-use. CIM keeps the hold across transport or caller loss. Check the original Bus status after an interrupted exchange. Only the writer’s durable receipt establishes settlement.

Both `hold` and `status` return the complete `pending` array with a `held` receipt. Each entry contains `threadId`, `clientUserMessageId`, `queueId` and `input`. This includes accepted items that disappeared before completion could be established. The array stays fixed across restart and contains at most 256 rows. The writer checks that compact JSON for the full proof with maximum-length terminal IDs fits before issuing the receipt. Never exchange on a partial response.

Under continuous exclusion, CIM publishes `verified.<instanceId>.<oldGenerationId>.json` atomically without replacement, using the canonical instance. Include `version` equal to 1, `installation`, `home`, the three command identifiers and both release fields. Publish only after independently verifying the successor and any outstanding work. For each such input, include a row in `completed` with string `threadId`, `clientUserMessageId`, `queueId`, `input` (lowercase hexadecimal SHA-256 of the exact UTF-8 nudge), `turnId`, terminal user `itemId` and positive integer `completedAt` from the turn. Native IDs must match `^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$`. Keep these observations off the request wire. [Recover an interrupted switch](../runbooks/recover.md#when-a-codex-home-is-held).

`batchUnfilteredMailboxHistory` is an optional top-level Boolean in `config.json`, read by `serve` at startup. The default is `false`. Set it to `true` only when the configured Fluree ledger, credential and query path provide unrestricted mailbox history and complete JSON-LD range responses at every eligible endpoint. The reader can then [combine the two mailbox proofs](messaging.md#reading-message-history) for one window or a batch of up to eight windows. The setting also enables [guarded reuse of routing evidence for Codex delivery and Claude hook waits](delivery.md#reusing-a-native-mailbox-scan) and limits the shared empty-scan hint to its exact commit. The setting records the operator's assertion. `serve` trusts it and performs no policy check. Re-establish the assertion after a restore or a change to the provider, endpoint, credential or effective policy. [Mailbox reads](messaging.md#reading-and-cursors) · [Fluree history visibility](../platforms/fluree.md#mailbox-history-visibility)

`reuseUnchangedNativeActivity` is a separate optional top-level Boolean. It defaults to `false`. At startup, `serve` treats `true` as the operator's assertion that every eligible endpoint serves a dedicated Bus ledger with a stable, unfiltered default graph, complete unfiltered commit details, and no inference, graph union or external visibility changes. Keep it off when any reader can see a filtered commit or a derived activity fact. Quiesce the service before changing the provider, ledger, credentials, policy or graph semantics and establish those guarantees again before enabling it. Matching a commit's counts alone cannot establish visibility. [Delivery](delivery.md) · [Commit details](../platforms/fluree.md#query-limits)

Ordinary Codex wakes use the writer account’s existing `~/.codex` directory. Fixed Desktop helpers use the home in their enrollment. If set, `CODEX_HOME` must be an absolute path that resolves to that directory. An unresolved home or a conflict disables native Codex operations for this writer instance. `--codex` selects the executable only. See [Codex delivery](delivery.md#codex-threads).

Fixed in code, with no setting: `serve` binds only `127.0.0.1`; the MCP path is `/mcp`; the Codex daemon's socket is `~/.codex/app-server-control/app-server-control.sock`; raw queries allow 500 rows, 65,536 logical result bytes and 32,768 query characters. [Saved queries](#bus_run_query) default to the same byte ceiling. The query tools share 4 permits, and an operation holds its permit until it ends. Each query request it sends to Fluree (a catalogue query, or `bus_query`'s SPARQL) ends after 10 seconds, and a response over 256 KiB (`bus_query`) or 32 MiB (catalogue) is refused as it arrives. Each pin's incarnation and head requests share a 10-second deadline. [Saved queries](#bus_run_query) have a whole-call deadline; `bus_orient` and a join's orientation end after 20 seconds as a whole. Directory discovery's fetch phase has a separate 10-second deadline. Other query tools do not have a whole-operation deadline. An accepted MCP cancellation interrupts its operation; the permit is released when that operation unwinds. A dropped connection does not guarantee cancellation, and the operation can keep its permit until it finishes or fails. Ending a request says nothing about whether Fluree stops computing. The [delivery table](delivery.md#timeouts-and-schedules) lists the longest wait, the listener’s idle timeout, the CLI call timeout and their owners. The [query contract](../../packages/protocol/src/query.ts) defines the default `bus_history` limit. The [shared version module](../../packages/protocol/src/version.ts) supplies the source version. `BUILD` reports that version with `+source`, or the embedded release id, through CLI `--version` and MCP server information.

#### Private station reads

Omit `stationPeer` in `config.json` to serve only resident clients. Set it to the other installation’s lowercase UUIDv4 for a participant station without native Codex delivery. To allow [ordinary dispatch](#private-station-dispatch), supply `{"installation":"<station UUID>","codex":"ordinary"}` instead. Both forms use the same private listener. Neither enables account switching.

The [participant entrypoint](../../apps/agent-bus/src/participant-station.ts) takes a port, a private directory and an expected target. It checks the required catalogue before opening loopback `/mcp`. Local clients can negotiate MCP `2025-11-25` or `2026-07-28`. The [station command](../../apps/agent-bus/src/station-bin.ts) is a separate build of the same Habitat application. The installed writer command never switches roles in response to a missing store.

- The station reads `target.json` in the private `station/` directory under `AGENT_BUS_DIR` (default `~/.agent-bus`). Supply `station`, `authority`, `ledger`, `incarnation`, `era` and `anchor`. Add only `"codex": "ordinary"` to request delivery on the default home. The first two are the distinct installation IDs. The station ID must match the original private `installation-id` in the Bus state directory. The anchor contains `head` and `commit`. Use the enrolled ledger and history anchor. A live head changes with every write.
- `verify-station-binding` checks that record, the authenticated connection and the required tools, including both Codex claims if requested. Success is silent and starts no listener. `serve` checks the same binding before printing the loopback URL. A running station can still narrow to manual use if it cannot open the local provider. Check both claim tools on the running listener. The local port follows `AGENT_BUS_PORT` (default 8096).
- The [participant commands and hooks](../../apps/agent-bus/src/participant-commands.ts) use the same definitions in both binaries. The station entry omits installation, writer and store commands. The [isolated check](../runbooks/operate.md#run-an-isolated-bus-for-checks) builds the station without selecting it for service.

- Each end owns its own directory (0700) and regular enrollment files (0600). The [authority listener](../../apps/agent-bus/src/station.ts) uses `station/` under its Bus state directory. Each end has `<peer>.key` named for the participant installation, containing the same 32 random bytes encoded as 64 lowercase hex characters. Both have the independently provisioned public TLS leaf `authority.pem` for `bus-authority.test`. Only the authority holds `authority.key`.
- The [link](../../apps/agent-bus/src/station-transport.ts) uses HTTPS over `bus.sock` in the respective directories. The authority socket is 0600 with an absolute path up to 103 bytes. Supply a private forward when the directories are on different machines. A missing identity, the same installation at both ends or an occupied authority socket leaves the private path unavailable. The resident listener remains available.
- Send only `POST /station/v1/mcp` with Host `bus-authority.test`, the enrollment bearer and stateless MCP revision `2026-07-28`. No Origin or MCP session header is accepted. The authority checks the key on every request. Removal refuses later calls, including replay. Already admitted work may settle.
- The required `agent-bus-target` header is the unpadded base64url encoding of UTF-8 `JSON.stringify([station, authority, ledger, incarnation, era, anchor.head, anchor.commit])`. The authority compares it with its own enrollment and admitted store binding. A mismatch returns HTTP 412 before dispatch. A compatible application update can preserve that binding. A changed target requires a new operator decision. The link follows no redirects and never falls back to resident MCP.
- Local requests may occupy 64 KiB. The private POST allows 128 KiB for the same arguments and the station's own MCP metadata. The private client accepts 8 MiB per MCP message.
- A station offers `bus_join`, [`bus_takeover`](#bus_takeover), [`bus_leave`](#bus_leave), [`bus_directory`](#bus_directory), [`bus_bulletin`](#bus_bulletin), `bus_orient`, [`bus_owned_addresses`](#bus_owned_addresses), `bus_peers`, [`bus_history`](#bus_history), `bus_queries`, `bus_run_query`, [`bus_publish`](#bus_publish), [`bus_activity`](#bus_activity), `bus_attention`, `bus_read` (including peek), `bus_wait`, `bus_ack` and `bus_wake`. The resident endpoint also accepts raw SELECT. The station hides any extra tools an authority advertises.
- Discover saved names with `bus_queries`. The private `bus_run_query` descriptor accepts a nonempty name so the authority can add a saved query while the station stays up. The authority validates the name and arguments at every call.
- A compact hook can look up the latest joined addresses for its exact session and runtime. It emits no context on failure or an empty result. Only a successful lookup establishes the set of holdings. A lookup never joins, acknowledges mail or triggers a wake.
- The station refuses a `bus_peers` or `bus_history` result above 8,323,072 bytes across the text and structured channels. This leaves 64 KiB for framing. No partial result is returned. Lower the history limit or page with `bus_run_query`. Use `peers` for a roster, `history` for chronological messages and `search` for ranked matches. Follow each `next` cursor at the same commit, even after an empty page.
- [Station and address ownership](topology.md#inside-one-machine) apply independently. Never supply an installation or actor in tool arguments. A lost reply causes no automatic reissue. For an uncertain read, use the same ID and allowance in the same run of joins.
- By default, `bus_join` and `bus_takeover` accept `other`, `human` or `claude` with no `codexThreadId`. Both tools add `codex` only when the local driver is available and the authority offers both claims. Omit the thread ID for manual reading or supply your own session as the thread ID for wakes. The authority checks permission on every call, including takeover of a now vacant address. A takeover still needs the exact holder from the refusal. If a join, takeover or leave loses its reply, check `bus_owned_addresses` for the session and runtime, then `bus_peers` for the current holder and topics. These checks establish current state. Leave a change already in effect alone.
- Directory and bulletin updates require an explicit `operation` and `expected` revision (null for creation). Repeat the identical request after an uncertain reply. A replay returns the original revision and notification even when a newer revision exists.
- The local station supplies a missing `readId` on read or wait and a missing `operation` on publish. `maxResultBytes` defaults to 4,194,304 and accepts 216 through 4,194,304. The private link requires these fields. Activity still requires an explicit operation.
- If a private call becomes uncertain, the station returns its effective recovery inputs. If the caller could lose contact with the station itself, preselect the read ID or a fresh lowercase UUIDv7 operation (`--operation` for CLI publication). Repeat only the identical request with the original key. An activity receipt describes its original commit. A newer change may already be in force.
- A fresh peek returns the evidence needed for `bus_ack` without advancing the mailbox. Submit that receipt unchanged, including on an uncertain acknowledgement. An already acknowledged ID replays the recorded batch even on a peek. An attention request stays read-only.
- Claude joins can report `hooked` only after a wake call on that installation. The local `claude-wake` hook calls [`bus_wake`](#bus_wake). Only the hook chooses `fresh` after compaction. A lost wake response starts no station retry. The hosted observation and binding tools stay off the station.
- The station gives `bus_wait` and `bus_wake` up to 55 seconds to include the 50-second maximum wait and its response. Other private calls have 30 seconds. Cancellation interrupts the call. The original key still matters if an acknowledgement has already started.

#### Private station dispatch

The [station link](../../apps/agent-bus/src/station-dispatch.ts) uses the same
enrolled authority and expected ledger as [station reads](#private-station-reads).
The authority mounts `POST /station/v1/dispatch` on the private socket
only for an enrolled dispatch peer. It has no public tool. The trusted
listener supplies the station identity to the [API plugin](../../plugins/server/api/station/src/index.ts).

- `next` asks for one advisory visit. Supply `wait: false` for the rest of
  one pass or `wait: true` to wait for work for up to 20 seconds. The
  station allows 26 seconds for the full call. A `VISIT` carries an ID,
  the exact holding and join, closed predecessor, a proposed add, recheck
  or removal and opaque coverage marks. It grants no native permission.
  `IDLE` means pull again. It can follow a quiet wait or a waiting pull
  that made progress and left another peer for the next request. It conveys
  no proof of an empty mailbox. An unfinished nonwaiting pass, a pass in
  which every peer failed, an interrupted inspection, a conflicting pull
  or a mismatched report can return `UNKNOWN`.
  Attach the previous visit ID, outcome and whether the station retains
  a confirmed post to the next pull. Reconnecting without a report records
  no progress on the previous visit.
- `observe` returns an action with the closed predecessor and evidence of
  eligible mail, or reports idle, blocked or unknown. It never grants a write.
- `decide` checks the proposed action against a fresh cut. An `add`, a
  `resume` or a daemon `start` needs eligible mail. Only a verified empty
  inbox can authorize `remove`. The station chooses which local action
  to request. Only a matching `GRANTED` reply to the original request
  can authorize one native operation.
  Both peers check that its largest possible return will fit before starting.
- `retire` reports an unused, confirmed or unknown native change. A `CLOSED`
  response releases that dispatch obligation. It confers no further rights.
  The [delivery rules](delivery.md#rules) define what remains held.

Each direction permits a complete 128 KiB message. Never truncate the evidence,
forward a command from the ledger or include native input text.

For an ordinary original, `openOrdinaryDispatch(link, route)` supplies
`dispatch` for the queue and `issue` for `daemon.borrow(threadId, issue)`.
Both use the same local route and journal. The native provider asks for
permission separately at each resume or start. It can finish handing back
the connection after that permission ends.

For recovery, `openFixedRecovery(link, root)` opens the existing enrollment,
journal and lifetime witness without the route file. For the original
default home, `openOrdinaryRecovery(link, root)` opens only its existing
journal and lifetime witness. In either client, the local
`outstanding()` lists verified address and operation pairs. Pass one pair
unchanged to `retire({ address, operation })`. A lost reply leaves the
saved outcome available for the same call. An unresolved result grants
no action. The recovery client cannot observe, request a grant, post to a
queue or acknowledge mail.

For an interrupted fixed Desktop on the same account, open the local
`openHomeRecovery(root, installation, desktops, executable?)` with the
original installation and its existing Desktop helper admission settings.
`inspect({ instanceId })` returns `clear`, `unresolved` or `required` with a
request naming the instance, generation, cohort and revision. Pass that
request unchanged to `settle(request)`. A `settled` result closes that
interrupted lifetime only. If the result is lost, inspect again. A changed
case or insufficient evidence returns `unresolved`. Neither call needs a
route assignment or an authority connection. These are programmatic
operator calls with no participant tool.

#### Fluree request reports

`serve` reads `flureeRequestSummaryStart` once at startup. Omit the key to disable counting. A UTC start in epoch milliseconds selects a two-minute report with 24 five-second bins. Use `{"version":2,"start":S}` or `{"version":3,"start":S}` with an integer start `S` for one 35-minute report with 140 fifteen-second bins. Choose v3 to distinguish history and search phases. No other fields are accepted. The start must be no earlier than startup and no later than 15 minutes after it. Invalid settings leave the ordinary client running without a report. See [operation and interpretation](../runbooks/operate.md#count-fluree-requests-for-one-window).

The longer forms emit `fluree-request-summary-v2` followed by `fluree-request-timeline-v2`, or `fluree-request-summary-v3` followed by `fluree-request-timeline-v3`. Each marker precedes one space and a compact JSON object. Both objects carry the same `version`, `start`, `durationMs` (2100000), `binMs` (15000), `binCount` (140), `pid`, `complete` (true) and `counts` (number of request, carry and bin tuples, in order). An invalid observation may emit `fluree-request-v2-invalid` or `fluree-request-v3-invalid`. Reject a missing or inconsistent pair. Both markers and both versions must match the selected profile, even if every key fits both formats. Only a validated pair establishes zeroes for omitted rows.

Use the zero-based [origins](../../resources/store/observation.ts) and [ordered request labels](../../resources/store/providers/fluree/request-window.ts) for the selected profile. The first 15 origins keep their positions. V3 separates the following requests by caller and phase. The two-minute report uses the name at the corresponding v2 index.

| V3 index | Caller | Request | V2 index |
| ---: | --- | --- | ---: |
| 11 | `bus_history` without a query | All | 11 |
| 15 | `bus_history` with a query | Outside ranking and entry retrieval | 11 |
| 16 | `bus_history` with a query | Rank matches | 11 |
| 17 | `bus_history` with a query | Retrieve selected entries | 11 |
| 12 | `bus_run_query` with `search` | Outside ranking and entry retrieval | 12 |
| 18 | `bus_run_query` with `search` | Rank matches | 12 |
| 19 | `bus_run_query` with `search` | Retrieve selected entries | 12 |
| 20 | `bus_run_query` with `history` | All | 13 |
| 13 | Other saved queries | All | 13 |

The phase labels cover only the two pinned JSON-LD reads. A retained selection skips ranking and an empty selection skips retrieval. In v3, origins 16–19 require `gateway_jsonld` (operation 10, finite kind 8) with a summary cut other than `none`. Origins 12 and 15 cannot carry that operation or kind. Reject invalid assignments before grouping. Earlier profiles combine these counts at dispatch.

Use integers wide enough for all three key spaces. V2 has 1,125 request keys, 345 series and 48,300 bin keys. V3 has 1,575 request keys, 483 series and 67,620 bin keys. A 16-bit bin key can wrap.

The request report counts a combined encoding and candidate query once under `candidate_events`, including when it also checks for changes to a retained wake prefix. Traces distinguish an ordinary combined scan (`Ledger.mailboxEvidenceAt`, deadline `evidence`) from a prefix check (`Ledger.mailboxAdvanceAt`, deadline `guard`). Both identify an interrupted combined request as `mailbox_evidence`. A separate change check appears as `Ledger.mailboxRouteSubjectsAt`. A retry after byte overflow counts the additional requests separately.

Finite kinds take operation order without `events_open` or `mailbox_history`, followed by the ten history kinds. The series number is `origin × 23 + kind`. Each array contains strictly increasing keys and omits rows with all zero values.

| Record and field | Key | Remaining numbers in order |
| --- | --- | --- |
| Summary `requests` | `(origin × 15 + operation) × 5 + cut` | Starts, successful headers, refused headers, failures before headers, interruptions before headers, total milliseconds to received headers |
| Timeline `carry` | Series | Incoming finite scopes, those still awaiting a header outcome |
| Timeline `bins` | `series × 140 + bin` | Starts and the four header outcomes above, then successful, failed and interrupted scope exits |

Each counter is an unsigned 32-bit integer. Elapsed milliseconds use a nonnegative safe integer. The summary groups all mailbox history kinds under `mailbox_history` and includes event stream opens. It follows calls started inside the window. Each timeline event uses its own timestamp in the half-open window, including outcomes for earlier requests. An unfinished request at cutoff has no final outcome in the report.

Count one delimiter byte for every compact ASCII tuple, including the last. Check the combined 480 KiB tuple budget and 16 KiB framing budget before writing. Overflow invalidates the observation. Validate the entire report before interpreting it. This optional measurement adds no provider requests, payloads or body reads.

### Instructions and wake texts

These surfaces tell an agent what to do. Each has one owner and is self-contained where an agent can't ask for more; this page describes them and doesn't reproduce them.

| Surface | Where | What it owns |
| --- | --- | --- |
| Tool and parameter descriptions | the shared schemas and declarations in `packages/protocol/src/`, the three native wake tools in `plugins/server/mcp/bus/src/toolkit.ts` and hosted descriptions in `apps/private-peer/src/tools.ts` | The contract of each call: what it does, and what every parameter and result field means. Read with the tool list |
| Native MCP `instructions` | `instructions` in `apps/agent-bus/src/listener.ts` | How to participate as a conversation: identity, ownership, read on a wake, deliberate reply audience and safe mail under [connections rule 19](connections.md#rules). The read and wait tools own the retry contract. No skill or orientation lookup is required to receive mail |
| Hosted MCP `instructions` | `hostConfig` in `apps/private-peer/src/config.ts` | The same mail guidance as native. The bridge supplies identity; use only advertised tools, read on a wake without rejoining, reply explicitly, and distinguish interactive mail from an accepted Events watch. For a lost response, whether a read key was sent determines the next action |
| The `agent-bus` skill | `plugin/skills/agent-bus/` and the servers' MCP Skills resources | The protocol across calls: joining, being woken, replying, finding things, subagents and delegates, refusals, the CLI, what not to do. A client may load it from an installed plugin or a supporting MCP server |
| Claude wake | `formatWake` in `apps/agent-bus/src/claude.ts` | One line per address: read it as the current session; carry on quietly if empty, not joined or held by someone else |
| Compact recovery | `formatCompact` in `apps/agent-bus/src/compact.ts` | A fixed synchronous stdout hint with the complete JSON-quoted session holdings and current cwd; recover only your assigned address, never read every inbox or commandeer delegates, do not rejoin, and use `bus_orient` for current guidance |
| Codex nudge | `formatNudge` in `services/bus/src/service/modules/wake/model/policy/codex.ts` | Read the named address as the current session; end the wake turn quietly if empty, not joined or held by someone else |

Both wake texts carry no text from other sessions: they run as the owner's own input, so senders' words stay in tool results, never in the wake. The first sentence of the Codex nudge (`nudgeHead`) must stay unchanged, because the deliverer recognises a waiting nudge of its own by it ([delivery](delivery.md)). A nudge already waiting is reused as it is, so a new nudge text reaches a thread only with its next new nudge. How each surface reaches a session that is already running is in [upgrade](../runbooks/upgrade.md#refreshing-guidance-in-running-sessions).

## Rules

The rules about who owns an address, takeover and rejoining are [messaging's rules](messaging.md#rules); the rules here are the contract of the calls that carry them.

1. **Every call that acts for an address names its session.** `bus_join`, `bus_takeover`, `bus_publish`, `bus_directory`, `bus_bulletin`, `bus_read`, `bus_wait`, `bus_ack`, `bus_leave` and `bus_wake` take `session`; read-only `bus_attention`, `bus_owned_addresses`, `bus_observe_wake` and `bus_check_wake_binding` also name it to select or check exact holdings; the other six lookups (`bus_orient`, `bus_peers`, `bus_history`, `bus_queries`, `bus_run_query` and `bus_query`) don't. A missing, blank or placeholder value is refused with an actionable identity message under [Refusals](#refusals) (messaging rule 1).
2. **A call from a session that doesn't own the address is refused, and a refusal changes nothing.** `bus_publish`, `bus_directory`, `bus_bulletin`, `bus_attention`, `bus_read`, `bus_wait`, `bus_ack` and `bus_leave` get the "belongs to another session" or "has not joined" message; a join of a held address gets "held by another session"; a join, takeover, leave or publish whose address changed before its write gets that change's refusal or "changed while this call was deciding" (messaging rules 2, 3 and 8). An unconfirmed write is not a refusal: it may have committed, so it undoes nothing.
3. **Codex owners choose delivery on every join.** Omitting `codexThreadId` selects manual reads, including on renewal. When supplied for runtime `codex`, it must equal `session` (messaging rule 10).
4. **`bus_takeover` requires `holder`,** the holder's current join id from the refusal. `bus_join` has no `takeover` parameter (messaging rule 4).
5. **A wait for arrivals lasts at most 50 seconds.** `bus_wait` first reads immediately. Expiry while waiting returns an empty list before an acknowledgement is attempted, or a recoverable error once an acknowledgement is in progress. `bus_wake` is for the hook, not for sessions.
6. **Every query reads one commit of one ledger and says how complete it is.** Both query tools check the ledger incarnation before and after the read. `bus_query` uses `t` in the request path. `bus_run_query` verifies the commit selected at `t` and pins the data by digest. Raw SPARQL is validated and regenerated before it is sent, without `FROM`, `GRAPH` or `SERVICE`, and reads only the projected predicates, so session claims stay off every query surface. For raw SPARQL, `complete` reports only whether the provider's answer fit the row and byte caps. Saved queries never claim `complete` past a cap, past damage they did not check, or for a ranked match ([connections](connections.md#rules)).
7. **Annotations say what a tool does to the caller's world.** All tools are closed-world. Only `bus_takeover` is destructive. A tool is read-only only if it moves nothing, not even a cursor, so only the nine lookups/observations are. A new tool is annotated the same way, since Codex's approval follows the annotations.
8. **Wake texts carry no text from other sessions,** and the Codex nudge's first sentence never changes.
9. **The tools and parameters named on this page are the tools and parameters in code.** A new tool, a new parameter, a changed bound or a changed refusal updates this page in the same change; `test/docs-coverage.test.ts` fails otherwise.
10. **Every parameter and every result field has a description in its schema,** and a bounded one (`limit` an integer of at least 1, `t` an integer, `timeoutSeconds` from 0 to 50) says so in its schema, so the schema refuses a bad value (`limit` of 0, for one) with a message that names the bound.
11. **Release selection verifies an externally anchored immutable cohort before changing a binding.** Self-consistent manifest contents alone are insufficient; activation names its recorded digest. Configuration, credentials, delivery identity and cursors remain outside the release and are retained.
12. **Each Bus procedure declares only the refusals it can return.** The [service contract](../../services/bus/src/service/contract.ts) composes procedures that select from [shared failure definitions](../../services/bus/src/service/model/dto/failures.ts). For example, [mailbox read](../../services/bus/src/service/modules/mailbox/contract/read.ts) can refuse a caller who lost ownership. [Reconcile](../../services/bus/src/service/modules/wake/contract/reconcile.ts) requires the resident delivery loop. The [dispatch procedure](../../services/bus/src/service/modules/wake/contract/dispatch.ts) requires the authenticated station. [Switch control](../../services/bus/src/service/modules/wake/contract/switch-home.ts) requires the private switch caller. All three can return `FORBIDDEN` for the wrong caller. [Local MCP](../../plugins/server/mcp/bus/src/index.ts) derives its possible failures from the [interactive operations](topology.md#inside-one-machine). Those operations exclude the three private calls, so `FORBIDDEN` is outside the declared tool failures. Input validation can reject a malformed request before a handler runs.

## Why

Why addresses have owners, why `session` is an argument and optional in the schemas, and why takeover names the holder's join id are in [messaging](messaging.md#why).

- **`bus_takeover` is a tool of its own, so the annotations stay true.** Codex asks approval for a destructive tool and refuses it under approval policy `never`, and an annotation belongs to a tool, not to a parameter. With `takeover` on `bus_join`, the join had to be marked destructive, which left a read-only Codex thread unable even to join itself, or marked safe while it could replace another session. Split, `bus_join` touches only the caller's own state. The annotation is not the human's authorisation: the description still says "only when the human says so".
- **MCP over HTTP on loopback, one `serve` per machine.** Each client uses its local endpoint. The writer keeps one set of ownership checks, address locks and cursor writes. An enrolled station forwards participant calls through the [private connection](connections.md) and performs native actions locally. The loopback listener checks `Host` on both machines.
- **A matching error code alone cannot justify recovery.** A defect can carry the same code as a declared refusal. Even a genuine refusal can coincide with a cleanup failure. The [service](../../services/bus/src/service/model/errors/bus.ts) masks defects before oRPC reduces concurrent failures to one error. The [resident loop](../../plugins/server/local/reconcile/src/index.ts) passes only a defined `LEDGER_ERROR` to Habitat for retry. The [MCP adapter](../../plugins/server/mcp/bus/src/index.ts) checks `isDefinedError` and validates address and recovery data before returning them. Cancellation still interrupts the underlying work. The [mailbox tests](../../test/habitat-mailbox.test.ts) exercise these distinctions.
- **The CLI is an MCP client of the local `serve`.** Only `serve` touches the store, so the token stays with it and every command passes the same ownership checks and locks as an agent. A CLI that opened the store itself would bypass both.
- **The instructions are the minimum protocol, and the skill carries the rest.** Instructions are read at connect and kept for the session, so they hold only what an agent must do to join, read, reply and leave safely, and drop what it can't act on. Guidance that spans calls goes in the skill, which a host loads on demand; a single call's contract goes in its tool description.
- **The wake asks for one action.** An existing owner needs the address and the tool, not the recovery manual or a second call for orientation. Read recovery belongs on the consuming tools, where the caller chooses a key before sending. Already queued nudges and established connections can retain earlier guidance; the shorter hint does not depend on them refreshing in lockstep.

## Limits

- **The CLI can't read mail.** There is no `read`, `wait`, `leave`, `history` or query subcommand. A shell-only agent can join, publish and list peers, but can't receive or leave. Known limit.
- **Recovery after a lost read response depends on the key.** For a consuming `bus_read` or `bus_wait` sent with a `readId`, repeat the same call with that key while you still hold the address in the same run. Without a key, the call may already have advanced the cursor: inspect `bus_history`, which does not guarantee reconstruction of the exact batch. A peek does not advance the cursor. See [messaging rule 8](messaging.md#rules).
- **Bus refusals have no code.** The error result carries text only, so callers match wording.
- **Recipients and `replyTo` aren't checked.** A message to an address nobody has joined is accepted. A later joiner starts at the present and doesn't see it unless it joins with `replay` or reads `bus_history`. The same goes for a `replyTo` naming no message. Known limit.
- **Check literal text in the subject and body.** A [ranked search](../platforms/fluree.md#full-text-search) in `bus_history` or saved `search` can match just one of several words. An empty ranking cannot prove absence. If you know the ID, use [saved `messages`](#bus_run_query). To rule out a phrase in a time window, page through saved `history` without work filters. The window includes `fromTs` and excludes `toTs`. Inspect the text on every page and require `complete: true` on the last. Keep the same `ledger` and `t` when checking a saved result. A participant filter limits the conclusion to the specified senders and literal recipients.
- **Queries need Fluree.** The tests' JSONL ledger has no query engine, so every query tool, the `bus_history` and `bus_peers` presets included, refuses on it. Fluree's scoring statistics are not necessarily fixed by `t` ([platforms: Fluree](../platforms/fluree.md#query-limits)), so a traversal's later pages continue the ranking its first page evaluated, each entry once, while the bus holds it. A new search at the same `t` can change order or omit a previously scored match. If all indexed values of a field disappear, earlier text can remain readable without a score. A held ranking ends at its 10-minute expiry or a restart, and when the bus holds as many as it can, a search needing more than one page is refused rather than shortened (see the next limit). Known limits.
- **Held search rankings live in the serving process and end only at their expiry.** A restart ends them all, and their cursors are refused. A ledger replacement refuses them at once, but each one keeps its share of the store (128 rankings, 32 MiB) until its own 10-minute expiry. Until then, a new search that needs more than one page can be refused with `QueryCapacity`, while single-page searches still run within their own ranking's bounds. Nothing evicts, ranks again or reclaims room earlier. Accepted limit.
- **Raw rows are bindings.** After [external retractions](connections.md#limits), even a `bus_query` answer with `complete: true` can omit rows or report incorrect aggregates. To page through bindings, use `ORDER BY` and `OFFSET` or a keyset at the same `t`. Known limit.
- **Aggregates do not check damage.** `counts` and `director-dm-volume` count graph predicates without decoding entries, so they are never complete and `missingJson` is only a lower bound. Known limit.
- **Claude Code approval is not established.** The matrix follows Codex's rule. Nothing here claims that Claude Code's permission rules follow the annotations. Unverified.
- **The hook needs the same port as `serve`.** It inherits Claude Code's environment, not the shell's, so a non-default `AGENT_BUS_PORT` must be set there too. Accepted risk.
- **Release verification is provenance checking, not protection from an owner who can rewrite local files.** Signatures, extended attributes, concurrent operators and adversarial filesystems are outside its contract. Source launchers do not isolate caller `bunfig.toml`; the sealed explicit config is a release binding's protection.

## Rests on

- [Rex session selection and restart](../platforms/rex.md) underpin the optional installation commands.

- [Codex: approvals for MCP tools](../platforms/codex.md#approvals-for-mcp-tools): the rule that makes the annotations decide whether a call is asked for approval, and the modes that change it.
- [Codex: thread ids and `CODEX_THREAD_ID`](../platforms/codex.md#thread-ids-and-codex_thread_id): the thread id a thread's shell exposes as `CODEX_THREAD_ID`, which `session` carries.
- [Claude Code: session ids](../platforms/claude-code.md#session-ids): `CLAUDE_CODE_SESSION_ID`, which a `/clear` or fork changes; [hooks](../platforms/claude-code.md#hooks): the hook input's `session_id` equals it.
- [Fluree: query limits](../platforms/fluree.md#query-limits) and [full-text search](../platforms/fluree.md#full-text-search): how a query is pinned and budgeted, and what search ranks with.
- [Bun: runtime and TOML](../platforms/bun.md#runtime-and-toml): exact-runtime selection and caller-directory configuration.

## History

- [Writer presence and history](../frames/writer-presence-history.md) qualifies the existing opt-in for longer ranges.

- [Station delivery](../frames/station-delivery.md) checks both Codex claims at the private boundary.

- [Station recovery](../frames/station-recovery.md) records the retirement-only client.
- [Fixed home recovery](../frames/fixed-home-recovery.md) records the local inspection and settlement client.
- [Fixed station dispatch](../frames/station-dispatch.md) records the private action protocol.

- [Station read](../frames/station-read.md) records a disposable authority update and lost-reply check.
- [Participant station](../frames/station-client.md) records the independent client, binding and two-machine check.
- [Station queries](../frames/station-queries.md) records a viewer and CLI sharing a writer with resident clients.
- [Station mail](../frames/station-mail.md) verifies key handling, cancellation and wait deadlines.
- [Station writes](../frames/station-writes.md) compares session ownership and checks lost write replies against durable receipts.

- [Private Rex links](../frames/rex-links.md) records the initial selection and recovery evidence.

- [Habitat installation](../frames/habitat-installation.md) records operator selection and the first-use handoff.
- [Habitat writer](../frames/habitat-writer.md) records installation checks, the shared listener and shutdown behavior.

- [Conversation inbox](../frames/conversation-inbox.md): why the ordinary result omits origin and the native wake omits repeated procedure.

Frames are indexed in [frames/README](../frames/README.md).

- [Release packaging](../frames/release-packaging.md): immutable cohorts, anchored verification and release-tool contracts.
- [search-retained-selection](../frames/search-retained-selection.md): search evaluates its ranking once per traversal and the bus holds it for later pages, with bounded capacity and expiry.
- [turnaround-query-design](../frames/turnaround-query-design.md): the saved-query catalogue, pinned snapshots and cursors, explicit completeness, and raw SPARQL restored under validation and caps.
- [public-query-containment](../frames/public-query-containment.md): temporarily withdrew public SPARQL with a fixed refusal; retired by turnaround-query-design.
- [bus-design-query](../frames/bus-design-query.md): independent public message and peer projection, with upstream error bodies omitted; query evaluation is a separate boundary.
- [address-ownership](../frames/address-ownership.md): the `session` argument on every call, the refusals, and the CLI's session defaults.
- [claude-wake](../frames/claude-wake.md): `bus_wake` and the `claude-wake` command.
- [one-codex-route](../frames/one-codex-route.md): the tool annotations, and one `serve` per machine.
- [nudge-hygiene](../frames/nudge-hygiene.md): takeover split out of `bus_join` into `bus_takeover`.
