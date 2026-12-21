# Checking mailbox evidence across index publication

21 December 2026. This frame records the choice of history requests and the conditions under which a reader can use an earlier answer. [Delivery](../architecture/delivery.md#reusing-a-native-mailbox-scan) owns the current rules.

## Decision

Start at the stored mailbox position. For a short, unrestricted visit, ask for independent projections in one history range. Get typed messages and their routing, signed encoded entries and, when needed, subjects with changed routes. A missing type or encoding must still reach reconciliation. Collecting every routing value instead cost 869,456 history bytes on a generated interval with 768 unrelated routing values. Selecting only necessary rows took 856 bytes.

Keep one bounded proof per address under a shared byte budget. A complete, empty result is useful to reads as well as wakes. A nonempty routing proof cannot supply message contents, and suppressed mail stays unread. [The previous advancing scan](advancing-mailboxes.md) supplies the window boundaries and subject check. Restrict those boundaries to the published index observed at acquisition. Discard the proof when the index retreats or its root changes at equal coverage.

## Evidence and limits

On Fluree 4.2.9, a disposable writer repeated an existing recipient, message type or encoded entry. Six cases placed these facts in short and closed windows and then published or rebuilt the index. The earlier proof disagreed with fresh reconciliation eleven times. A prototype that required signed carrier evidence and index coverage agreed in all six cases. The fixture deliberately bypassed the Bus guard against writing an occupied message subject. It does not estimate production incidence.

On a generated long mailbox workload, combining the projections and requiring coverage changed 630 HTTP requests to 330 at full coverage and 396 with simulated lag. Under lag, four short readers took longer in both execution orders. Sampled peak memory changed little. Measure service time and resource use on advancing data separately before deciding whether a release improves delivery.

The default Fluree path makes a fresh mailbox scan. The extra work there is the cost of declining reuse without unrestricted history and adequate evidence. Reconstruct each receipt from the recorded cut regardless of the delivery proof. Never use a history query as a raw transaction audit.

## Moved into current docs

- [x] The [configuration contract](../architecture/interfaces.md#configuration-and-environment) still defaults to restricted history. Tool inputs and results are unchanged.
- [x] [Messaging](../architecture/messaging.md#reading-message-history) and [delivery](../architecture/delivery.md#reusing-a-native-mailbox-scan) describe the read and reuse rules.
- [x] [Agent instructions](../../plugin/skills/agent-bus/SKILL.md) still apply. The caller reads and acknowledges through the same tools.
- [x] [Fluree history visibility](../platforms/fluree.md#mailbox-history-visibility) describes the provider boundary.
- [x] [Deployment](../runbooks/deploy.md) still selects the release and restarts the application. This change requires no ledger conversion.
