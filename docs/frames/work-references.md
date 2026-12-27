# Linking a message to an issue or pull request

This frame records the design and isolated qualification of explicit work references on 2026-12-27. See [messaging](../architecture/messaging.md#links-to-external-work) for current behavior.

## Decision

The earlier [publication draft](https://github.com/rawr-ai/agent-bus/pull/183) preserved links on rows. A reader still had to inspect every page to find a link. The Habitat implementation keeps the sender's optional fields, selects them in saved history and keeps tracker access outside the Bus.

1. Carry one issue and one pull request independently. Kind, namespace and ID identify the work. An optional URL is part of the original send and confirmation. It cannot change a lookup, a reply tree or eligibility for delivery.
2. Write a literal key for each reference on the message node in the same transaction as its encoding. Match keys before the page limit. Check results against the encoding. A hidden match with a missing key is indistinguishable from an absent match, so even an exhausted index has limited coverage.
3. Freeze the original receipt calculation. Count all fields for result admission. A replay with less room must identify the required budget without acknowledging new mail.
4. Preserve compact hosted results by default. A cached closed schema can reject a new field after the writer acknowledges a batch. An explicit request for references requires a compatible writer before dispatch.

## Qualification

| Question | Evidence |
| --- | --- |
| Can a changed link settle the same operation? | [Publication tests](../../test/publish-operation.test.ts) exercised changed and omitted fields, confirmation and retry. [Reader tests](../../test/read-contract-fluree.test.ts) compared old acknowledgement bytes and current result budgets. |
| Does selection happen before paging? | [Saved history tests](../../test/query.test.ts) compared both directions with complete decoded history at one indexed commit, across a later write and reopen. They used one-row pages, both selectors, a missing projection, a conflicting key and unrelated namespaces. |
| Can an existing client recover a batch? | The [private host fixture](../../scripts/qualify-private-peer.ts) consumed the old shape and replayed the same read with links. The [forwarding test](../../test/hosted-peer-compatibility.test.ts) refused incompatible results before a consuming call. |
| Does an investigation overstate coverage? | The [SDK and viewer test](../../test/viewer-investigation-bus.test.ts) passed the echoed criteria through the actual viewer RPC. The [component play](../../stories/PinnedInvestigation.stories.tsx) showed the selected identities, inert URL and partial result. |

An authorized caller also exercised one existing Linear issue and three GitHub pull requests against six synthetic messages on a disposable ledger. Two PRs had typed links in both directions. A third mentioned the issue but linked elsewhere. The issue query found two directly marked messages. The two PR queries added one PR-only message after deduplication. The message bearing both links counted once. The mention, a different repository with the same number and unstructured prose added nothing. The sender's stored fields stayed unchanged. No tracker access or automatic association was added to the service.

## Release boundary

An older writer can discard a reference while settling a retry. Replace all incompatible bindings with writers stopped. Once a compatible writer can accept a send, preserve that capability on recovery. Check installed versions and original clients separately from these fixture results.

## Moved into current docs

- [x] Contract in [interfaces](../architecture/interfaces.md#bus_publish) and [tool descriptions](../../packages/protocol/src/mcp.ts).
- [x] Rules in [messaging](../architecture/messaging.md#links-to-external-work) and [viewer](../architecture/viewer.md).
- [x] Agent guidance in [finding linked work](../../plugin/skills/agent-bus/references/queries.md#finding-linked-work).
- [x] Platform review found no new platform guarantee. The [hosted fixture](../runbooks/qualify-private-peer.md) verifies this application's compatibility behavior.
- [x] Procedures in [deploy](../runbooks/deploy.md#when-versions-cannot-overlap) and [viewer](../runbooks/viewer.md#open-a-pinned-investigation).
