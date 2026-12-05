# Agent Bus documentation rewrite

Branch: `codex/agent-bus-docs-rewrite`. Baseline: `8b02987` on `main`. Owner: the Codex coordinator at `codex/agent-bus-docs-rewrite`. Opened 2026-12-05. Git records the delivered tree and merge.

## Objective

Someone evaluating Agent Bus can tell what it connects, when mail can wake a conversation, and whether they can install it. An operator can choose the applicable setup or recovery path and verify the result. A contributor can trace a message and find the page that owns each guarantee, limit, and interface.

Use the reader's decision and its consequence as the unit of review. A page-by-page polish would retain conflicting accounts of the same path. A manual grouped by runtime would duplicate shared address, cursor, and trust rules. The existing concern-based reference can support a task-based route from the README and overview.

### Scope and evidence

- Audit the README and all current pages in the overview, architecture, platforms, and runbooks. Rewrite where an identified reader decision, technical explanation, or lookup improves. Check the bundled skill as a consumer of these paths and edit its wording or links only where the audit finds a specific need.
- Record the census by page as rewritten, checked for a specific route, or checked with no change. Follow findings across owner pages when the reader needs that handoff for the same task.
- Protect commands, flags, paths, branch prerequisites, guards, step order, expected results, exit statuses, and failure and recovery routes. Preserve protocol fields, limits, glossary terms, cited numbered rules and known links. Keep each verification mark with the procedure and qualifiers it covers, including inherited section marks. A changed procedure has the original mark only where its evidence still applies. Preserve the historical record and the platform observations' versions and evidence basis.
- Use repository instructions for placement and Git workflow. Use current source, tests, schemas, and platform evidence for behavior. Treat live observations and published artifacts as evidence of their stated scope. Record a conflict between sources and its disposition. Changes to behavior, installation state, and release activation require their own authorization.
- Route people without the approved archive to evaluation, eligible fresh installers to the guarded source bootstrap, and existing installation owners to deployment. Distinguish the archive needed for source dependencies from the optional private hosted service. Keep executable installation steps in the install runbook, and keep the comparison rows for other products bounded to the original dated survey and announcement.
- Reconsider the frame if two journeys need competing owners for the same guarantee, or if install evidence changes the eligibility path. Check the ownership map before extending scope beyond a related handoff.

### Team and ownership

| Lane | Accountable for | Receives and hands off |
| --- | --- | --- |
| Gemini 4 Neon, Extra High | README draft and newcomer walkthrough | Takes the locked audience and evidence limits, returns README copy and links. Reviews the integrated handoff to install and capability reference. |
| GPT-6.2 Sol, Medium | Wake/reference accuracy and assigned architecture edits | Takes the locked ownership map and contract evidence, returns reference changes and a maintainer walkthrough. Checks the README's public claims against their owners. |
| Claude Sonnet 5.5, High | Operator journey and runbook semantic review | Takes the locked operator paths and baseline, returns procedure findings, copy where assigned, and a guard/evidence review of the integrated operator path. |
| Codex coordinator | Overview, cross-entry navigation, scope, integration, evidence, and delivery | Sets file ownership for each wave, adjudicates findings, runs checks, owns the PR, and coordinates merge with release operations. |

The agents work independently during discovery and opening review. After the plan is reviewed, each lane receives a baseline, a bounded file or reader task, and a return contract. Drafts converge for cross-review. The coordinator resolves disagreements from the owning evidence and records the result. The Agent Bus directors can bring in another team for a concrete ownership or domain question. A failed model run is retried on the requested route, and independent work continues while it recovers. Any remaining coverage gap is recorded with its effect on closure.

## Development loop

