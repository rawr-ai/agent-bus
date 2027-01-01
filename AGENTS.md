# agent-bus

Contributor rules for agent-bus: where documentation goes, investigation judgment, the toolkit, Git and Graphite, the invariants, project memory and verification. Users of the bus start at the [README](README.md); agents using it load the `agent-bus` skill.

On resumption, at handoff and before setting the next goal, read “Work with standing stewards” in `habitat:steward-design` where installed. Use the [Bus handoff guide](docs/runbooks/stewards.md#working-with-standing-stewards) to choose the owner and the evidence you need.

## Documentation

The docs have three layers, each with fixed homes:
- **Reference:** [`docs/architecture/`](docs/architecture/) says what agent-bus does, one concern per page; [`docs/platforms/`](docs/platforms/README.md) holds the Codex, Claude Code and Fluree behaviour it rests on. The [overview](docs/overview.md) shows how the parts fit and names the page that owns each topic.
- **Entry points:** the [README](README.md) says what agent-bus is, why, and how to install it; [`docs/runbooks/`](docs/runbooks/) holds the procedures.
- **The skill:** `plugin/skills/agent-bus/` teaches agents to use the bus.

[Frames](docs/frames/README.md) and research are history, frozen at their paths: fix their links, never their decisions.

### Where a new fact goes

Place content by its kind first, then by the concern or task it serves; never by release or by runtime.

| A new… | goes to | never |
| --- | --- | --- |
| fact about how Codex, Claude Code or Fluree behaves | `docs/platforms/<platform>.md`, marked verified live, read in code or inferred, with the version it was observed on; plus a row in the findings register when an upgrade could change it | restated elsewhere; other pages link to it |
| rule, behaviour, reason or limit of agent-bus | the `docs/architecture/` page that owns the concern, in that page's fixed section | a second architecture page, the README or the overview, beyond the README's short support summary that links to its owner |
| procedure an operator follows | `docs/runbooks/<task>.md` | inside reference pages, beyond a link |
| guidance for agents using the bus | the skill; a single call's contract goes in that tool's description | the MCP instructions, beyond their minimum protocol |
| plan, measurement, qualification or review of a release | that release's frame | current pages, except a verified fact or limit promoted to its owner |
| limit of a script, flag or procedure | that runbook's `If it fails`, and `interfaces.md` when it is a flag or setting | an architecture page's Rules |
| fact about another tool or the field | the README's dated comparison table | the research note, which stays frozen |

- **A change usually has several facets:** the contract (`interfaces.md` and the tool description), the rule (its architecture page), agent guidance (the skill), the platform claim (platforms) and the procedure (a runbook). Update each home, not just the first.
- **Versions appear only in `docs/platforms/`,** except a binding requirement where it binds, and a frame's record of what its experiments ran on. A current page states constants from code and links to the platform page for anything measured.
- **A new page is for a new concern, task or platform** that no page covers. When a page grows, improve its internal structure first. A fourth runtime, for example, gets a platform page, a section in delivery, one in the skill's runtimes reference, and a task in launch-agents.
- **Use the existing vocabulary:** address, session, join, run of joins, nudge, borrow, reconcile each keep one name.

### Page shapes

Every current page opens with a scope line: what it covers and where its neighbours are.
- **Architecture page:** `What it does` (the mechanism, with its diagram), `Rules` (numbered, so other pages can cite them), `Why` (the choice and the alternatives rejected), `Limits`, `Rests on` (linked platform claims), `History` (links to the frames that made it; never needed for current truth). A catalogue page, such as `interfaces.md`, keeps these headings: its catalogue goes under `What it does`, and its `Rules` are the surface's invariants.
- **Platform page:** claims marked with basis and version, listed in the findings register when version-sensitive. After upgrading a platform, recheck the installed-version table and the findings it lists ([upgrade](docs/runbooks/upgrade.md)).
- **Runbook:** `Before you start`, then the steps with literal commands and how to check each, then `If it fails` (linking [recover](docs/runbooks/recover.md)). Each step's expected result ends with how it was verified: *Rehearsed YYYY-MM-DD* (on a disposable instance), *Checked read-only YYYY-MM-DD* (on the running bus) or *Unverified* (with the reason, if it isn't obvious). A mark shared by every step of a section is stated once at its head. Observed detail is kept only when it differs from the expected result or adds a number worth knowing.

