# A participant station without a writer

[BUS-195](https://linear.app/mateic/issue/BUS-195) and
[BUS-196](https://linear.app/mateic/issue/BUS-196) · 31 December 2026.
Follow-up to [the first authority read](station-read.md).

**Keep a thin local MCP entrypoint.** An unmodified client recovered the same
receipt through an authority update. The station held no ledger credentials
and had no direct network path to the database. The experiment covers manual
join and keyed reads. It leaves the installed writers in place.

## What the station owns

```mermaid
flowchart LR
    C[Local MCP client] -->|loopback| S[Habitat participant station]
    S -->|TLS over private Unix forward| A[Habitat authority]
    L[Resident client] --> A
    A --> B[Bus service]
    B --> F[Fluree]
```

The station authenticates the authority before sending enrollment data. It
negotiates the local protocol, checks the narrow tool inputs and validates
results. A readable socket alone cannot identify a ledger. Bind the call to
both installations and an operator-selected history anchor. Keep changing
heads, build identifiers and socket names out of that identity. The authority
checks the enrollment and expected target independently of the address and
session. All actual ownership decisions still go through one service.

The private link uses [Bun's Unix fetch](https://bun.com/docs/runtime/networking/fetch)
and [TLS options](https://bun.com/reference/bun/TLSOptions). This avoided
a new TCP listener, a signing protocol and an HTTP proxy that handles
plaintext credentials. One scoped Effect client discovers the tools at
startup. Every later tool call gets one exchange with fresh enrollment
checks. The local listener shuts down before the private client is released.

## Evidence

Disposable trials used Bun 1.5.0, Fluree 4.2.9, the MCP SDK 1.32.2 and real
Bus services. The two compatible authority builds differed in build ID.
They did not model arbitrary version skew.

| Check | Observation |
| --- | --- |
| Separate processes and homes | Bundle inputs included contracts, station code and a private file reader. No store, writer or native executor was required. The station ran with outbound TCP disabled. |
| Real clients | A June initialize offer negotiated November. A July client used the same listener. Two calls at startup discovered and listed the two tools. An unexpected Host and a browser Origin each returned 403. A different session could not consume the mailbox. |
| Lost success | An encrypted relay dropped the reply after the independent ledger witness saw the two-message acknowledgement at transaction 8. Another address read its own mail. An incompatible authority could still serve its resident client, while the station refused the operation. |
| Independent replacement | After a renewal with changed topics the same key returned both original IDs and receipt through 7. The ledger stayed at 11. Only the later message appeared on the next read. An empty read did not advance the head. Takeover ended the old session's access. The station process stayed up. |
| Two machines | One SDK client on the second machine used a private Unix forward. The join named its installation. The first read advanced 5 to 6. Replay after replacement left 7 unchanged. A new read advanced to 8. Withdrawing the enrollment refused fresh and repeated reads at 9 while resident reads worked. Both isolated installations were removed. This run did not inject the reply loss. |

An independent SDK check found that attaching RPC diagnostics to structured
content caused the SDK to validate them against the success schema. An
internal error surfaced as an invalid result and lost the caller's read ID.
The station now gives text-only recovery instructions on uncertain exchanges,
including defects returned inside successful MCP envelopes. It rejects a
wrong join address or nonempty batch without the matching consuming receipt.
A declared refusal keeps its classification. The SDK test exercises each
outcome with one upstream call. It cannot establish whether a write landed.
The ledger check above establishes that separately.

## Shared query capacity

**Keep the current limits for the next comparison.** One authority combines
two sets of callers. A full pool can deny new rankings at either station.
A real demand measurement must precede rollout of the shared query path.

Eight disposable checks compared one service with two using independent
installation contexts, a synthetic gateway, resident loopback MCP and the
viewer RPC path. The director repeated the checks on the reviewed service.
Refreshes were accelerated and expiry used a process-local clock advance.

| Demand | One authority | Two authorities |
| --- | --- | --- |
| Four calls from each installation | All eight finished, four concurrent | All eight finished, eight concurrent |
| Forty held searches each | All fit | All fit |
| Eighty held searches each | 32 capacity refusals | All fit |
| Descriptor allowance | 32 MiB total | 64 MiB total |

With all 128 rankings held by one installation, the sibling could still
read history and use an existing ranking. Its first new multi-page search
failed until space returned. The viewer exposed an unavailable upstream
without partial success. Cancellation released capacity, a waiting sibling
entered before seven later requests, and a queued viewer reached its
ten-second deadline before the service's fifteen-second limit.

Equal grants could continue a ranking after fresh authorization. Changed
criteria, history identity or visibility did not grant access. Restart or
expiry refused a lost ranking. Pinned history could resume at its verified
cut. The checks establish neither a reservation per installation nor
production demand, resident heap usage or Fluree throughput. The participant
entrypoint still exposes no query tool.

## What remains

Keep the two installed writers until the remote native action, normal
participant operations and recovery path are qualified. An authenticated
manual read says nothing about the recipient Desktop executing a nudge.
A paired launch or a changed store needs its own evidence.

## Moved into current docs

- [x] Private contract in [interfaces](../architecture/interfaces.md#private-station-reads).
- [x] Responsibility in [topology](../architecture/topology.md#inside-one-machine). [Connections](../architecture/connections.md) keeps the existing query limits.
- [x] No participant rollout or change to ordinary agent guidance.
- [x] No new Codex, Claude Code or Fluree platform assumption.
- [x] Disposable checks in [operate](../runbooks/operate.md#run-an-isolated-bus-for-checks).
