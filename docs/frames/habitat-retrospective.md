# Agent Bus on Habitat, a migration retrospective

This is a review of the migration through [#297](https://github.com/rawr-ai/agent-bus/pull/297) on 27 December 2026. [Topology](../architecture/topology.md) describes the running system and [deploy](../runbooks/deploy.md) covers future releases.

**We moved the existing application into Habitat in two passes.** First we made Habitat run the Bus while keeping the old engine intact. That let us test the riskiest decision early. Could two callers share a writer without competing for mail? Then we moved the decisions inside the engine to the Habitat owners responsible for them. The first pass made the second safer, but it also made the unfinished work easy to miss.

## The moment that changed the plan

At [#238](https://github.com/rawr-ai/agent-bus/pull/238), a mailbox change still reached into root source. The [coordination provider at that revision](https://github.com/rawr-ai/agent-bus/blob/57da004/resources/coordination/providers/memory/index.ts) constructed `makeBus()`. Its contract exposed the Bus service. Following a read from the service back to the code that decided ownership and acknowledgment led to the old engine. Habitat could start and stop the application, yet a developer still had to change that engine to change a mailbox rule.

The useful review question was **where would the next change to this decision land?** We followed a read through ownership, selection, persistence, replay and public projection. We moved those responsibilities in working increments, then removed each old entry point. A file count helped track what remained. It could never answer the review question.

| Checkpoint | What changed | What the checkpoint established |
| --- | --- | --- |
| [#218](https://github.com/rawr-ai/agent-bus/pull/218) through [#223](https://github.com/rawr-ai/agent-bus/pull/223) | Connected the mailbox fixture, reconciliation, queries, MCP and CLI to one writer per installation. | Local delivery and HTTP callers could coordinate on the same in-memory state. |
| [#242](https://github.com/rawr-ai/agent-bus/pull/242) through [#249](https://github.com/rawr-ai/agent-bus/pull/249) | Split shared permits from policy. Moved reads, membership, publication, wake and orientation decisions into the service. | The old engine could be deleted. Domain-specific persistence and adapters still needed owners. |
| [#250](https://github.com/rawr-ai/agent-bus/pull/250) through [#279](https://github.com/rawr-ai/agent-bus/pull/279) | Separated ledger operations from Bus records and moved native, CLI and hosted responsibilities to their owners. | The repository could forbid root `src/`. |
| [#280](https://github.com/rawr-ai/agent-bus/pull/280) and [#281](https://github.com/rawr-ai/agent-bus/pull/281) | Completed viewer ownership and retired the completed recovery handoff tooling. | The last legacy viewer tree was gone. The current recovery procedure remained available. |

At #238 the two old roots contained 66 and 39 tracked files respectively. At #297 both contained zero. Reproduce that comparison with `git ls-tree -r --name-only 57da004 -- src viewer` and the same command at `ffaeb38`. Some behavior moved, some was rewritten and some retired. Those 105 paths do not measure code saved.

## Follow a read through the finished system

1. A [native MCP call](../../plugins/server/mcp/bus/src/index.ts) enters the resident writer. A [local reconciliation pass](../../plugins/server/local/reconcile/) reaches the same service. Separate service clients can share a resource lifetime. Starting a second writer against the same ledger would give it a separate set of locks.
2. The [coordination contract](../../resources/coordination/contract.ts) supplies address permits, a query pool and a drain signal. The [mailbox reader](../../services/bus/src/service/modules/mailbox/model/policy/reader.ts) decides which holding can read and when a retry replays its original answer. Delivery for the same address waits while a different address can proceed.
3. [Bus stores](../../services/bus/src/service/db/stores/) interpret mailbox records and prepare guarded writes. The [Fluree provider](../../resources/store/providers/fluree/) owns access to the physical store. A wake signals that a read may be useful. Only a completed, acknowledged read advances the position.
4. Each surface projects its own answer. The [hosted service](../../services/hosted/) limits what a verified caller can request. The [viewer](../architecture/viewer.md) exposes four read-only procedures. Neither needs another implementation of mailbox ownership.

We used a second consumer as the test for extracting a package. The Bus catalogue and viewer contract both use [history criteria](../../packages/history-contract/). The viewer host and browser need the same [public request limits](../../packages/viewer-contract/). The browser's interaction state stays in the [web plugin](../../plugins/web/app/viewer/src/browser/). Shared policy within the Bus stays inside the service.

## Checks that changed the implementation

| Experiment | Finding | What to repeat elsewhere |
| --- | --- | --- |
| Hold a read open, attempt delivery to its address and make progress at another address. Retry the completed read. | The [mailbox fixture](habitat-migration.md) demonstrated both exclusion and useful concurrency. A wrong binding prevented admission. | Exercise two real entry paths and verify a durable result after a retry. |
| Fail provider cleanup deliberately after stopping the writer. | The first [shutdown test](habitat-launch.md) saw the same interruption as a successful stop. Inspecting the release result made the defect observable. | Wait for cleanup, count releases and check that the failure survives the host boundary without disclosing private details. |
| Place an executable source file beside a known root. | The early inventory caught additions under the known path but missed a sibling in the same Nx project. Habitat later rejected an undeclared sibling and an undeclared tool in the Bus controls. | Compare repository discovery with the reviewed owners. Keep an ordinary permitted tool as a positive control. |
| Delete the root typecheck itself, replace it with a no-op, then separately remove the boundary task. | A verifier that inspects only existing targets can lose a required task. [#283](https://github.com/rawr-ai/agent-bus/pull/283) made the requirement independent. Both the workspace and pre-push checks rejected each case and passed after restoration. | Test disappearance as well as failure. Inspect what the surviving command runs. |

At #297 the [reviewed selection](../../scripts/habitat/required-policy.json) covered 35 blueprint owners and a repository overlay. The [source rule](../../.habitat/overlays/repository/rules/require_agent_bus_source_placement/structure.toml) forbids the retired trees. The [tooling inventory](../../.habitat/overlays/repository/rules/agent_bus_repository_sources/structure.toml) declares shared development and test files. Two limits matter when reusing this approach.

- A separate Habitat consumer showed that a root package could publicly export an excluded vendor file even when the placement check passed. Inspect exported entry points as well as imports. The platform investigation was open at this review. We found no such export in the Bus root manifest.
- A resource with a valid path can still own the wrong business decision. Follow one real change across the boundary and identify the code that makes the decision.

## What running the release established

We compared the package with the installed application, exercised the retained hosted peer against the candidate in isolation, then changed one writer at a time. The #297 return verified both writers, their 21-tool catalogues, binding and refusal checks, native pairing, viewer parity and the private origin challenge. The same ledger stayed in service. A source merge, an installed package and a client using that package are three separate observations.

Earlier authenticated calls through both original hosted connections qualified the Habitat peer. At #297 the retained peer passed the origin and expected writer version checks. Signed-in client calls were last verified during the earlier hosted activation. A direct tunnel check can isolate a transport failure. Only an authenticated client call exercises the saved connection.

The [delivery evidence](../architecture/delivery.md) also has a boundary. A published notice, a queued nudge, a native turn and a mailbox acknowledgment answer different questions. Unattended wake attribution and routing among multiple Desktop instances still need their own evidence. Neither was a condition for moving the existing single-home writer into Habitat. A future reusable static-site plugin can replace viewer-specific tooling without reopening the completed transfer of viewer ownership.

## Moved into current docs

- [x] Unchanged contract and tool descriptions remain with [interfaces](../architecture/interfaces.md) and the tool owners.
- [x] [Topology](../architecture/topology.md), [delivery](../architecture/delivery.md) and [viewer](../architecture/viewer.md) own the operating rules.
- [x] The existing [participant skill](../../plugin/skills/agent-bus/SKILL.md) requires no new procedure.
- [x] No new native platform guarantee follows from this retrospective.
- [x] Added [merge cleanup](../../AGENTS.md#finish-each-merge) for branch owners and [retained checkout refresh](../runbooks/deploy.md#refresh-the-retained-primary) for release owners. [Recovery](../runbooks/recover.md) is unchanged.
