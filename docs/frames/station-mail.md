# Keep the ordinary mailbox call usable through a station

[BUS-202](https://linear.app/mateic/issue/BUS-202) · 31 December 2026.
Extends the [station write comparison](station-writes.md) to the calls
a participant makes after receiving a nudge.

## Decision

A nudge asks an agent to read its mail. The normal call supplies the address
and current session. An ordinary CLI send also works without a preselected
operation. Requiring extra arguments at the local station broke the first
journey and made the existing CLI exit before it sent anything.

Keep one set of Effect tools. Let the station choose an omitted key and
read allowance once before sending the request. Keep the private handler
strict. Only the authority can acknowledge mail. Only the caller can choose
to retry.

| Where the reply disappears | What survives |
| --- | --- |
| Authority to station | The station reports the effective ID and read allowance or the publication operation. Repeat an uncertain acknowledgement with the original peek receipt. |
| Station to caller | A key chosen before the call can identify the original outcome. Repeating an unkeyed request can start a new operation. |
| After the authority commits and is replaced | The same client and run of joins can recover the original receipt. Newer mail stays outside the recovered batch. |

A fresh peek carries a basis and the ordered message ID digest. The
station checks both. If the supplied ID already names an acknowledged
batch, the reader returns a replay. That result carries no new basis.

## What set the deadline?

A timed handler under the actual station, TLS socket and clients isolated
the private MCP deadline from the mailbox and storage. The original 30 s
deadline stopped both clients after 30.01 s. Changing only the deadline
for a wait gave these results with omitted IDs and allowances.

| November SDK and July HTTP clients | Observed |
| --- | --- |
| Handler returns after the former deadline | Mail at 33.54 s |
| Full empty wait | Empty result at 50.03 s |
| Handler exceeds the allowance | Recovery inputs at 55.02 s and a usable next call |

The maximum wait plus five seconds covers ordinary response work in this
test. A slow acknowledgement can still outlast it. No general timeout
increase or automatic retry followed.

## What the durable check proves

[Two writer boots](../../test/habitat-station-support.ts) exercised the
actual mailbox on a disposable ledger. An empty read, attention and a
fresh peek left the position unchanged. After dropping a successful ACK
reply and a consuming wait reply, the original clients recovered the
committed results with later mail present. The CLI recovered a new send
by passing its printed ID back as the operation. The
[transport checks](../../test/station-transport.test.ts) exercised both
revisions, refusal and cancellation while another caller needed the same
capacity.

These are private qualification paths. Installed client selection and real
native execution have their own checks.

## Moved into current docs

- [x] Inputs and retry behavior in [interfaces](../architecture/interfaces.md#private-station-reads) and the station tool descriptions.
- [x] Station responsibilities in [topology](../architecture/topology.md#inside-one-machine).
- [x] Ordinary participant guidance already uses these inputs.
- [x] No new platform assumption. The timing experiment above isolates the application deadline.
- [x] Disposable checks in [operate](../runbooks/operate.md#run-an-isolated-bus-for-checks).