A release that designs and qualifies something writes a frame, which ends with a "Moved into current docs" checklist of the five facets above. Routine changes update the owner pages in their own PR. `bun run check` runs `scripts/check-docs.ts`, which checks links and anchors, scope lines, page shapes, the overview's topic table, and that current pages link frames only from their History footer (platform pages may cite a frame inline as a claim's evidence).

## Investigation judgment

Shape the investigation around the decision it must support and the cost of being wrong. A bounded API question needs an exact source check; a claim that a technology cannot support an architecture calls for a wider view of its relevant capabilities, composition and public extension points. Stop when the decision is defensible; routine questions do not need an exhaustive survey, a new artifact or extra reviewers. Use `cognition:investigation-design` for a substantial study, following its applicable references.

Before a missing capability drives a patch, replacement or impossibility conclusion, challenge the claim against official guidance and source for the target version. Look beyond the obvious convenience API to a structurally different public path, including unstable APIs where relevant, and state its stability and source coupling. Distinguish "not found in the checked surface" from "unsupported" or "impossible". When further checks would not change the decision, report the bounded finding and material coverage gaps rather than search indefinitely. An expectation that advanced technology should help is a lead, not evidence; a successful narrow example does not establish the whole architecture.

## Toolkit

- Effect work follows the `effect-ts` entrypoint where installed, then the target workspace's `node_modules/effect/AGENTS.md` and applicable linked guides. Its setup/install steps do not authorize changing this established repository's pinned packages; dependency upgrades and skill refreshes need their own commission. Resolve the exact installed packages before using API examples; their exports, declarations and `src/` outrank stale skill guidance. Beta advice to install `effect@beta` or clone `effect-smol` is historical here, as are old names such as `effect/unstable/ai` and `Schema.TaggedErrorClass` (now `effect/ai` and `Schema.TaggedError`). The optional `.repos/effect` checkout is prepared by `scripts/prepare-effect.sh`; verify its remote and `effect@<installed-version>` commit before relying on it. Deployment may skip this development-only preparation.
- Runtime, tests and packaging follow the `bun` skill where installed. Prefer Bun-native APIs (`Bun.file`, `Bun.spawn`, `WebSocket` over `ws+unix://`) at the edges and Effect services everywhere else.
- The core HTTP API is the MCP endpoint, served by `effect/ai`'s `McpServer.layerHttp`; the CLI reaches it with `McpClient`. The optional `apps/viewer/` mounts web assets and four fixed oRPC procedures on one listener. Its Habitat server plugin calls the Effect observation service through the invocation-bound client. The pages provider uses only `bus_run_query` for business calls. Its trust and observation rules are in [viewer](docs/architecture/viewer.md). For HTTP API work, follow the `orpc` and `effect-orpc` ownership gates where installed; confirm the exact native lane and any actual provider profile before writing code rather than assuming bridge compatibility.

## Git and Graphite

Graphite owns branch navigation and lifecycle, commits, stack topology, PR submission, merging and synchronization. Before this work, load the installed core `dev:graphite` skill (also exposed as `graphite`) from the available skill catalogue, then its relevant command, workflow and worktree references. It supplies generic guidance; this section owns repository policy. Confirm flags with `gt <command> --help`. Do not vendor the skill or patch its installed cache.

Develop in a dedicated worktree of the single canonical repository, under the shared `DEV/worktrees` root with an agent/project/purpose name; do not create per-project worktree roots or extra coordination clones. Keep the primary checkout clean and detached at its approved retained commit, never edit or switch it for development. In a source installation it supplies live `serve`, hook and plugin source; in a release installation those bind to an immutable package and the primary stays retained for source rollback. This leaves `main` free for Graphite without activating either binding. Changing the installed binding is an owner-controlled [deployment](docs/runbooks/deploy.md). Graphite metadata is shared across worktrees. Check whether the clone is initialized before running `gt ls`, which can initialize an uninitialized clone; use `gt init --trunk main` for deliberate first setup. Initialization and branch tracking change metadata, not installed code. Do not reinitialize an existing repository or reset its metadata to fix an ordinary stack problem.

