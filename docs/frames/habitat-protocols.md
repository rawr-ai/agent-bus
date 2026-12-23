# Local MCP revisions

This frame records the choice of local MCP protocols on 2026-12-23. See
[connections](../architecture/connections.md) for the current boundary.

## Decision

Keep stateless 2026-07-28 and session-based 2025-11-25. Remove the June and
March revisions from the listener. The participant CLI, viewer and private
peer upstream use July. Codex and the official TypeScript SDK need a session
protocol. The hosted endpoint already uses July alone.

## Evidence

Disposable writers differed only in the advertised protocol list. A loopback
relay counted methods, protocol headers and statuses. Clients ran in temporary
homes. No user session or native delivery queue participated.

- [Codex](../platforms/codex.md#local-mcp-negotiation) failed discovery
  with July alone. Keeping November let both tested builds complete the
  synthetic lifecycle even though their initial offer named June.
- [Claude Code](../platforms/claude-code.md#local-mcp-negotiation) and
  [Antigravity](../platforms/antigravity.md#mcp-client-and-transport)
  discovered tools over July. Antigravity's subsequent notification failed
  on the original and reduced offers. Verify interactive use separately.
- SDK 1.32.2 is also used in the restart and release checks. Its ordinary
  [suite](../../test/mcp-official.test.ts) now exercises one negotiated
  session revision. Every successful result must match its text and
  structured forms. A [June offer](../../test/mcp-upgrade.test.ts) must
  negotiate November and support actual calls. Invalid tool arguments
  produce a tool error. Malformed method parameters retain a JSON-RPC
  refusal without an internal cause.
- The [runbook](../runbooks/deploy-checks.md#check-the-bus-end-to-end)
  completed against the candidate using a stand-in hook. Existing clients
  that cannot accept November or July need separate evaluation before activation.

## Moved into current docs

- [x] [Connections](../architecture/connections.md) records the negotiated boundary.
- [x] Public tools and arguments are unchanged.
- [x] Deployment and upgrade probes request the session revision.
- [x] The agent skill needs no new invocation instructions.
- [x] The [findings register](../platforms/README.md#version-sensitive-findings) links the client observations.
