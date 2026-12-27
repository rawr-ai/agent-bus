# Domain Stewards

Use this procedure to invoke repository-local domain agents and maintain their definitions. General verification is in [contributor instructions](../../AGENTS.md#verification); native discovery and its limits are described in [Codex](../platforms/codex.md#repository-agents) and [Claude Code](../platforms/claude-code.md#repository-agents).

## Before you start

Work from the code-owning checkout, including its dedicated development worktree. The enduring roles live in this repository's `.codex/agents/`, with matching native `.claude/agents/` counterparts, not an external prompt store. A steward is a resident domain expert and partner to the owners who commission it: its purpose, protected outcome and relationships guide its judgment. The commission assigns action scope and authority.

The focused roles cover [testing design](../../.codex/agents/agent_bus_testing_design_steward.toml), [Effect](../../.codex/agents/agent_bus_effect_steward.toml), [oRPC](../../.codex/agents/agent_bus_orpc_steward.toml), [SPARQL](../../.codex/agents/agent_bus_sparql_steward.toml), [Fluree query](../../.codex/agents/agent_bus_fluree_query_steward.toml), [Fluree performance](../../.codex/agents/agent_bus_fluree_performance_steward.toml), [MCP](../../.codex/agents/agent_bus_mcp_steward.toml), [state machines](../../.codex/agents/agent_bus_state_machine_steward.toml), [release operations](../../.codex/agents/agent_bus_release_operations_steward.toml), [simplicity](../../.codex/agents/agent_bus_simplicity_steward.toml), and [steward design and maintenance](../../.codex/agents/agent_bus_steward_designer.toml). A definition's `name` is its native agent identity. Do not parse and transplant its instructions into a general-purpose agent as the ordinary invocation path. Fresh native CLI invocations of testing, Fluree query, MCP and the designer were *Rehearsed 2026-11-02* on bounded source commissions; release operations has its bounded qualification below. The remaining roles and refresh in an already-loaded session remain *Unverified*; file existence is not invocation.

## Choose a standing peer

Choose the peer who can resolve the decision that most affects the
participant. Use the shared `habitat:steward-design` skill for commissioning
and independent review where installed.

| Team | Give this peer the decision |
| --- | --- |
| [Coordination & Feed](../../.codex/agents/agent_bus_coordination_lead.toml) | Who should receive this message or verified event? What can the sender rely on after a retry? |
| [Sessions & Activation](../../.codex/agents/agent_bus_sessions_lead.toml) | Which native session can act? How can we reach, launch or resume it without creating a second owner? |
| [History & Search](../../.codex/agents/agent_bus_history_lead.toml) | What can this reader recover across conversations and execution records? What would prove the answer complete? |
| [Agent Experience](../../.codex/agents/agent_bus_experience_lead.toml) | Can a participant discover the right tools, use them here and tell what to do next? |
| [Reliability & Operations](../../.codex/agents/agent_bus_reliability_lead.toml) | Will the service keep working under load or during a change? What can we recover safely? |

**A review arrives twice.** Coordination & Feed checks the origin and retry
identity before changing routing. If one event led to two native openings,
Sessions & Activation follows the dispatches. History & Search establishes
what a reader can reconstruct without exposing a private session. If the
confusion comes from a status label, Agent Experience owns the correction.
If retries overwhelm unrelated readers, Reliability & Operations leads
containment with the authorized operator. Bring in the peers whose answers
could change the outcome.

These responsibilities guide future Agent Hub work. A proposal to connect
an external source, equip an agent or link session history still needs the
native system owner's contract. Test the journey with a team that has no
issue tracker. Keep the [current Bus contracts](../overview.md) distinct
from proposals.

### Working with standing stewards

At each handoff, name the participant outcome, the decision that unlocks it
and the peer who can carry it through. Check which work can proceed
independently and whether a missing tool or permission is shifting work
to the Director. Arrange bounded help and a handback when that makes the
owner effective again.

The Director sets product priorities, architecture and sequence, resolves
cross-domain tradeoffs and accepts the integrated result. Within the
authorized scope, the standing peer owns investigation, design, delivery,
verification, review and repairs. That peer can assign a bounded part to a
temporary implementer and work directly with the affected teams. A role
alone grants no permission to write, change an installation or release.

For example, give Sessions & Activation the following outcome.

> Prevent a stale listener from borrowing an original thread. Preserve
> pending input and manual reads. Work with Coordination & Feed to show
> that restoring the intended route delivers once without a second post.
> Return the verified change and its limits, or identify the native
> decision that prevents it. Use disposable threads and stop before rollout.

For an independent challenge, give a fresh instance of the same steward
the fixed candidate, evidence and question. Withhold the author's verdict.
Ask the receiving team what it observed. In the example, Sessions can show
which process ran the nudge. Coordination can show whether the owner read
the mail. Each answers a different question. Scale review to risk and
leave repairs with the delivery owner.

### Start or resume a standing peer

1. Find the current holder in the Agent Bus project and on `#bus-stewards`.
   Reuse a healthy session whose domain fits. For a new holder, use a
   standalone `Team: Agent Bus <domain>` thread in the permanent project.
   Keep the retained checkout untouched. Read the role and this guide from
   the accepted revision, for example with
   `git show main:.codex/agents/agent_bus_sessions_lead.toml` after verifying
   local `main`. Use a dedicated worktree for development.
2. Give the peer the full role before optional history. Set the requested
   model and effort in the client and check the resulting thread. Use the
   [Agent Bus skill](../../plugin/skills/agent-bus/SKILL.md) to join under
   its own address and subscribe to `#bus-stewards`. Send a real question,
   then change a consequential fact. Verify an answer from that address
   after the session goes idle. A standing appointment and a native named
   invocation are separate checks.
3. Name the outcome, decision owner and scope for each assignment. A lead
   can assemble a local team, including Opus or Neon where available, and
   call the specialists below. Use fresh context for independent review.
   Keep one owner for live operations. A standing peer stays reachable
   between assignments without polling or starting work on its own.
4. At succession, ask the outgoing peer what changed its judgment that a
   new reader would miss in Git or project memory. Keep the short answer
   private and useful across roles. Check open work, queued requests and
   custody separately. Confirm the receiving owner understands any remaining
   obligation before the old holder leaves its address and the thread is
   archived. An unanswered wake alone cannot transfer a role.

Expected result: the Director can reach each peer and distinguish their
decisions on the same case. *Unverified* for a new installation until
the actual holders answer there.

## Invoke a domain agent

1. **Prepare the task prompt.** Give the steward the desired outcome, relevant context and sources, its consumer and action scope. Identify the exact candidate for review and material risks or evidence gaps. For testing, include the observable claims and candidate independent oracles. Leave the steward room to choose an approach; the brief is direction and success criteria, not a reasoning script. Independent review has no source-write scope. Expected: a self-contained commission, without copying the enduring role prompt. *Rehearsed 2026-11-02* on query and viewer source-review commissions.

2. **Select the native named agent in the current provider.** Both providers use the same role names. For example:

   ```text
   Use agent-bus-testing-design-steward to independently review this lane's tests.
   Outcome: identify consequential failures the tests would miss.
   Candidate and sources: <exact revision and relevant files>.
   Consumer: <implementation owner>.
   Scope: read-only review; no live services or silent repairs.
   Evidence: <checks already run, plus known gaps>.
   Stop: return prioritized findings, independent oracles and the smallest useful corrections.
   ```

   Choose an appropriate model and effort explicitly through the runtime's supported per-commission settings; match them to the decision, not a fixed review model. [Starting options](#choose-model-and-effort) can help. State the actual permission context: a role definition does not override its parent's permissions. Start independent work with fresh context; where the spawn API exposes `fork_turns`, use `"none"`. Expected: the native agent receives its repository definition plus this task prompt. *Rehearsed 2026-11-02* through fresh Codex CLI delegates and a Claude native state-machine invocation. The latter was a no-tool hypothetical, not source verification or proof of role effectiveness; other Claude roles and existing-session hotload remain unverified.

3. **Use the domain judgment.** The implementation owner resolves material findings or explicitly declines them with a reason, owns production changes and integrated checks, and reports actual results and remaining uncertainty. Re-engage when material assumptions or implementation change. Expected: useful coverage or design changes, not a second approval chain. *Rehearsed 2026-11-02:* query and viewer owners accepted material findings; query repairs and test-only coverage changes followed. This does not establish deployment or real-team adoption.

### Choose model and effort

These local per-task starting heuristics are not fixed assignments, rankings, requirements or benchmark results. Adjust for the task, evidence, latency and cost. Equal effort names do not imply equal thinking or cost. See [Codex model facts](../platforms/codex.md#commission-models) and [Claude model facts](../platforms/claude-code.md#commission-models).

| Family | Starting effort | Typical fit |
| --- | --- | --- |
| Terra | `xhigh`; `max` for demanding input or device work | Known-rails implementation, visual input and device inspection. |
| Sol | `high` / `xhigh` | Coding reasoning, debugging and technical synthesis. |
| Astra | `high` / `xhigh` | Focused hard architecture and consequential independent review, with curated context. |
| Luna | `xhigh` / `max` | Bounded bulk classification, extraction and visual ingestion; the owner resolves substantive ambiguity. |
| Claude Opus | `high` | Significant design, reasoning and independent creative review. |
| Claude Sonnet | `medium` for specified execution; `high` for harder work | Defined implementation and bounded review. |
| Claude Fable | `high`; `xhigh` / `max` when useful | Difficult sustained reasoning and synthesis. |
| Claude Haiku | `medium` / `high` | High-volume, bounded helper tasks. |

Set model and effort using the current runtime's supported per-commission controls. Published capabilities do not establish host availability, authentication, effort, modalities or tools; check those for the task. Report an explicitly required provider or model review as incomplete if unavailable, rather than silently substituting. On capacity failure, the owner may reassign coherent remaining work with relevant receipts and bounded context; preserve completed work and its evidence.

Give each worker the outcome, relevant source, permitted actions, completion and scope, evidence and uncertainty handling. Supply actual candidate views for visual work; give helpers bounded criteria and a route for uncertainty. Make authorized follow-through and useful progress and final reporting clear. Consult the linked provider guidance for the selected model and evaluate it on the workload. Retain owner judgment, skill routing and resource discovery where the task needs them.

### Commission Fluree performance

Use `agent-bus-fluree-performance-steward` when a symptom could come from the caller, Fluree or the deployment. Name the operation, required outcome and deadline, available evidence and permitted trials. For example, ask whether a cheaper mailbox query still saves CPU when two stations sweep at their usual pace. Use the Fluree query steward for disputed answer semantics and the release operator for installation changes.

Expect the cost per completed operation, what happens under normal demand and what would change the recommendation. *Rehearsed 2026-12-21* for discovery in disposable projects with networking disabled. Codex's prompt preview and Claude Code's initialization response each listed the exact role and description once when its project file was present and omitted it when absent. A model commission and refresh in an existing session remain *Unverified*.

### Commission release operations

Use `agent-bus-release-operations-steward` for a release's operational outcome, from scoping and readiness through integration, distribution, activation, verification, recovery and retirement. Name one Codex operational owner and the authorized stages, exact candidate, intended installations and consumers, relevant source and private operational records, and completion criteria. A bounded readiness review is a valid commission; a full release can assign execution through cleanup. In an acting installation commission, the named Codex steward is the deployment owner in the [deploy runbook](deploy.md), which remains the command source for activation and rollback.

Invoke the same native role in Claude for independent release expertise or assigned client checks, naming the Codex operational owner as consumer, the permitted actions and the expected evidence. Expected: a useful operating decision or verified release outcome, with each surface's state and evidence limits clear. *Rehearsed 2026-11-11:* fresh named native Codex and Claude invocations of the pre-deployment candidate completed bounded read-only readiness commissions with source inspection and unchanged source hashes. The final definition clarifies direct acting-Codex ownership and the commissioning owner's escalation role; those clarifications do not establish a live release action or refresh in an existing session. Post-install discovery of the final definition is a separate check.

## Maintain the roles

The current director owns maintenance and explicitly hands the source and unresolved concerns to a successor. Commission the native `agent-bus-steward-designer` for bounded research, role authorship or revision. A role persists in Git; it does not depend on one chat staying alive.

Inspect established shared-domain agents before creating another role. Bring the selected, reviewed definition into this repository, removing private and unrelated project coupling while preserving its domain judgment and public-safe provenance. Do not make ordinary invocation depend on another repository. Add a permanent role only when its enduring decisions and boundaries justify it; omit unrelated technology roles. Lead with who the steward is, what outcome it protects and how it partners with neighboring owners; retain meaningful technical distinctions without prescribing every step.

Edit the canonical TOML definitions, then run `bun run sync:stewards`. This deterministically renders the full role bodies into checked-in Claude-native Markdown; it is a maintenance operation, not runtime prompt transplantation. The closing frontmatter delimiter and its newline are the only separator before the complete decoded TOML body; nothing in that body is trimmed or rewritten. `.claude/agents/` is reserved for these generated counterparts. Remove retired counterparts deliberately; the renderer refuses unexpected files rather than deleting them. Run `bun run check:stewards` to detect missing, stale or extra files without changing them; it also runs in `bun run check`. Expected: the two native formats carry identical identities, descriptions and complete role bodies, with Claude inheriting its commissioning model. *Rehearsed 2026-11-02:* literal-output, malformed-input, read-only reconciliation, unrelated-working-directory and repository parity tests passed; Claude's native directory validator also passed. Static validation does not establish invocation.

For new or materially changed steward prompts, commission focused reviews of prompt-design's five dimensions and domain, framing, objective, team and information design as appropriate. Apply relevant habitat guidance to authority, commission boundaries and handoffs, adapted to an acting domain role rather than a workstream auditor. The designer prepares review commissions and dispatches only when given staffing authority; otherwise the commissioning owner dispatches and consumes findings. The director resolves maintenance conflicts. Domain roles may act within assigned ownership; independent reviews alone are read-only and never silently repair. Avoid a sign-off committee or prompt-receipt registry. Evaluate effectiveness on a real commission when available. Expected: natively usable roles with clear authority and demonstrated usefulness. *Unverified* until the review and invocation have run.

Use the intended model's current primary guidance when shaping its prompt, not a stale profile for a different model. Start with [OpenAI's prompting guidance](https://developers.openai.com/api/docs/guides/latest-model#prompting-best-practices) or [Claude's prompting guidance](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices) and the selected model's own guide. Preserve clear outcomes and authority while leaving the model room for judgment. Core resources are entrypoints, not the end of discovery: follow their relevant references and extend the search when a task-specific gap warrants it.

## If it fails

| Symptom | Response |
| --- | --- |
| The named role is unavailable | Check the project checkout and native definition requirements in [Codex](../platforms/codex.md#repository-agents). Start a fresh project session if needed; do not restart another owner's session or copy prompts around the missing discovery. |
| An authored agent definition cannot be written under the session's permissions | Return the draft and refusal to the maintainer. Do not write elsewhere, change permissions or claim the file was created. The maintainer applies authorized source changes through normal review. |
| Scope or oracle is unclear | Have the lane owner clarify the commission; do not invent production policy or overstate what a check proves. |
| A check would touch live services or personal data | Resolve the authority boundary and prefer a disposable check. Operational recovery is in [recover](recover.md). |
