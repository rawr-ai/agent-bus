# Mailbox history batching, 2026-12-14

This frame records the request batching decision and its evidence. The configuration and runtime rules live in [interfaces](../architecture/interfaces.md#configuration-and-environment) and [messaging](../architecture/messaging.md#reading-and-cursors).

## Decision

A mailbox catching up from an older position can dispatch many adjacent history requests at one pinned cut. An opt-in combines adjacent ranges for encoded entries, message types and routing without subject bindings. The reader partitions the complete response into its original windows and reconciles whole commits using those windows. It retains the batches for one scan.

The option depends on continuously unrestricted history. Fluree can evaluate policy against the request's upper endpoint, so a wider range can omit a fact the original endpoint would reveal. Authentication and a shared ledger cut alone leave that policy dependency unresolved. The default uses the original endpoints. [Fluree history visibility](../platforms/fluree.md#mailbox-history-visibility)

The wider response has the ordinary per-request cap. A byte overflow falls back to the original windows within the remaining scan deadline. This preserves each window's own allowance and access to the ordinary proofs for large presence carriers and subject-restricted routing. A failed or malformed wider response can still refuse a read whose original requests would have succeeded. [Mailbox scan bounds](../architecture/messaging.md#reading-and-cursors)

## Evidence

- Synthetic transport tests exercise the production Ledger against a default-path visibility control, dense and sparse routing, boundary commits, overflow, and a malformed response on a repeated scan. A cross-batch route edit tests that reconstruction refuses at the original damaged commit. [Transport controls](../../test/mailbox-history-batch.test.ts)
- The mailbox integration test exercises the original-window fallback with a large presence carrier and an exact read receipt and replay. [Receipt and replay](../../test/mailbox-runtime.test.ts)
- Fluree 4.2.9 release source explains endpoint-dependent policy evaluation. A disposable policy-tracking experiment distinguished an ordinary nonempty history response from a deny-all request with empty policy counters. That observation applies to the tested requests. Deployment-wide policy and completeness depend on the effective provider configuration and authority. [Versioned Fluree findings](../platforms/fluree.md#mailbox-history-visibility)

## Moved into current docs

- [x] Contract. [Configuration](../architecture/interfaces.md#configuration-and-environment) owns the startup option and its prerequisite. [The read interface](../architecture/interfaces.md#bus_read) owns the mailbox API.
- [x] Rule. [Messaging](../architecture/messaging.md#reading-and-cursors) owns the relation between request batches, mailbox windows and fallback.
- [x] Agent guidance. [The skill](../../plugin/skills/agent-bus/SKILL.md) describes reading and acknowledging mail. Operators select the provider setting at startup.
- [x] Platform claim. [Fluree](../platforms/fluree.md#mailbox-history-visibility) and the [findings register](../platforms/README.md#version-sensitive-findings) record the versioned policy and response evidence.
- [x] Procedure. [Deployment](../runbooks/deploy.md) owns the serving binding and rollback. [Configuration](../architecture/interfaces.md#configuration-and-environment) states the condition for enabling batching.
