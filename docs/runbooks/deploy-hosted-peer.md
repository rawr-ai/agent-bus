# Rebind a connected hosted peer

Move a connected private host's version binding with a Bus transition. The Bus lanes are in [activate](deploy-activate.md), and client updates are in [hosted guidance](deploy-hosted-guidance.md). For fixtures, see [qualify the private peer](qualify-private-peer.md).

## Before you start

See [deploy's prerequisites](deploy.md#before-you-start). Record the owned host and its binding before following the [source or package lane](deploy-activate.md). For a connected ChatGPT Business plugin, take the [hosted tools baseline](#accept-hosted-tools-in-work) before changing the binding.

## When a hosted peer is connected

For an existing approved hosted connection, include the private host in the release and rollback record. Its [separate version binding](../architecture/interfaces.md#release-tools) is not covered by release `status`. A routine rebind inside the existing exposure and identity scope follows that commission; a change to exposure, subject, grant, resource or permissions needs its own decision. The complete sequence remains *Unverified as an operator procedure*; narrower rehearsals are marked below. The binding behavior was checked in [service configuration](../../src/private-web/service.ts) and [per-exchange admission](../../src/private-web/peer.ts), not exercised live by this documentation change.

1. **Record the owned host and its previous binding.** Identify its actual process/service, bundle and runtime, private configuration, selected Bus port/version, connector and tunnel ownership. Set `private_config` to the actual absolute configuration path in that owned service's arguments. Preserve the previous configuration in a protected private backup, along with OAuth, grant, session-key and token-storage state. From a trusted development worktree with frozen dependencies and the pinned Bun first on `PATH`, inspect only the selected non-secret binding:

   ```sh
   bun --no-env-file -e '
   import { decodeServiceConfig, readPrivateJson } from "./src/private-web/service.ts";
   try {
     const c = decodeServiceConfig(readPrivateJson(process.argv[1]));
     console.log(JSON.stringify({ binding: c.binding, source: c.sources[c.binding] }));
   } catch {
     console.error("Private binding inspection failed.");
     process.exitCode = 1;
   }
   ' "$private_config"
   ```

   Expected: the selected loopback source agrees with the recorded installation. Keep complete configuration and secrets out of output and public records. Establish the installation's actual restart command and previous bundle before changing anything; there is no generic managed private-host label in the public installer.

2. **Coordinate the Bus transition and private rebind.** Review host compatibility with both the selected and rollback Bus, including the [peer's read byte-admission check](../../src/private-web/peer.ts). Follow the [source](deploy-activate.md#deploy-a-new-version) or [package](deploy-activate.md#deploy-a-packaged-release) lane and verify that the target advertises the exact MCP version in the authorized release record. Then update the selected source's `expectedBusVersion` to that recorded identity, preserving unrelated configuration and all identity material. Use the installation's protected structured-config procedure with atomic same-directory replacement, leaving a regular file owned by the current OS user at mode `0600`; retain its protected previous backup.

   For separately approved first-time [Events enablement](../architecture/interfaces.md#hosted-events), prepare or verify the independent storage directory as service-user-owned at mode `0700`, and preserve the independent Events key. The host requires a pre-created database file; it initializes an empty file's schema but does not create the file. Only when the release record confirms that this database path has never been created and no database, rollback journal, WAL or SHM state exists, set `events_db` to the approved absolute `events.storagePath` and run this exclusive first-create as the service user, before selecting the enabled configuration or restarting:

   ```sh
   bun --no-env-file -e '
   import { closeSync, constants, openSync } from "node:fs";
   const fd = openSync(process.argv[1],
     constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
     0o600);
   closeSync(fd);
   ' "$events_db"
   ```

   Expected: one empty service-user-owned regular file at mode `0600`; an existing path is refused without changing its contents. Existing or uncertain prior state is not first-time initialization: preserve the database, key and journal files and use the recorded recovery procedure. Never truncate, replace, delete sidecars or regenerate a key to make startup succeed. *Rehearsed 2026-11-14 on disposable paths: first-create produced an empty `0600` file, and a repeated attempt refused without changing existing contents.* This narrow rehearsal is not a full recovery or actual-client check.

   Before first enablement of prepared watch authority, separately initialize its watch-map sibling while the attributed private host is stopped. This is required even when its Events database already exists. Set `private_bundle` to the reviewed private bundle's absolute `main.js` path and use that bundle's approved pinned Bun. Only when the watch-state sibling and its journals have never existed, run:

   ```sh
   bun --no-env-file --config=/dev/null -e '
   try {
     const { initializeWatchAuthority } = await import(process.argv[1]);
     initializeWatchAuthority(process.argv[2]);
   } catch {
     console.error("Watch authority initialization refused; preserve existing state.");
     process.exitCode = 1;
   }
   ' "$private_bundle" "$private_config"
   ```

   Expected: the canonical Events database path plus `.watch.sqlite` contains the initialized private watch schema. Creation is exclusive at `0600`; existing state, including a zero-byte or damaged file, is refused rather than reset. Runtime startup never initializes that file. Preserve the Events database, watch map, keys and rollback journals together; uncertain or interrupted provisioning needs attributed recovery, never truncation, deletion or a fresh empty replacement. A successful command creates no ticket, holding or subscription. *Rehearsed 2026-11-14 through the relocated private bundle on disposable paths, including existing-file refusal with unchanged contents; not live recovery evidence.*

   Restart only the attributed private host through its recorded service command. A transition window can refuse hosted exchanges until both identities agree; arrange it with participants rather than claiming uninterrupted service. Keep an existing tunnel unchanged unless the release specifically owns a required change. Expected: the verified Bus target, configuration and restarted private host agree in that order; core release agreement alone does not prove this.

3. **Check the actual hosted consumer and retain complete rollback.** For a connected ChatGPT Business plugin, run [the hosted tools acceptance check](#accept-hosted-tools-in-work) for the candidate binding. After an approved Events catalogue change, use the existing app's normal refresh/rescan and inspect its Events listing. Expected: `mail.wake` appears with the current argument schema. Discovery alone does not prove subscription eligibility, an accepted lease or idle wake. Preserve the original owner and conversation for any separately authorized monitoring check. If its supported controls cannot establish a subscription, record that limit rather than substituting a timer, another conversation or a generic setup claim. *Observed live 2026-11-14: an earlier catalogue-only attempt did not establish activation; a later prepared watch appeared Active in the actual Scheduled list. The [platform observation](../platforms/mcp-openapi.md#optional-events) distinguishes that evidence from the qualified own-read report and remaining unknowns.*

   For an authorized Events trial, use the original intended conversation's normal `bus_prepare_watch` on an address it already owns. Keep its returned ticket private and use the returned exact arguments in the client's normal monitoring flow. Confirm accepted setup before any probe; only after setup and idle, generate and publish a fresh unpredictable nonce from an owned native participant. Require the rightful conversation's own consuming read and an exact nonce-bearing linked reply without another controller prompt. Record whether own-read evidence is an inspected tool result or a specific participant report of successful own-inbox retrieval; a callback, generic completion claim or shared-history lookup is not own-read evidence. If tool results are unavailable, do not claim independent exclusion of history retrieval. Stop that exact subscription and retire only the authorized temporary holding. *Observed live 2026-11-14: a saved event watch and unprompted exact linked reply were independently observed; the participant specifically reported its own successful inbox read. Raw hosted tool results were unavailable. This is the short-window evidence boundary, not a renewal or continuity qualification.*

   For continued monitoring, refresh before the actual `refreshBefore` with identical arguments and confirm the same subscription identity. A normal host restart and same-holding reprepare must not change the ticket. These are additional checks, not prerequisites to the initial short-window delivery trial; actual-client renewal, token refresh, restart and compaction remain *Unverified*. No ticket substitutes for ordinary tool correlation, and reboot may orphan an old holding rather than recover it.

   Use an owned native participant and the intended hosted conversation for a fresh correlated exchange, checking that the hosted side reads the native participant's reply from its own inbox. Label what was observed separately from health, identity and fixture results; shared-history visibility and interactive participation do not establish automatic wake, token-refresh behavior or large-result handling. Clean up temporary participants. If the transition fails, restore the compatible Bus cohort, prior selected-source configuration and any changed private bundle through the recorded commands, preserving OAuth, watch-map and session state, then repeat the actual-client check. When the previous Bus cannot satisfy the retained host's contract, hold the attributed hosted front stopped before downgrading and report it as unavailable rather than claiming a compatible restoration. Expected: the recorded target or restored coherent state is demonstrated; otherwise report the held state and missing evidence. [Fixture qualification](qualify-private-peer.md) does not substitute for this client proof.

For a separately authorized finite authorization diagnosis, use the same protected startup-config and private-only restart boundary to set `requestDiagnostics` to `true`, preserving all other current fields and state. Check the consumer enabled control and the existing host records, then observe at most one intended subscribe request in the original context. Interpret only the [fixed authorization outcomes](../architecture/interfaces.md#release-tools): continuing workers can interleave, stage exhaustion and failed sinks make absence inconclusive, and a returned consumer scope is not an accepted lease. Do not capture raw requests, metadata, identifiers, callbacks or errors, change grants/holdings, consume mail merely to diagnose setup, or retry an unchanged refusal. No functional probe precedes accepted setup. End any accepted monitoring through its supported stop, or an explicitly approved Events-only sender hold, by the agreed deadline; diagnostic omission is not unsubscribe. Restore diagnostic omission by deleting only that field from the **current** protected configuration, using the recorded private-only restart and health checks; never restore an old whole-config snapshot or reset OAuth/Events storage. *Unverified as a live diagnosis procedure: disposable callback and packaged-entry controls do not establish an actual-client branch or wake outcome.*

For a separately authorized principal-list change, use the same recorded host and rollback boundary. The v2 bundle requires a protected v2 configuration: replace the v1 singleton `ownerSubject` and `grantFile` with a nonempty `principals` array of explicit `{ subject, grantFile }` entries. Preserve the original subject, its grant path, session key, provider, resource, OAuth and all unrelated settings; add only the approved verified provider subjects and their grants, using distinct absolute grant-file path strings. Protect the configuration and each grant as a regular file owned by the service user at mode `0600`. Compare the approved private manifest to the complete resulting list before activation; organization membership or email is not admission. Do not print subjects, grant contents or configuration secrets. Qualify the exact new bundle off-live, retain the old bundle and v1 configuration together, and activate only the attributed host. Verify each authorized account's own OAuth and fresh correlated exchange, then revisit the original account's existing holding without takeover. A synthetic grant-revocation check is not a reason to disrupt live participants. On rollback restore both the old bundle and its matching old configuration; neither version accepts the other's schema. *Unverified as an operator procedure*; [qualification](qualify-private-peer.md) is not actual-account or activation evidence.

## Accept hosted tools in Work

Run this check around any Bus, private-host, tool catalogue or workspace plugin change that affects an installed ChatGPT Business connection. The named release-operations owner records the previous accepted binding and the proposed change in the existing private release record. Take the baseline before changing anything. Check the candidate after activation and any approved [tool refresh](deploy-hosted-guidance.md#refresh-directly-connected-mcp-tools). After marketplace sync, repeat the member check on the synced plugin before closing the release. A catalogue-only change uses the same record and check.

1. **Check the exact hosted route.** Record the Bus release and advertised MCP version, private host bundle and selected `expectedBusVersion`, workspace plugin revision and vendor lock where applicable, and the saved app connection and its effective tool policy. Run the installation's approved authenticated protocol probe against the MCP endpoint the saved app uses. Require `server/discover`, a `tools/list` containing `bus_history` and the affected tools with their reviewed schemas, and one successful `bus_history` call with `limit: 1` scoped to an approved test participant. Keep credentials and raw discovery or tool results out of the release record. Use an already approved, mapped operator OAuth principal and its own grant for this layer. Record whose authorization the probe exercises. If none is available, record the protocol check as unverified. Preserve each member's existing OAuth connection, distinct approved grant and approved app access.

   Where the installation has no separate probe command, use the existing [modern wire helper](../../scripts/private-modern-http.ts) from a reviewed worktree with frozen dependencies and pinned Bun. Supply the approved HTTPS MCP URL, the expected host server-info name and version from the selected bundle, and the test participant. Read an existing, protected operator bearer from standard input. Use a regular service- or operator-owned `0600` credential file, with shell tracing disabled. The operator's credential stays local.

   ```sh
   bun --no-env-file -e '
   import { modernHttp } from "./scripts/private-modern-http.ts";
   let stage = "setup";
   try {
     const [endpoint, name, version, participant] = process.argv.slice(1);
     if (!endpoint || !name || !version || !participant) throw new Error();
     const url = new URL(endpoint);
     if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error();
     const bearer = (await Bun.stdin.text()).trim();
     if (!bearer || /\s/u.test(bearer)) throw new Error();
     const client = modernHttp(url, "hosted-release-check", { authorization: `Bearer ${bearer}` }, { name, version });
     stage = "server/discover";
     await client.discover();
     stage = "tools/list";
     const { tools } = await client.listTools();
     if (!tools.some((tool) => tool.name === "bus_history" && tool.annotations?.readOnlyHint === true)) throw new Error();
     stage = "bus_history";
     const result = await client.callTool({ name: "bus_history", arguments: { participant, limit: 1 } });
     const messages = result.structuredContent?.messages;
     if (result.isError || !Array.isArray(messages) || messages.length > 1) throw new Error();
     console.log(`PASS hosted protocol: bus_history returned ${messages.length}`);
   } catch {
     console.error(`FAIL hosted protocol: ${stage}`);
     process.exitCode = 1;
   }
   ' "$hosted_mcp_url" "$host_server_name" "$host_server_version" "$test_participant" < "$approved_bearer_file"
   ```

   Expected: the count is zero or one. Compare any changed tool schema through the installation's approved catalogue inspection before passing the protocol stage. *Rehearsed 2026-12-04 on disposable HTTPS with zero and one row, missing tool and oversized result controls. The installed hosted route is unverified.*

2. **Observe a real member call.** Each affected authorized test account uses its own saved OAuth connection in the intended workspace. In a new ordinary **Work** conversation, explicitly attach the exact original plugin and ask it to call `bus_history` once with the same `participant` and `limit: 1` and report only the count. Exercise the changed tool through the same app when the release changes a callable contract, using the approved bounded operation in the release record. Require a visible successful invocation or an equivalent correlated provider trace of the member call. A confirmed zero-row result passes. An independently observed missing tool or refusal fails. If only an assistant report is available, record what the member saw and mark the result unverified. Use admin listings, refresh acknowledgements and results from a separate connector for diagnosis. Record the time in UTC, checked account and connection references, evidence basis and outcome privately, with request IDs when available. *Unverified as a passing Work acceptance procedure.*

3. **Hold or restore on failure.** The release-operations owner records both stage results before advancing [`release/hosted`](deploy-activate.md#advance-the-hosted-skill-branch) or closing the hosted rollout. A failed or unverified stage holds promotion. If the protocol stage passes and Work fails, retain the evidence for the workspace owner or platform support and compare with the baseline before selecting a repair. If a change regresses the verified baseline, restore the previous compatible binding or catalogue through the recorded [rollback](deploy-activate.md#release-rollback-and-partial-failure) and the existing app update route. Preserve OAuth, per-account grants, sessions and Events state. Repeat both checks on the restored route. If the baseline was already failing or recovery remains unverified, record the actual binding and held status. *Unverified as a complete rollback procedure.*

## If it fails

| Symptom | Action |
| --- | --- |
| Native release checks pass but a connected hosted peer refuses calls | Read the peer's `[agent-bus] hosted-peer-preflight` stderr lines ([format](../architecture/interfaces.md#release-tools)): `version_mismatch` names the expected and observed Bus versions (`absent` when the Bus reported none); `unavailable` means the call was refused before dispatch for the loopback connection, a missing or incompatible tool, or an incompatible initialization. An `exhausted` record stops only that reason's lines until restart. Check the selected private source's exact version and attributed host binding; follow [the hosted transition](#when-a-hosted-peer-is-connected). Preserve identity material and resolve the affected operation rather than widening access. |
| Private watch preparation or shutdown is waiting on native observation | Cancellation is cooperative; the single preparation queue and connection remain owned until admitted work actually settles. Do not start a competing writer, abandon the queue or reset state to force progress. Use the attributed private-host recovery boundary and preserve acknowledged watch state. |
| Anything else | Diagnose with [operate](operate.md) and [recover](recover.md). |
