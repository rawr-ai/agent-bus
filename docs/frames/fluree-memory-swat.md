# Fluree resource use and historical search, 2026-12-07

This retrospective records the indexing, native delivery, and ranked-search investigation. Use the current [Fluree reference](../platforms/fluree.md), [delivery architecture](../architecture/delivery.md), and [operator runbook](../runbooks/operate.md) for supported behavior and procedures.

## Observations

- The macOS report measured 34.36 GB of cumulative file-backed dirties over 49,285 seconds. Fluree showed about 5.5 GiB RSS and 6.3–6.6 GiB physical footprint in the early live checks. The later 4.35 GB physical footprint belonged to the separate Breeze process, which had roughly 100 Mach ports and one loopback TCP listener. At the same check Fluree had 1.29 GB physical footprint, 105 Mach ports, one loopback TCP listener, and 14 established TCP connections.
- Fluree also used CPU in intervals with zero provider disk writes. A two-minute census attributed client dispatches to named operations. Two installations together started 4,650 Codex mailbox-history reads during the first paired sample. Both served one Fluree process. Header elapsed time can overlap across requests, and a history range’s lower endpoint can lie below the last observed index even when the range extends beyond it. [Request summary design and runbook](https://github.com/rawr-ai/agent-bus/pull/173)
- One ranked search at an older cut hit its ten-second provider deadline. An exact lookup at that cut returned the expected entry with complete coverage. Current-head ranking returned later entries as well. Snapshot cancellations and overlay fallback notices were observed. The matched controls below established the causes used for the fixes. [Ranked query shape](https://github.com/rawr-ai/agent-bus/pull/172)

## Causes, decisions, and proof

| Change | Matched synthetic evidence on Fluree 4.2.9 | Installed proof |
| --- | --- | --- |
| Batch index publications on an **established** store. Each index publication updates the whole full-text arena. Use the active per-job config, keep an independently reversible prior binding, and qualify the unindexed tail and recovery. [#170](https://github.com/rawr-ai/agent-bus/pull/170) | With 24,576 generated messages, 2,048 presences, 32 writes, and 64 reads, 100 B → 32 KiB changed publications 17 → 2, writes 814 → 66 MiB, CPU 18.70 → 4.83 s, and peak physical footprint 986 → 444 MiB. The final index lag was eight commits. | The named provider reopened its existing store and commit. Search, delivery, and subsequent index catch-up passed. |
| Change the narrow ranked-search query shape. Bind exact participant literals and text predicates while retaining the pinned score corpus, damage checks, and ranked coverage. [#172](https://github.com/rawr-ai/agent-bus/pull/172) | A historical fixture with 256 later replacements went from 10.004 s and 9.99 CPU s to 97–99 ms and 0.09 CPU s. Wider scopes and literal compatibility use the qualified paths. | The original pin returned the expected row in 110 ms on the final release. The exact lookup at the same cut was complete with zero damage. |
| Reuse complete mailbox routing proof at the exact native commit, position, run, and subscription. Give the retained IDs, routes, and keys a dedicated process-wide budget. [#174](https://github.com/rawr-ai/agent-bus/pull/174), [#176](https://github.com/rawr-ai/agent-bus/pull/176) | Four frozen inboxes and six rounds reduced carrier/type/routing reads 864 → 144 and CPU 2.96–4.47 → 1.18 s. All 24 receipt checks and ordered results agreed, and a new cut exposed fresh mail. | At #176, one two-minute comparison measured 4,285 → 294 mailbox-history starts and 1.834 → 1.568 provider cores as position checks increased. A later mixed window included index activity and more history starts. |
| Reuse validated presence and complete activity commands at the confirmed full CID. Keep a shared retained-byte budget, independent caps on each fresh activity response, and required direct-mail scans. [#175](https://github.com/rawr-ai/agent-bus/pull/175), [#177](https://github.com/rawr-ai/agent-bus/pull/177) | At the observed mix of 5,048 commands and 1,385 presences, 24 warm passes reduced full command queries 24 → 0 and CPU 1.04–1.05 → 0.16 s. Receipts and ordered outcomes matched. One complete command query ran at the next cut. | The same provider averaged 0.887 cores in the final mixed two-minute window, with one full command read against 221 in the reference. A six-minute tail with index catch-up averaged 1.038 cores and held 1.370–1.472 GiB physical footprint under normal pressure. |

The final two-minute mean included a provider I/O burst and 76.6 MB of disk writes. With client reads continuing, five 15-second intervals with zero provider disk writes ran at 0.347–0.472 cores. The other two intervals with zero disk writes ran at 1.521 and 1.729 cores. Treat this as an active read workload with separately measured disk-write activity.

The final standalone release was checked through native topic-only idle delivery, exact-cut history and ranking, receipt replay, and an existing hosted client. The release record retained the previous sealed application package and matching private-host configuration for paired rollback. The same-height alternate-commit fixture exercises snapshot recovery independently of the production rollout. [Deployment checks](../runbooks/deploy-checks.md) · [Native regression](../../test/mailbox-native-proof.test.ts)

## Transfer the method

1. Tie CPU time, RSS, physical footprint, pressure, swap deltas, I/O, and traffic to the named process. Bracket request-quiet, write-quiet with continued reads, and index-publishing intervals. Attribute client dispatch by caller, operation, and cut class before selecting a candidate. Separate provider CPU from header elapsed time and isolate work with a fixed count and stable cut.
2. Measure the actual provider build, storage mode, data shape, index lag, and API response semantics. A cutoff value qualified on an established Bus store is an experiment input to size again elsewhere. An empty or delayed first index has its own rules. Historical and current queries need independent checks. [Versioned Fluree behavior](../platforms/fluree.md#background-indexing)
3. Apply reuse only where the application genuinely repeats a complete read. Agent Bus has frozen mailbox cursors, periodic wake work, subscription state, and an exact native commit witness. Another application needs its own identity and invalidation proof. Include the restored same-height branch, supported providers without native identity, unread or damaged data, over-budget results, and fresh writes in the correctness oracle.
4. Allocate retained memory separately from wire limits. Track the effect when faster passes dispatch more work. Smaller request counts alone gave misleading results here, as did a headline memory figure without its process and counter type. Keep the real wake, read, history, and restart or rollback check beside any synthetic performance result. [Application bounds and wake law](../architecture/delivery.md#limits)

### Approaches set aside

- **Restart-led diagnosis.** The first pressure checks were normal. The later named Fluree restart applied the measured indexing setting. It was followed by workload and recovery checks. Persistent CPU between writes still needed a separate traffic census and control.
- **Changing the wake cadence.** The first presence change let the deliverer check more inboxes while provider CPU stayed near 1.83 cores. Fixed-work controls isolated the repeated work first. The final changes preserved the existing retry and reconciliation evidence. [Wake scheduling](../architecture/delivery.md#the-codex-wake)
- **Broader text query rewrites and an engine upgrade.** The initial application rewrite helped the generated corpus. The archived old-cut request still timed out, and a disposable 4.2.10 control repeated the old-shape deadline. The final scoped application query was qualified at the original pin and against the older supported provider. [Intermediate rewrite](https://github.com/rawr-ai/agent-bus/pull/171) · [Scoped rewrite](https://github.com/rawr-ai/agent-bus/pull/172)

## Run the bounded synthetic checks

From this checkout with Bun 1.4.4, Fluree 4.2.9, `lsof`, and `ps` on `PATH`, run:

```sh
bun --no-env-file scripts/fixtures/fluree-command-read-cost.ts
bun --no-env-file test test/mailbox-native-proof.test.ts
bun --no-env-file test --test-name-pattern 'search uses exact literal probes' test/query.test.ts
bun --no-env-file run qualify:fluree
```

The [cost fixture](../../scripts/fixtures/fluree-command-read-cost.ts) uses one authenticated, supervised temporary Fluree server. It generates 5,048 commands, waits for a caught-up cut, and runs 24 full queries, 24 fresh decoder passes from the recorded synthetic reply, and 24 full queries again. Expect **24 / 0 / 24** provider dispatches and identical decoded logs. The macOS rehearsal on Fluree 4.2.9 measured 0.96 CPU seconds in each reference arm, with wall times of 1.24 and 1.21 seconds. The reply arm took 0.26 seconds wall time and was below the provider CPU counter’s 0.01-second resolution. This isolates repeated command-query cost. The four-inbox experiment above measured the full delivery path.

The focused tests exercise complete routing and command reads, invalidation, damage, and recovery. The authenticated qualifier exercises search on both sides of index catch-up, restart, and a cursor that delivers the recovered tail once. Those checks establish correctness. Use the same fixture and process metrics in both performance arms to establish cost.

## Moved into current docs

- [x] Contract and tool descriptions cover [saved queries](../architecture/interfaces.md#bus_run_query) and [complete mailbox reads](../architecture/interfaces.md#bus_read).
- [x] [Delivery](../architecture/delivery.md) owns exact-cut proof reuse and retention rules.
- [x] [Agent Bus query guidance](../../plugin/skills/agent-bus/references/queries.md) describes pinned exact and ranked access.
- [x] [Fluree platform findings](../platforms/fluree.md) record versioned index and commit evidence.
- [x] [Operate](../runbooks/operate.md#count-fluree-requests-for-one-window) and [deploy](../runbooks/deploy.md) own the census and rollback procedures.
