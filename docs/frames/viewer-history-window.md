# Read the latest history window in one call when it fits

[BUS-225](https://linear.app/mateic/issue/BUS-225) · 2027-01-01 · [Viewer](../architecture/viewer.md) · [Saved queries](../architecture/interfaces.md#bus_run_query)

## Question

Could a reader avoid the cost of asking for the same candidates on each page? A first observation during a writer restart failed and a fresh visit succeeded. Traces showed long query stages, but did not identify the failed caller. We tested the repeated work independently.

## Decision

Let the first backward, unfiltered message history request spend the existing eight-page allowance in one response. A larger response has to satisfy the requested count with a usable cursor or reach exhaustion. Otherwise trim the original fetch at the ordinary ceiling. Keep one deadline, one permit and the same commit checks. The next call uses ordinary paging.

A smaller fixed row count added round trips to small answers. Allowing a *partial* larger page changed a 152-message result to 154 and counted eight damaged entries instead of seven in a different example. Retaining rows between requests would introduce state and eviction into a keyset reader. None of those changes is needed.

## Comparison

For each case, hold a disposable Fluree 4.2.9 ledger at one indexed commit. Insert groups of 25 messages with ties in commit order. Ask for 200 newest messages. Compare the candidate with its larger allowance enabled and with ordinary tool discovery. Check the selected entries, order, omissions, damage, exhaustion, commit and older data independently of the observation clock.

With 400 messages containing 1 KiB bodies, the ordinary reader fetched 804 rows in four provider requests, including overlapping candidates. A whole answer fetched 201 including the lookahead. In six alternating direct comparisons median provider CPU fell from 10.07 to 2.67 ms.

The next comparison included the viewer RPC, loopback MCP, station plugin, test writer and simultaneous peer list. The station exchange used local HTTP in place of the deployed link. These are median history times across 20 alternating pairs. Each fresh viewer reused its connection for the second observation.

| 200-message request | Ordinary | Whole window |
| --- | ---: | ---: |
| Fresh viewer | 23.4 ms | 10.6 ms |
| Reused connection | 19.3 ms | 7.1 ms |
| Fresh viewer, 30 ms delay per tool call, eight separate pairs | 161 ms | 44 ms |

Very small answers already fit one page. Oversized windows still took eight calls and returned the same 152 entries. Neither case established a speedup. These timings exclude browser launch and do not predict a production deadline.

## Coverage

A full 200-row answer can end before a damaged 201st entry that an ordinary final page traversed. Report damage actually encountered. Keep that answer incomplete and label it latest. Conversely, a single row over 64 KiB can now appear when the entire answer fits the explicit allowance. The ordinary request still refuses it.

The service tests cover an exact fit, one byte short, damage on both sides of the boundary, an unusable cursor and resumption. Both station transports checked multibyte limits. The viewer refused oversized partial pages. Storybook and connected browser checks covered the damage note, last-good observations, pinned cancellation and recovery. Installed activation is a separate check.

## Moved into current docs

- [x] Contract · [Saved queries](../architecture/interfaces.md#bus_run_query) and the [tool description](../../packages/protocol/src/mcp.ts).
- [x] Rule · [Viewer](../architecture/viewer.md) describes the first read and damage scope.
- [x] Agent guidance · The ordinary [paging procedure](../../plugin/skills/agent-bus/references/queries.md) stays unchanged. The opt-in is described by the tool.
- [x] Platform · The change adds no new provider assumption.
- [x] Procedure · [Deployment order](../runbooks/deploy.md#deploy-a-packaged-release) and [browser verification](../runbooks/viewer.md#verify-the-viewer).
