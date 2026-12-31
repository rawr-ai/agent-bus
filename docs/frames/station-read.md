# Recovering a read across an authority update

[BUS-194](https://linear.app/mateic/issue/BUS-194) · 31 December 2026.
This is the first delivery step in [one authority](one-authority.md).
It covers disposable installations. Both installed writers remain in service.

## Decision

Keep one Bus service and one tool catalogue. Authenticate the installation
on each private request and pass that identity to the service. Keep a
station connection independent of the release ID. A release-specific URL
still protects existing local installer checks.

The two identities answer different questions. The station key identifies
the installation. The join says which session holds the address. An
unchanged join on another installation cannot read a batch even with the
correct session and read ID. A genuine renewal by the same session and
runtime can move the join. A takeover ends that run.

## What would disprove this design

The client must remain running without storage access. After a committed
read loses its reply, a compatible replacement must reproduce the original
ordered batch despite later mail and a subscription change. An incompatible
replacement must refuse the operation before consuming anything. One stalled
address must allow an unrelated reader to finish.

## What ran

A single Bun 1.5.0 client had a separate home and station key. Its process
could open the test Unix socket. A sandbox denied TCP and reads from the
writer's directory. The client did discovery once and made one POST per
operation, without redirect, rejoin on error or automatic retry.

The test used Fluree 4.2.9 in memory with authentication required and
independent receipt reads through the ledger service. We bundled the real
CLI and ran one supervised writer at a time. The first candidate exposed
the keyed read. The second also limited the response allowance, isolated
station startup failures and drained both listeners concurrently. The
incompatible control was the application from [#412](https://github.com/rawr-ai/agent-bus/pull/412)
on the same disposable installation. The relay forwarded the versioned
path unchanged to its loopback server without the station key.

| Operation | Observed result | Ledger head |
| --- | --- | ---: |
| Join on A and publish | One message on a future topic, one on the original topic and one direct message | 7 |
| Read and withhold the response | Stored acknowledgement from 1 through 7 covering the latter two messages, confirmed independently before closing the client socket | 8 |
| Read a sibling mailbox before dropping the first reply | The sibling received its intended message while the first client still waited | 9 |
| Publish on the future topic during the incompatible control | Another keyed read got HTTP 404 on the original route. No fallback or consumption | 10 |
| Renew the original join on B with the new topic | The same process retained the original position. The resident caller and an excessive result allowance were refused | 11 |
| Retry the original read ID | Same two ordered IDs and receipt bounds, marked replayed. The earlier decoy stayed excluded | 11 |
| Read with a fresh ID, then read again | Only the later message, followed by an empty result | 12 |
| Take over from a different session | The original station could no longer replay the first receipt | 13 |

The relay read the authority response and verified the committed receipt
before destroying the downstream socket. The client observed a transport
failure. A separate [Habitat integration test](../../test/habitat-mailbox.test.ts)
interrupts a real MCP client **after** storage accepts the acknowledgement
and **before** the handler can return. It checks one append, replay and
the next unread message. The service test holds the address permit before
the append to check actual exclusion and progress elsewhere.

## What changed after review

- An unbounded result allowance could commit a batch too large for a client
  to recover. The private exchange limits the carrier before admission.
- Two idle HTTP clients could cost two consecutive grace periods. In a
  disposable listener check with incomplete requests on both sockets,
  closing the two scopes together reduced that interval from about four
  seconds to two. Startup still binds the resident port first.
- A missing key now closes only the optional station route. Rotation on
  an existing connection rejected the old key and accepted the replacement.
- A stored working directory can belong to a different machine. The service
  skips lookup for foreign and unidentified installations, including after
  an upgrade. A legacy local join with an oversized directory still refuses
  a publish or notice that would exceed the carrier bound.
  Only resident recipients receive the local scheduler's direct hints.

## What remains

No physical cross-machine link, existing Desktop, hosted grant, station
origin, remote native action or production upgrade was exercised. The
application proof assumes a private authenticated channel to the intended
authority. It does not establish that channel for a real installation.
The station adapter, enrollment and native handback must still replace
their installed counterparts before removing any existing writer.

## Moved into current docs

- [x] Contract in [interfaces](../architecture/interfaces.md#private-station-reads) and private endpoint instructions.
- [x] Ownership in [topology](../architecture/topology.md#inside-one-machine).
- [x] Agent guidance stays unchanged. The qualification endpoint has no participant rollout.
- [x] No new Codex, Claude Code or Fluree behavior is assumed.
- [x] Disposable check in [operate](../runbooks/operate.md#run-an-isolated-bus-for-checks).