| Phase | Input and work | Exit evidence |
| --- | --- | --- |
| 1. Discovery | Census the current corpus on pinned trunk. Walk newcomer, contributor and operator paths. Identify contradictions, duplicated claims and navigation gaps. Inventory protected items for each changed procedure, and check known links including compatibility headings and references from scripts. | Ranked findings, proposed owner for each affected claim, and baseline inventory. |
| 2. Editorial design and opening review | Use those findings to choose audience order, page coverage, lane ownership, scope fences and verification. All three requested models independently review this plan. Invite the directors to flag overlap or enlist expertise. | The coordinator records dispositions, scope and acceptance criteria before any product documentation edits. |
| 3. Rewrite and integrate | Give each changed behavior claim an owner, evidence, qualifiers to preserve, and affected links. Edit in disjoint slices and connect reader-facing wording to those owners. Preserve delivery eligibility and ownership, acknowledgement and capture boundaries. Fix stale citations while preserving rule numbering. | One coherent diff checked against the baseline inventory of commands, warnings, and incoming links. |
| 4. Independent review and repair | Walk the integrated reader paths below against their sources. Trace each README capability, prerequisite and limit to its owner, and check its handoff to the overview and install pages. Repair accepted material findings and recheck the affected paths. | Every material finding has evidence and disposition. All four paths reach their expected outcomes. |
| 5. Verify | Resolve the pinned private archive and Bun during preflight. Compare the baseline inventory and walk each changed operator branch through its result or stop condition. Run `bun run check:fast` on coherent edits, `bun run check:docs` on repaired Markdown, and `bun run check` before committing. Runbook walkthroughs are by reading. Any distinct rehearsal uses a disposable target isolated from real threads, services and ledgers. | Recorded commands, results, tested tree, and evidence limits for procedures checked by reading. |
| 6. Submit, merge and close | Verify the tracked stack, the primary's retained commit and detached state, and that this workstream has changed no primary files. Preserve the pre-existing memory edit. Stage only intended files. Use `gt modify --commit`, `gt submit --stack --ai` and `gt merge`. Bind review and required checks to the submitted head. Repeat affected review and checks after changes. | Merged PR, verified merge commit, clean development worktree and recorded residuals. Release activation has separate ownership and scope. |

### Reader exercises

1. An evaluator reaches the applicable install path or the explicit prerequisites that stop them.
2. An owner starts a first session. The agent joins with its own identity, reads its assigned address and picks the audience for its reply.
3. A contributor traces a message from a committed send through wake eligibility to a read or acknowledgement, and can explain what a missed wake or uncertain response establishes.
4. An operator reaches the correct runtime's safe diagnostic, then the appropriate recovery action or stop condition.

## Opening review and decisions

Opening notification went to both Agent Bus directors and release operations. All three commissioned models reviewed the plan before product documentation edits:

- **Sol** asked for explicit behavior ownership, observable reader outcomes, verification prerequisites and exact-head merge evidence. The workflow now carries each into the next phase.
- **Sonnet** asked for a procedure baseline, a fence around what dated checks prove, an explicit installation boundary, and exact Graphite closure. The workflow preserves the existing primary checkout edit and treats procedure walkthroughs as reading exercises.
- **Gemini** asked for separate eligibility paths for evaluation, source bootstrap and existing installations, ownership for the overview, a cold-reader check and a concrete file scope. The README defers executable setup to the install runbook. The comparison retains its dated evidence. The verification pass checks routing and claims together.

The editorial design is to rewrite the README, overview and install entry around reader decisions. Edit the architecture and operator targets where discovery found a contradiction, guard placement problem, or missing handoff. The assigned surfaces are delivery and interfaces (Sol); the install, launch, recover, operate and activation runbooks (Sonnet); and the remaining architecture owner pages, overview, and cross-entry links (coordinator). Other operator and platform pages receive a targeted evidence or link repair only when the walk identifies one. Existing frames, surveys and skill behavior stay outside the edit scope. A README example must use a real supported read and wake route.

Preflight used pinned Bun and frozen dependencies. The source baseline passed `bun run check` with 1,520 tests passed, one skipped and zero failed.

## Integrated review and repairs

