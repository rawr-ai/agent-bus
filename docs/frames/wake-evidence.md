# Provider-side wake scans

On 2026-12-23 we investigated repeated ten-second wake deadlines on a remote installation. The question was whether a complete answer could fit the existing deadline without weakening what the local writer checks.

## Evidence and decision

Five inboxes repeatedly timed out. In one sweep, deadlines accounted for about 50 of 58 seconds. Interrupted body transfers made transfer volume a plausible cause. Those observations alone could not separate network cost from provider latency.

We replayed a synthetic 72,000-commit history with 36,000 messages. Moving about 79 MB of source responses per cold scan over a paced 6 MB/s link exhausted the budget twice. A short unrelated read still completed. Compression depended on content. Extending an incomplete prefix could miss edits to an earlier sibling and would weaken the completeness check.

We moved the existing reconciliation into the writer beside the provider for long reads. The requester still owns every delivery decision. This leaves the amount of source history examined largely unchanged while removing its transfer across the slow link.

## Qualification and limits

The paired implementation completed two runs of five cold scans over local authenticated Unix sockets against the synthetic source. Each run took less than two seconds for the five scans combined. Repeat and one-commit advance controls required no further remote scan. A supervised writer on disposable Fluree returned the same evidence as a direct read. Refused, replayed, interrupted and damaged responses do not establish an empty inbox.

These results isolate placement. They do not predict production Fluree latency. A disposable SSH socket forward between the machines passed a round trip. The paired release must still verify authenticated traffic across that forward, cancellation, progress on the affected installation and continued unrelated delivery. Attention acceptance is separate.

## Moved into current docs

- [x] Contract in [interfaces](../architecture/interfaces.md). No public tool change.
- [x] Rules in [delivery](../architecture/delivery.md) and [topology](../architecture/topology.md).
- [x] Agent guidance unchanged. The way agents read and acknowledge mail is unchanged.
- [x] No new platform guarantee. The measurements apply to the fixtures above.
- [x] Pairing and recovery in [operate](../runbooks/operate.md).