- **Inspect scope first:** `git status --short --branch`, `git worktree list --porcelain`, `gt ls` and `gt trunk`. Check affected branches' ownership and dirty state before mutations. Independent work starts from `main`; dependent branches stack on their actual source dependency. Keep one coherent change per branch, with readable commits; a checkpoint or review correction need not create another branch.
- **Create and commit through Graphite:** use `gt create <branch> --onto <parent>` in the development worktree. If Graphite needs a current branch on a fresh detached worktree, use `gt checkout main` there when trunk is free, then retry. Leave the primary detached. Import an existing branch with `gt track <branch> --parent <parent>`. Stage only intended files with `git add`, run `bun run check`, then use `gt modify --commit -m "type(scope): change"`. `gt modify` automatically restacks descendants, even when adding a commit: inspect and coordinate their ownership first.
- **Keep topology scoped:** use native `gt move`, `gt reorder`, `gt fold` or `gt split` when the change needs them. Restack only your affected scope with `gt restack --upstack` or `--only`; coordinate branches owned by another agent, including those checked out elsewhere. Resolve Graphite conflicts, stage resolutions, then `gt continue`; use `gt abort` to abandon that operation.
- **Publish through Graphite:** include `--ai` on every submission. Use `gt submit --stack --ai` for affected stacks, adding `--draft` for draft PRs or `--update-only` for existing PRs. Inspect `--dry-run` when scope is uncertain; preserve hooks and normal lease protection. Use `gt merge` for the intended trunk-to-current PR sequence and [finish each merge](#finish-each-merge).
- **Coordinate synchronization:** use `gt sync --no-restack` in parallel workflows, then let each owner restack their affected branches. Before submit, sync or get, verify the primary is detached at its approved retained commit: even a submit dry run can advance local trunk. These commands can also clean up merged or closed branches, so coordinate affected ownership. They are not deployment primitives: [deploy](docs/runbooks/deploy.md) selects an externally anchored release or explicitly fast-forwards a source binding. Never rewrite or remove another owner's stack or worktree as incidental cleanup.

Git remains available for inspection, staging, worktree mechanics and plumbing that does not change tracked branch history or Graphite metadata, plus explicit Graphite-directed conflict recovery and the deployment runbook's pinned activation, rollback and recovery. Do not use `git commit`, `git push`, `git rebase` or `git merge` as ordinary substitutes for Graphite. Finish with a clean, committed worktree and verify the resulting stack.

### Finish each merge

1. Compare the reviewed change with remote `main`, especially after squash or restack. Account for descendants first. Record who owns each unfinished stack and its next action.
2. Check `git worktree list --porcelain` and `git -C <path> status --short --ignored`. Check for active users and nested repositories. For an orphaned checkout, document what landed or superseded it. Git can remove ignored files. Preserve unique state and verify you can restore it before cleanup.
3. Check that generated package directories in the unused worktree are writable. If necessary, restore owner write access only on verified disposable directories. From outside the clean worktree, run `git worktree remove <path>` and verify that both the directory and its registration are gone. Git can drop the registration even if read-only output prevents removal. If sync left the merged local branch, run `gt delete <branch>`.
4. Verify `git worktree list`, `gt ls` and primary status. The release owner handles [primary checkout updates](docs/runbooks/deploy.md#refresh-the-retained-primary).

## Invariants

- Storage goes through the `Ledger` service; change notifications only wake readers, and reading from a cursor decides delivery. A cursor advances only after a complete read.
- Fluree features follow the docs of the installed version (`fluree docs search`, `fluree docs get`), which are version-exact. Run `bun run qualify:fluree` after upgrading Fluree. Team Fluree Runtime advises on server topology, Team Fluree Platform on search and other capabilities.
- One `agent-bus serve` per machine provides local MCP. Only the writer opens the ledger for live mail. Resident calls and authenticated station calls share the writer’s address locks, query capacity and rankings. Mailbox positions live in the ledger, which fences conflicting presence and mailbox writes. Keep the calling installation distinct from the store host and run native actions only on their owning installation.
- The servers listen on loopback. Keep Fluree's data and admin APIs behind the token and `serve` behind its Host check. Queries go only through `QueryGateway`: pinned to one commit, SELECT-only for raw SPARQL, and never claiming completeness past a cap or unchecked damage ([connections](docs/architecture/connections.md#rules)).
- Never put credentials or raw tool responses in messages, logs or the ledger.

## Project memory

Decisions (with rationale and the alternatives rejected), constraints and costly traps live in Fluree memory, committed as `.fluree-memory/repo.ttl`. Recall before substantial work, from this checkout:

```sh
fluree --config .fluree/config.toml memory recall "specific keywords" --limit 5
```

**If both the CLI and memory MCP write this workspace**, [a CLI update can remove another entry](docs/platforms/fluree.md#project-memory-edits). Make edits through a memory MCP verified to target this exact checkout, not the default global server. If you cannot verify the target or confirm a complete, current view against the authoritative `.fluree-memory/repo.ttl`, do not rewrite it. Review the Turtle diff after each edit. CLI-only workspaces can keep using the CLI.

When a decision, constraint or trap changes, `update` its memory instead of adding another; record new ones with `memory add --scope repo` and the right kind (`decision` with `--rationale` and `--alternatives`, `constraint` with `--severity`, otherwise `fact`), lowercase tags and repo-relative `--refs`. Store only what code, docs and Git can't show, phrased to stay true at HEAD: no progress, status, commit hashes or session notes. The repository is public, so repo memories carry no machine names, home paths or personal details; keep those in your own user-scope store. `fluree memory audit --all` checks the store. `.fluree/` (local config and storage) is ignored; `fluree init` recreates it.

## Verification

Use the Node version in [`.node-version`](.node-version) and the Bun version in [`package.json`](package.json) on the worktree’s `PATH`. Check both with `bun run nx report` after installation. Habitat’s CLI runs under Bun, so its version banner can show Bun’s Node compatibility version. Nx uses the installed Node executable.

Database-backed tests start disposable local servers, so every machine running them needs `fluree` on `PATH`, even if it reaches the shared server through a tunnel. Before `bun test`, `bun run check`, `bun run ci` or `bun run qualify:fluree`, run `command -v fluree` in the same shell and compare `fluree --version` with the [reviewed version](docs/platforms/fluree.md#the-transaction-server).

For full contributor checks, stage the [pinned private archive](docs/runbooks/qualify-private-peer.md#before-you-start) in each new worktree, then run `bun --no-env-file install --frozen-lockfile` with the pinned Bun. The trusted `@getgrit/cli` postinstall supplies the executable for Habitat policy checks. The fixture and packaged runtime instructions use `--ignore-scripts` for their narrower tasks. A scripts-disabled install can pass `check:fast` and still fail the full check with `SetupFailed`.

If Habitat reports a missing Grit executable, check for `ignoreScripts = true` under `[install]` in your Bun configuration. Reinstalling with `--force` still honors it. If you allow this repository’s setup scripts, run just the root preparation and trusted dependency’s installer from the worktree root, then verify the policy checks. These commands use the repository’s isolated linker and leave your global settings and dependency trust list unchanged.

```sh
bun --no-env-file run prepare
bun --no-env-file run --cwd node_modules/.bun/node_modules/@getgrit/cli postinstall
bun --no-env-file run check:workspace --skip-nx-cache
```

`bun test` cannot detect type errors or discarded Effects. After each coherent edit batch, run `bun run check:fast` with the Bun pinned in `package.json`, resolve introduced failures, then continue. Put that Bun first on `PATH` in the command's shell: an absolute `bun run` invocation alone does not select it for nested package scripts.

Use the repository's domain stewards when their judgment is relevant, in both Codex and Claude. Canonical definitions live in `.codex/agents/`, with native Claude counterparts in `.claude/agents/`; select the named role and supply the task's outcome and context rather than copying its foundation into a generic agent. [Stewards](docs/runbooks/stewards.md) describes native invocation, available domains and maintenance.

Every lane touching code and writing tests invokes `agent-bus-testing-design-steward` early enough to shape meaningful coverage, and re-engages it when material assumptions or implementation change. Implementation owns production decisions and integrated checks; resolve findings or explicitly decline them with a reason, not a second approval chain. Invocation is not itself qualification or adoption.

Tests and qualifiers clean up after themselves however they end. A long-lived child they start, such as a throwaway Fluree server, runs through `spawnSupervised` (`test/supervised.ts`): once its parent process has ended by any means, SIGKILL and harness timeouts included, its running supervisor sends it SIGTERM and, after a five-second grace period, SIGKILL. The child's own descendants are not tracked, and a supervisor killed alone orphans its child. `test/supervised.test.ts` checks this; route any new long-lived child through it rather than relying on `afterAll` or `finally`. A lifecycle test registers the fixture parents, supervisors and children it observes with `ownership()` (`test/processes.ts`) before awaiting their reports. A deliberately unsupervised fixture must still end with its parent, as `exitWithParent()` does when called before any asynchronous startup. Never clear leftovers by pattern: signal only pids you started.

`bun run check` must pass before committing. It runs the Habitat workspace check with uncached Nx tasks, including typechecking, then runs Bus lint, tests, docs and steward checks. `bun run ci` adds the preset build and test targets. `bun run lint:effect` (stricter Effect rules) and `bunx knip` (unused files, exports and dependencies) are advisory.

Place new production code in its owning Habitat project. The [repository placement rule](.habitat/overlays/repository/rules/require_agent_bus_source_placement/structure.toml) forbids top-level `src` and `viewer` paths. Keep this rule in the reviewed selection. It checks those names only. Production code under any other path still requires an appropriate Habitat owner. Keep relative imports within an owner. The scoped exceptions in `eslint.config.mjs` cover provider contracts, plugin composition, bundled guidance, white-box fixtures and browser stories.

Habitat also checks Git-visible source outside production owners. If a package export points into `vendor/`, move the target to a public module in its owning project or remove the unused export. Keep shared tests, stories and maintenance scripts in the [repository source inventory](.habitat/overlays/repository/rules/agent_bus_repository_sources/structure.toml). When adding, renaming or deleting one, update the exact filenames in its directory and review the selection below. Only the literal required source files receive a repository role. Keep runtime modules and installed commands in their production projects. Run `bunx --no-install habitat resolve --placement --json` to check placement independently of the rule results.

Run `bun run check:workspace` for the workspace portion alone. Require the final Habitat verified owner count and a successful exit. For an intentional manifest, rule or overlay change, compare `bunx --no-install habitat resolve --json` with `bun run nx generate @habitat-ai/cli:review-policy --dry-run`. Inspect the owner, root, blueprint, rule sources and digest changes before recording the intended selection with the same generator without `--dry-run`. Commit `scripts/habitat/required-policy.json` with the source change. Restore unexpected losses. A successful focused check or an unverified Nx run cannot establish this coverage.

The native [pre-push hook](.githooks/pre-push) runs the same workspace check and allows local cache hits. Run it with `git -c core.hooksPath=.githooks hook run pre-push` before submitting from a shared clone. Preserve any existing hooks. In a dedicated clone with no other hooks, `git config --local core.hooksPath .githooks` enables it on every push. Installation leaves shared Git configuration alone. For independent CI approval, compare against a separately protected selection using the matching Habitat CI helper, with the caller, dependencies and approval outside candidate control.

Nx schedules the early loop and can cache typechecks and pure tests. Habitat runs workspace lint uncached because it reads the whole workspace. Typechecking uses the Effect-enhanced native compiler for all five project scopes. Effect errors, including floating Effects, block the check; warnings remain visible and advisory. The `typescript` package supplies the JavaScript compiler API to Nx and the Habitat CLI. Keep its version within the CLI’s peer range and the native compiler pinned separately under `@typescript/native`. Configuration or a running LSP alone is not evidence that an agent received useful diagnostics.

After compiler or lint-tool upgrades, run `bun run qualify:toolchain`. Keep `biome.effect.json` a standalone configuration. A nested Biome configuration can silently skip the advisory rule on fixtures outside the workspace. The qualifier checks the actual inherited configurations against stock and Effect-enhanced native compilers, valid and invalid controls, corrected code, and an upstream advisory rule without the retired patch. Its explicit executable paths run with no fallback tools on `PATH`; it is qualification, not another task scheduler.

Viewer changes use the [viewer verification lanes](docs/runbooks/viewer.md#verify-the-viewer): direct Bun pure tests for the tight loop, production-component Storybook plays for UI, native local Stagehand for representative connected journeys, and Nx for deterministic local check/build reuse. Never cache browser, integration, live-data or full qualification outcomes. The root tool launcher refuses dotenv before invocation and strips provider/cloud credentials; use the package commands rather than bypassing it. Browser tests have their own [instructions](tests/browser/AGENTS.md). Load the ignored local `agent-bus-workbench` skill where installed; it routes the actual workbench and upstream Browse skill, not the generic resource's older Stagehand API. No upstream skill cache is vendored or edited by this repository.

```sh
bun --no-env-file run bootstrap:private-artifact
bun install                 # also clones the Effect source into .repos/effect
bun run check
bun run qualify:fluree      # after upgrading Fluree
bun apps/agent-bus/src/bin.ts --help       # the CLI, from the checkout
```