The Codex director confirmed that the rewrite had no collision with Marketplace or provider work. Current source, platform observations and deployed selection remained distinct throughout the edit.

- **Newcomer path.** Gemini completed the eligible and ineligible install walks, compared all four client routes and found the recovery handoff. Its fixes clarify that only desktop threads use the ChatGPT desktop app, name both source Bun pins required by the installer, and match the documented feature limits of daemon-borrowed threads.
- **Contributor path.** Sol traced the paths from the overview to the owning rules. It found that history was presented as stronger evidence after a lost response than it can provide, the connection rationale still described an old raw-query refusal, and topology overpromised message residency and restart behavior. The repair distinguishes history from acknowledged batches, describes the current pinned query path, and scopes store and restart claims. The `bus_attention` lookup now describes matching direct or pierced mail independently of wake filtering.
- **Operator path.** Sonnet walked source install and first-agent delivery, missed-wake recovery, and both hosted activation paths. It passed those walkthroughs after integration removed the suggested diagnostic rejoin and tied the hosted baseline to changes affecting the installed connection. It flagged stale workstream state and missing coverage evidence. This record now includes both. Existing use of `codex exec resume` as platform evidence remains version-scoped.

### Page census

| Pages | Disposition |
| --- | --- |
| README and overview | Rewritten for evaluation, first setup, technical lookup and failed-wake routing. |
| Architecture: delivery, interfaces, messaging, connections, topology, orientation and viewer | Revised checked passages for the message trace, lookup, process boundaries and exact rule citations. All seven pages retain their owner sections. |
| Runbooks: install, launch-agents, recover, operate, deploy and deploy-activate | Reworked entry points, changed troubleshoot prose and updated stale output descriptions. Checked guards, handoffs, failure actions and their evidence. |
| Runbooks: deploy-checks, deploy-hosted-guidance, deploy-hosted-peer, deploy-transitions, qualify-private-evidence, qualify-private-peer, recover-provider-copy, orientation, stewards, upgrade and viewer | Checked as neighboring routes or inventory entries. The hosted peer maintains the governing Work checks, and the private peer qualifier maintains archive evidence. |
| Platforms: index, Antigravity, Bun, Claude Code, Codex, Fluree and direct MCP host | Checked inventory and linked evidence. Platform claims retain their original scope. |
| Bundled skill: entry point and activity, addressing, orientation, queries, refusals and runtimes references | Checked inventory, links and implicated use paths. The diagnostic walk follows the existing skill's recovery contract. |

## Verification and handoff

- Compared every one of the 177 runbook code blocks against the baseline. The two read-only first-install checks traded places. The existing-job check still guards installation and the other blocks remain in order.
- Compared runbook headings and dated verification marks, plus architecture headings and rule numbering. `check:docs` and the 50 documentation coverage tests passed. Procedure walkthroughs were by reading. New composed checks in the runbooks are labelled unverified.
- `bun run check:fast` passed the early type, lint and focused unit-test loop with the pinned Bun. The first full check on the rewrite also passed with 1,520 passed and one skipped because the private provenance qualifier needs its explicit inputs. The final pre-commit gate verifies the staged tree following the cold-read repairs.

For a later doc change, begin with the [overview](../overview.md#which-page-owns-each-topic), find the owner for the changed claim and check every relevant entry link. For any live procedure check, use the scope and authorization of the owning runbook.

## Moved into current docs

- [x] Contract wording and catalogue lookup in [interfaces](../architecture/interfaces.md).
- [x] Current mechanism and ownership in [messaging](../architecture/messaging.md), [delivery](../architecture/delivery.md) and their neighboring owner pages.
- [x] Agent workflow reached through existing [skill guidance](../../plugin/skills/agent-bus/SKILL.md).
- [x] Client and toolchain evidence cited at the relevant [platform references](../platforms/README.md).
- [x] Guarded setup, recovery and rollout routes in the [runbooks](../overview.md#which-page-owns-each-topic).
