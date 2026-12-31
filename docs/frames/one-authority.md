# One Bus authority, local execution

[BUS-193](https://linear.app/mateic/issue/BUS-193) · 31 December 2026 · Decision for development.
[Topology](../architecture/topology.md) describes the installed design.
[Desktop selection](desktop-routing.md) addresses a separate question on one machine.

**Ship ordinary mailbox changes once.** Run one Habitat authority beside
the existing Fluree ledger. Keep a small station on each machine, including
the database host. The authority decides who may read and what was received.
The station decides whether the intended native conversation can act. An
authority outage will interrupt both stations, even when storage is healthy.
Accept that cost only with a bounded restart and proven recovery.

## What we would build today

A person can find a peer, leave work for that peer and come back later to
see what happened. The peer can change machines or go offline. A new holder
inherits pending mail. Only the continuing holder can replay a prior batch. A team can follow a topic without surrendering control of
anyone's native session.

Three journeys justify the product.

1. **Ask the right peer.** Look up an address, purpose, current holder and
   reachability. Join, renew or explicitly take over. Publish to people or a
   topic with an operation ID and source references. Confirm an unexpected
   audience. A sender can recover a lost confirmation without publishing twice.
2. **Resume work safely.** A manual participant checks when ready. An enrolled
   original may receive a content-free hint. A queue add, an executing turn
   and a mailbox receipt answer different questions. Check ownership again,
   read in order and retry a lost reply with the original read ID. A team
   seeking any qualified worker can assign a new address explicitly. Losing
   contact never appoints a substitute.
3. **Recover the reason.** A successor finds a decision, its correction,
   the original source and unfinished commitments weeks later. Durable
   messages, reply links, work references, orientation and pinned history
   supply organizational memory. Show the snapshot, ranking limits and gaps.
   Keep private native transcripts outside this record.

```mermaid
flowchart LR
  subgraph S["Each station"]
    C["MCP clients, CLI and hooks"] --> L["Local endpoint"]
    V["Viewer"] -->|"four read-only views"| L
    N["Local execution"] --> O["Selected original"]
    O -->|"owner read"| L
  end
  subgraph A["Ledger host"]
    P["Private peer"] -->|"granted calls"| B["Habitat Bus authority"]
    P -->|"mail.wake"| E["Eligible hosted chat"]
    B --> F[("One Fluree ledger")]
  end
  L -->|"authenticated requests"| B
  N -->|"pull and reconcile"| B
  B -.->|"eligible address only"| N
  classDef authority fill:#dceef9,stroke:#28536b,color:#142939
  classDef station fill:#e4f4e8,stroke:#326342,color:#152f20
  class B,F authority
  class L,N station
```

### Smallest target tree

The paths below describe the destination. Braces group siblings. Each
project uses the Habitat manifest and normal workspace checks. Each service
keeps its public client and private contract, router and implementation.
The four programs have independent release lifetimes. Only the authority
opens the store for ordinary application work.

```text
apps/
  authority/{authority.app.ts,server.ts,runtime/profiles/authority.ts}
  station/{station.app.ts,server.ts,cli.ts,runtime/profiles/{local,cli}.ts}
  private-peer/{private-peer.app.ts,server.ts,runtime/profiles/peer.ts}
  viewer/{viewer.app.ts,server.ts,runtime/profiles/viewer.ts}
plugins/
  server/mcp/bus/src/{index,toolkit}.ts
  server/api/{station,switch}/src/index.ts
  server/local/reconcile/src/index.ts
  server/internal/viewer/src/index.ts
  cli/topics/{bus,installation}/src/index.ts
  web/app/viewer/src/
services/
  bus/src/{client.ts,service/}
    service/{model,db,modules/{membership,messaging,mailbox,orientation,queries,wake}}
  station/src/{client.ts,service/}
    service/{model,modules/{participant,enrollment,dispatch,handback}}
  hosted/src/{client.ts,service/modules/}
  viewer/src/{client.ts,service/modules/}
resources/
  store/{contract.ts,providers/fluree/}
  coordination/{contract.ts,providers/memory/}
  link/{contract.ts,providers/private/}
  installation/{contract.ts,providers/{files,sqlite}/}
  native/{contract.ts,providers/{codex,rex}/}
  identity/{contract.ts,providers/clerk/}
  watches/{contract.ts,providers/sqlite/}
  pages/{contract.ts,providers/loopback/}
packages/
  protocol/src/
  history-contract/src/
  viewer-contract/src/
```

Reuse the single MCP catalogue. The station forwards the participant's
exchange. Keep a separate station API **only** for private capabilities
such as local execution admission and installation proof that agents must
never call as interactive tools. Use a single private connection for both.
The switch endpoint belongs to local instance control. The viewer's browser
model stays in its web plugin. The history criteria are shared by the reader
and viewer, the viewer contract by its browser and server, and protocol
values by actual callers and implementations. A service's shared domain
logic belongs in its root model. A module's private rules stay in that
module. No top-level runtime directory, generic event framework or second
service router for the same operations.

### What each decision costs

| Concern | Keep or delegate | Replace or drop |
| --- | --- | --- |
| Storage | One Fluree history, guarded writes, ledger identity and verified ancestry. The store provider owns I/O. The Bus service owns persistence semantics. | Remove the station's Fluree client, token, database forward and second change feed. No second database for mail. |
| Unread state | Keep per-address positions, complete ordered reads, exact receipts and read-time topic membership. A change event asks the reader to look again. | Drop station history reconstruction. No local cursor or fan-out table. A future indexed current view must also handle old topic changes, replay and incomplete evidence. |
| Placement | One service lifetime for exclusion by address, change observation, queries and caches. Preserve progress on unrelated addresses. | Remove the extra writer and paired long-scan protocol. No global work queue. |
| Identity | Authenticate the station on every request. Derive actor from permitted operations. Verify the current join and session separately. Keep hosted grants and conversation binding. | Drop the assumption that the caller runs on the store host. Never select a station from tool arguments or a reused connection. |
| Notification | Prefer host-managed subscriptions. Recheck eligibility after startup, gaps, reconnect and renewal. Only confirmed empty mail authorizes idle cleanup. | Suppression and uncertainty cannot retract a pending nudge. No durable work assignment in a notification. |
| Execution | Stations own native access, local grants, Stop, uncertain post evidence and handback. CIM owns account changes. | Drop remote native control and speculative second submissions. Keep manual readers manual. |
| Deployment | Habitat owns composition, supervision, shutdown and telemetry. Each app proves the compatibility it needs. | A compatible domain release should replace one package and restart one authority. Remove exact paired-build checking and the viewer rebind for that release. |
| History | Keep commit-bound saved queries, explicit references, damage reporting, current orientation and read-only investigation. | No private transcript warehouse. Never rerank page two after a search handle expires. |
| Scheduling and extensions | Let external systems own schedules, source events and work status. Accept verified publications with stable operation IDs. | No new scheduler, issue board, general worker pool or delivery backend. |

### Which adapters earn their place?

[Croncierge](https://github.com/jlowin/croncierge/blob/main/docs/messages.mdx)
shows how little ceremony an agent needs to address a peer. Its
[subscriptions](https://github.com/jlowin/croncierge/blob/main/docs/subscriptions.mdx)
last for a connection and its [message board](https://github.com/jlowin/croncierge/blob/main/src/croncierge/message_board.py)
has explicit read tracking. [Board](https://vercel.com/docs/board/concepts/inbox)
separates an actor's inbox from following work and supports
[MCP Events](https://vercel.com/changelog/vercel-board-now-supports-mcp-events).
Borrow the simple user experience. Neither comparison establishes who may
execute an existing original or replay its old read after a change of owner.
Replacing the store would leave those obligations with us.

| Adapter | Gap today | Retire it when the intended consumer demonstrates… |
| --- | --- | --- |
| Authenticated station link and local loopback entry | Current clients expect a local endpoint. They cannot name their own trusted installation. | A supported binding can supply the verified installation per request, reject incompatible operations and preserve cancellation, local origin and retry IDs across reconnect. |
| Codex queue and ordinary borrow | An enabled address requires its exact original, approved home and current grant. A fixed Desktop uses only its queue. | With both intended clients open, each independently executes, reads and replays its own mail, honors Stop, returns control, and repeats after restart without a crossed or repeated input. |
| Claude hooks | [Claude Code subscriptions](https://code.claude.com/docs/en/mcp#subscribe-to-events-from-an-mcp-server) have client and session limits. Compact recovery, waiting and a new conversation have different semantics. | Each supported client wakes its own continuing session, catches up after gaps and compaction, and stops on replacement or revocation. Retire per client. |
| Rex observation and links | A live enrollment depends on local instance evidence and the selected ledger's history. | A supported binding supplies both with the same retirement and replay checks, or the last enrollment and pending work are gone. |
| Private peer grant and watch bridge | [Hosted Events](https://developers.openai.com/plugins/build/mcp-events) already carries [`mail.wake`](../architecture/interfaces.md#hosted-events). The peer still restricts tools and binds accounts, conversations and subscriptions. | A replacement host enforces the same grants, revocation and catch-up, including a verified read by the intended chat. Hosted notification says nothing about local Desktop execution. |

## Why change the hybrid?

A compatible release already rolls without a simultaneous database hold.
A second writer also lets the remote station keep working when only the
store host's **Bus process** stops. That advantage was visible in both
repeats of the comparison. Losing the ledger link still stops remote mail.

The cheaper alternative is to version only the [paired scan](wake-evidence.md)
instead of comparing both builds. It helps mixed releases. It leaves a
second domain deployment, database credentials, repeated provider exchanges
and an independent installation history check. In the current deployment
a domain change reaches two packages, two writer launches, a remote viewer
binding and the paired compatibility check. The target is one authority
update and zero adapter or viewer replacements for a compatible change.
It adds one authenticated private route, key rotation and revocation,
version negotiation, reconnect and an outage shared by both stations.
**Reconsider if a normal mailbox change still requires replacing the station
or if one authority cannot preserve native admission and recovery.**

### Matched placement trial

The disposable trial used [the source under test](https://github.com/rawr-ai/agent-bus/tree/0d4d8efcbfb947ea2343a2e51c46878773fa39e5),
Bun 1.5.0 and Fluree 4.2.9 on one machine. The installation remained on
[#410](https://github.com/rawr-ai/agent-bus/pull/410). No production data
or native queues entered this trial.

1. Create a sender and a subscriber. Publish to a subscribed topic, insert
   4,001 unrelated transactions, then publish directly. Freeze a file-backed
   Fluree copy at transaction 4,006. Reopen it in hybrid, authority,
   authority, hybrid order. Match the incarnation, head and full commit
   before each run.
2. Use the same unrestricted reader and production membership, messaging,
   delivery, mailbox and ledger functions. Give the hybrid two store clients
   and the authenticated paired scan with the current commit checks. Give
   the candidate one store and shared address permits. A disposable Unix
   endpoint authenticates the remote caller, selects its installation and
   refuses a caller override, bad credential or unsupported revision.
3. Add 3 ms per simulated remote exchange on both paths. Count request and
   response **body bytes** at each crossing. Exclude headers, connection
   setup and link framing. A scan returns coverage and binding evidence to a
   stand-in for native delivery. A publish returns the ID only. The trial
   omits the full MCP envelope, continuous listeners, SSH and actual clients.
4. Check both cold messages and repeat at the same cut. Exercise the
   interrupted read below. Then repeat a direct publication, remote
   consuming read and local sibling read sequentially 20 times per run.
   Check the exact message ID on both reads. Use nearest-rank p95 over the
   40 short observations per design. Report cold observations individually.

| Operation | Hybrid remote requests → one authority | Remote body bytes per call, mean or exact | Hybrid ms → one authority ms |
| --- | ---: | ---: | ---: |
| Publish | 21 → 1 | 55,749 → 251 | median 107 → 28, p95 166 → 35 |
| Owner read | 41 → 1 | 137,608 → 563 | median 196.5 → 28, p95 273 → 39 |
| Local sibling read | 0 → 0 | 0 → 0 | median 28.5 → 23, p95 112 → 31 |
| Cold eligibility | 19 → 1 | 46,815 → 557 | 120 and 88 → 20 and 18 |
| Replay | 31 → 1 | 115,908 → 772 | 140 and 141 → 27 and 23 |

Each hybrid cold lookup actually delegated once. The existing saving on a
long scan belongs to the baseline. The 40 remote owner reads moved 5,504,310
body bytes across the link in the hybrid and 22,500 in the candidate.
**Both did the same 1,640 provider requests and 5,504,310 provider body
bytes** for those reads. The result identifies avoidable remote work.
It gives no production latency forecast, contention result or evidence
of lower Fluree memory demand. [BUS-192](https://linear.app/mateic/issue/BUS-192)
remains the counterexample for provider slowdown.

### Recovery evidence and limits

The remote join recorded the expected installation. The other installation
could not read with the same session and read ID. After a topic change the
reader received earlier topic mail and direct mail in order. We withheld the reply
after commit and independently observed one acknowledgement.
A local sibling published and read while the simulated station was offline.

With storage up and the authority stopped, the hybrid's remote peek worked
twice. The candidate's socket was unavailable twice. After recreating the
service, changing the subscription again and adding later mail, the same
read ID recovered the ordered batch and original receipt with the replay
flag. Position and head stayed fixed. A takeover fenced the old caller and
the old ID. The new holder's fresh read received just the later mail.

The harness withheld a completed result, returning an error to the remote
client. It restarted the same code and short-circuited the station's
offline call. The next proof needs an actual broken connection across a
compatible release, concurrent work and the ordinary client. Existing
[fixed Desktop controls](fixed-desktop-delivery.md) remain separate.
The two signed-in originals still require [BUS-74](https://linear.app/mateic/issue/BUS-74).

## Moving the existing callers

Start with the request the user can observe. The table reads both ways.
A component stays until its last caller has an evidenced replacement.

| Existing paths | Destination and owner | Last check before removing the old path |
| --- | --- | --- |
| `apps/agent-bus/{server.ts,src/serve.ts,runtime/profiles/writer.ts}`, `services/bus/src/client.ts`, `resources/{coordination,store}` | Authority app and Bus service. Architecture owns the crossing, Coordination & Feed the receipt, History & Search the reader. | All stations share a single opening, change stream, address permits and query pool. A wait releases its permit. Canceling the client releases actual work. A sibling can finish during a stalled read. |
| `plugins/server/mcp/bus`, `apps/agent-bus/src/{listener,local-host}.ts`, `resources/{upstream,forwarding}` | Agent Experience keeps one MCP projection at the authority. A station link forwards it over private connectivity. | Preserve discovery, guidance, refusal and recovery data. Check the version before dispatch on every consuming call. A hidden method also refuses a direct call. Retire duplicate forwarding once its last caller moves. |
| `services/{participant,installation}`, `plugins/cli/topics`, `apps/agent-bus/{cli.ts,src/{bin,compact,claude,hooks}.ts}` | Station commands and enrollment. Keep installation files and local links there. | Verify first use, existing history, Rex enrollment and compact recovery. A publish after switching Git branches observes the sender's current branch or the established fallback. The authority never opens a foreign working directory. |
| `services/bus/src/service/modules/wake`, `plugins/server/{local/reconcile,api/switch}`, `resources/native` | Eligibility stays in Bus. Sessions & Activation owns station dispatch, local evidence and return with CIM. | An outdated holding, lost post reply, grant change or Stop cannot produce a second post. Reconnect observes both the mailbox and exact pending input. Borrow cleanup finishes on its original connection. |
| `plugins/server/api/paired`, `packages/protocol/src/paired.ts`, `resources/store/providers/fluree/wake-evidence.ts`, `services/bus/src/service/model/policy/paired-scan.ts` | History & Search runs the entire wake and attention read in the authority. | Include hydration of selected messages and the final cut check. No residual station lookup. Retire the requester, scan socket, dedicated forward, shared key and build comparison. |
| `apps/private-peer`, `services/hosted`, `resources/{identity,watches}` | Keep private peer admission, grants and watch lifetime. Delegate authenticated calls to the same authority. | Preserve its 18-tool scope, caller binding, watch renewal and signed-in operation. Keep the hosted version guard until its own compatibility proof passes. |
| `apps/viewer`, `services/viewer`, `plugins/{server/internal,web/app}/viewer`, `resources/pages`, `packages/{history-contract,viewer-contract}` | Viewer app, observation service and plugins stay read-only. Keep the four procedures and one bounded query client. | Verify a pinned investigation and cancellation from the existing browser. A compatible authority change leaves the viewer installed. |
| `scripts/install-launch-agents.sh`, startup checks and release packaging | Reliability & Operations owns independent station and authority deployment, verified history and recovery. | Remove remote token provisioning and the database forward only after installation checks and live callers pass without them. Verify revocation, package contents and service return. Preserve unrelated telemetry and hosted connections. |

### Delivery order and counterexamples

1. **Prove the actual read.** [BUS-194](https://linear.app/mateic/issue/BUS-194).
   Coordination owns the service. The Director owns ingress and integration.
   Use the existing MCP join and read. Keep a station process without store
   access alive. Interrupt a socket after commit, change only the authority
   to a compatible build, recover the exact batch and deny the wrong
   station. Reject an incompatible replacement even if discovery previously
   succeeded. Test one stalled address and a progressing sibling.
2. **Move the rest of the callers.** Experience and History verify sends,
   activity, wait, attention, queries, viewer, private peer and hooks.
   Count capacity before combining two pools. Unchanged limits reduce
   combined query permits from eight to four and retained ranking capacity
   from 256 handles and 64 MiB to 128 handles and 32 MiB. Exercise mixed
   workloads, refusal and continuation. A compatible historical cursor can
   survive only at its verified cut. An expired ranking requires a new search.
3. **Prove who can act.** Sessions and Coordination must preserve exclusion
   between delivery, reads and changes of owner. A final lookup followed by
   an unguarded local write loses a race to takeover. Test a pause between
   admission and enqueue, withdrawal, late mail, disconnect and restart.
   Bound the time spent under the address permit. A timeout alone cannot
   settle an uncertain native write. Keep ordinary handback independent of
   connectivity. No activation until that outcome is demonstrated.
4. **Switch once and remove the displaced paths.** Reliability rehearses
   on disposable state. Announce the change, drain affected admissions,
   reconcile uncertain work and fence previous writers before transferring
   authority. Preserve the latest ledger, queues, bindings and grants across
   repair. Verify installed callers, send the return notice and repeat a
   domain-only upgrade without touching the remote adapter. Remove the
   unused packaging, configuration, credentials and recovery branches.
   Leave no fallback that silently starts a second writer.

### Starting controls

At intake both installed packages were at #410. Both retained checkouts
were clean at #411. There was no open PR or independent local stack to
recover. The five [standing leads](../runbooks/stewards.md) retained their
remits. Architecture follows the contracts across owners without an
additional approval step. The Director owns sequence and acceptance.

Habitat CLI and SDK 0.43.2 verified 40 owners. In the isolated worktree,
hiding just `services/bus/**` from Nx left the files present. The normal
workspace check rejected the missing manifest from the matched authority.
Restoring discovery let the warm check verify all 40 again. Repeat when
wiring the new owners. This check proves inclusion. The actual consumer
must still prove which process handled its request.

## Moved into current docs

- [x] The [interfaces](../architecture/interfaces.md) continue to describe the installed tools. No new endpoint is enabled by this decision.
- [x] [Topology](../architecture/topology.md#history) links the decision. Its current rules change with installed behavior.
- [x] Participant instructions stay unchanged. Ordinary owner reads still apply.
- [x] The trial adds no platform guarantee. Client limits remain in the [platform register](../platforms/README.md).
- [x] [Steward assignments](../runbooks/stewards.md#choose-a-standing-peer) cover cross-service work. Replace deployment steps only when rehearsed.
