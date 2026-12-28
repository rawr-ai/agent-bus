# Qualify the hosted peer fixture

Exercise the hosted peer projection and its pinned direct host against a disposable Bus and synthetic identity. This does not qualify ChatGPT, a real upstream identity provider, the permanent connection or a live Bus. The [connections reference](../architecture/connections.md) describes the trust boundary.

## Before you start

Use a development worktree, the pinned Bun and Fluree on `PATH`, and `openssl` for a disposable local certificate. Put the pinned Bun first on `PATH` for nested commands too, and check `bun --revision` against the [selected host cohort](../platforms/mcp-openapi.md#direct-host-and-http-admission); an absolute parent executable alone does not select nested bare `bun` commands. Older host runtimes are not a supported fallback. The tests start a supervised disposable Fluree instance and never load live provider credentials or a live ledger.

The fixture and full developer install both need the pinned private host archive. The commands below install dependencies for this fixture. For [full contributor checks](../../AGENTS.md#verification), omit `--ignore-scripts` so Bun installs the Habitat policy checker. Run from the checkout root. Downloads require `gh` signed in with read access to `rawr-ai/mcp-openapi`. For an approved local handoff, set `APPROVED_HOST_ARCHIVE` to the archive path and run `bun --no-env-file run bootstrap:private-artifact --from "$APPROVED_HOST_ARCHIVE"`.

```sh
bun --no-env-file run bootstrap:private-artifact
HOST_ARCHIVE="$PWD/dist/private-artifacts/mcp-openapi-2.2.0-rc.2.tgz"
bun --no-env-file install --frozen-lockfile --ignore-scripts
```

The bootstrap reports a verified existing archive or stages one after checking its SHA-256. *Rehearsed 2026-11-30* in a fresh clone: authenticated download, reuse, checksum refusal, then a frozen install with the lockfile unchanged.

When updating the host pin, stage the verified archive, update the manifest and run `bun --no-env-file install --lockfile-only` before the frozen install. Review the archive path **and** integrity digest in `bun.lock`. Editing just the path can leave Bun using a cached entry from the previous release. The review build below checks the installed entry against its independent digest. *Rehearsed 2026-12-28 with two successive private archives.*

If the download fails, check repository access or use the approved local handoff. A checksum refusal preserves the existing archive. Obtain the approved bytes and keep the pin. If the helper refuses the destination, resolve the symlink or other unexpected entry before retrying. For rollback, stage the archive pinned by the rollback target before its frozen install. Use that checkout's helper if available, or its recorded archive handoff.

Bun installs the archive from the ignored path and verifies the lockfile integrity. Keep the archive ignored and out of Git; an anonymous checkout, or CI without separately authorized private-repository access, cannot complete this install. Never put credentials, transient signed URLs or absolute local paths into the manifest or lockfile. The builder separately checks the approved archive, installed raw host entry and host-relative required runtime, then bundles that runtime into the private host module. The review manifest distinguishes the raw entry checksum from the transformed host checksum. These steps do not select a live bundle or change service configuration. *Rehearsed 2026-11-15 with the selected candidate handoff.*

The selected host speaks the modern wire contract only. The qualification-only helper sends `server/discover` and the required protocol metadata, asserts the complete-result/server-info envelope, and then checks the independent tool or Events carrier. It qualifies the host's JSON-response path, not general SSE-client interoperability. Legacy SDK `initialize` is not relabelled as modern client proof. The intended saved hosted client remains a separate deployment check; fixture transport changes do not establish its compatibility.

## Run the fixture

1. Run the local identity, Events callback and real-Bus peer tests:

   ```sh
   bun --no-env-file test test/private-web-identity.test.ts test/hosted-peer-compatibility.test.ts test/private-web-watch-authority.test.ts test/private-web-events.test.ts test/private-web-peer.test.ts test/wake-observation.test.ts
   ```

   Expected: provider and independent per-principal grant checks pass; distinct synthetic principals with the same conversation correlation and one principal with distinct correlations join and exchange mail. Reciprocal foreign inbox refusals preserve each pending message for its rightful reader, and reconnect recovers the same holding. The cross-principal takeover is an intentionally authorized transfer, not an isolation proof; takeover and ambiguous-result checks pass. Prepared watch authority is private, durable and stable for an unchanged full holding; unknown/foreign tickets and usable contradictory metadata refuse. Preparation and Events capture consume no mail, while ordinary read/publish still require their normal correlation. Continuing authority survives a later read, mute or inactivity but refuses a stale holding or revoked grant. Complete checkpoints, deterministic timestamps and occurrence identity are checked independently of callback delivery. *Rehearsed 2026-11-14 with the released dependency and disposable fixtures.*

   The compatibility test switches writers after discovery and after listing. Check the captured request paths and both writers’ tool counters. Neither writer should execute a call during a swap. An older endpoint and a redirect must also leave both counters at zero. An approved target must execute once. *Rehearsed 2026-12-28 with disposable loopback writers advertising distinct versions.*

2. Build one private review bundle in an existing private directory, then supply
   that exact output to the HTTP fixture:

   ```sh
   PRIVATE_BUNDLE=$(bun --no-env-file scripts/build-private-peer.ts "$HOST_ARCHIVE" /absolute/path/to/private-output)
   bun --no-env-file scripts/qualify-private-peer.ts "$HOST_ARCHIVE" --bundle "$PRIVATE_BUNDLE"
   ```

   Expected: the builder checks the archive/raw entry and host-relative runtime imports, bundles with normal Bun resolution, and rejects a remaining bare runtime import. The fixture verifies the selected manifest and output checksums without rebuilding or modifying that directory; its printed host checksum identifies the bytes exercised. It uses synthetic API-key and provider proof over modern HTTP, with independent tool-result schema checks. The host's `bus_publish` and `bus_peers` output schemas name the same properties as the serve's, including `wake`. Distinct, omitted and empty conversation metadata stay request-local, and deliberately reversed resolver completion preserves each invocation's metadata and owner. A revoked grant is rechecked on a previously authorized correlation. A waiting conversation receives another's publication; a publication to a never-joined address returns its `wake` notice through the host; wrong subject and grant are refused. Invalid hidden native arguments return the host's safe `isError` result before tool execution. An injected post-publication response loss produces one stored message, not a dropped-transport proof. Fixture services stop and temporary files are removed. Omitting `--bundle` retains a standalone build into the fixture's disposable directory, not evidence about another bundle. *Rehearsed 2026-11-15 against one selected corrected bundle, including explicit reuse and the Bus-cap headers-only early refusal.*

3. Qualify that same private review bundle after relocation:

   ```sh
   bun --no-env-file scripts/qualify-private-bundle.ts "$PRIVATE_BUNDLE"
   ```

   Expected: the qualifier verifies the selected three-file bundle's manifest and checksums, copies it away from the checkout, checks there are no `node_modules` ancestors, and starts its actual entry sequentially with fresh `HOME`, minimal `PATH`, synthetic private configs and a local HTTPS provider. It explicitly provisions disposable watch state through the bundled initializer, never creates it implicitly on startup, and refuses existing-state reinitialization. Events-enabled startup configurations with omitted, explicit `false` and explicit `true` diagnostics complete the same unauthenticated OAuth challenge. Only the enabled mode emits a parsed host POST admission record and consumer enabled control; neither disabled mode emits either diagnostic prefix. With the authority parked, Events startup must fail before provider discovery and leave the database and sidecars absent. A tools-only startup with the flag true emits host diagnostics but no consumer prefix and requires no watch state. The authenticated tools-only check in `test/private-web-peer.test.ts` calls `bus_prepare_watch` and `bus_observe_wake` directly and expects the host to reject both names. Stderr capture is bounded and evaluated after owned-process shutdown. A separate modern HTTP fixture invokes the relocated real service with two provider subjects and protected grants, exercises owning preparation, direct Events authority callbacks, grant failure/recovery, ownership refusal and preserved unread mail. The relocated Events profile accepts `bus_prepare_watch` and rejects a direct `bus_observe_wake` call as unknown. Step 4 qualifies the public Events transport. Its API-key-to-synthetic-token adapter is not actual OAuth evidence. Supervised children and temporary files are removed. A review manifest does not attest the working tree. *Rehearsed 2026-12-27 against the relocated review bundle.*

   The qualifier submits a token request with a repeated synthetic code field at each successful startup. Expect the same HTTP 400 and OAuth error in each mode. With diagnostics enabled, expect exactly one `token_refusal` for `authorization_code` with reason `invalid_request`, including on the tools-only host. Neither synthetic code may appear in the capture. *Rehearsed 2026-12-28 on a disposable instance.*

   The relocated peer must refuse both a tool exchange and a watch check after an atomic change to an unmatched writer version. Restoring the approved value must let the same ticket work again without restarting. *Rehearsed 2026-12-28 on a disposable instance.*

   The emitted `agent-bus-hosted-guidance-wire-v1` record is explicitly intermediate: count its guidance assertions as qualified only when the supervised child exits zero and all later parent checks succeed. This is a synthetic API-key modern-HTTP check, not real OAuth, SSE, public Events transport or ChatGPT skill-loading evidence. *Rehearsed 2026-11-15.*

   The relocated fixture also compares the served skill manifest and every file against an independently enumerated authored tree, checks both directories and link resolution, and retrieves the whole skill progressively under the configured HTTP limit. It checks a mapped caller without conversation correlation can use a session-free lookup while an ownership call refuses. On macOS, relocated children run under a sandbox profile configured to deny the development tree, the named Codex, Claude and agent skill-cache paths, and the original bundle. Read-denial controls probe a source file and original-bundle entries, not each home-cache path; the full qualifier also requires the sandboxed child to run and serve. On other platforms the fixture establishes cwd and HOME relocation, not source denial. *Rehearsed 2026-11-15 against the selected candidate bundle.*

4. Exercise the optional Events program through the same exact built host:

   ```sh
   bun --no-env-file scripts/qualify-private-events.ts "$HOST_ARCHIVE" --bundle "$PRIVATE_BUNDLE"
   ```

   Expected: the fixture verifies archive/raw entry pins and the built host seal, then uses public native OAuth registration, consent and PKCE against a synthetic upstream provider. OAuth helpers do not bootstrap a legacy MCP session; discovery and Events requests use the modern wire envelope. The fixture mounts the selected bundle’s Events profile and borrows its watch authority. The actual hosted preparation tool proves ownership through normal tool metadata and native observation. Production callbacks then accept the prepared arguments without Events metadata, preserve subscription identity across same-argument refresh and a fully joined restart, and refuse foreign/altered tickets or usable contradictory metadata. Ordinary tool ownership stays unchanged. Discovery-time grant denial remains exact host `not_found` with no subscription callback. Signed notices and payload schemas contain only the address; ticket/binding canaries stay out of callbacks, diagnostics, public history and protected host storage bytes. Existing captured-notice retry after an owner read/restart, account-only unsubscribe after grant loss, requested lease expiry and independent native-access expiry remain exercised. A 120-ID checkpoint exceeds 4 KiB and restores the exact published ID set and canonical binding/cursor/ID-set digest after the old host has fully exited. `--case checkpoint` and `--case native-expiry` select only those discriminators; neither replaces the full fixture. The native-expiry case requests a longer lease, checks its required native-expiry clamp, an expired-bearer modern-discovery 401 and a fresh-authorization delivery control; it does not isolate native rechecking from that required persisted lease expiry. Callback admission uses an isolated test-only DNS/TLS dial redirect, not an actual public callback destination. Supervised children and temporary files are removed. *Rehearsed 2026-12-23 with synthetic native OAuth and disposable Bus and Fluree against the relocated review bundle.*

   This fixture also checks the skill through OAuth with an unmapped authenticated principal, a mapped principal without correlation, and invalid authentication, audience, Host and Origin. It verifies a successful read after refusals. It runs the selected relocated peer's tool and Events composition with the selected host, using a fixture-owned identity map, authority and host configuration; its higher test-only HTTP rate does not replace step 3's shipped-limit traversal. The actual production entry and configuration are the separate step 3 lane. The same macOS source-denial control applies here; other platforms do not establish that denial. *Rehearsed 2026-11-15 against the selected candidate bundle.*

5. Keep fixture, source adoption and client outcomes separate. Building or qualifying a review bundle does not select it for an installed service. Follow [deploy](deploy-hosted-peer.md#when-a-hosted-peer-is-connected) for the authorized deployment and qualify skill discovery and use through the existing Agent Bus integration in a new client conversation; a fixture or published resource does not establish client activation. The [platform record](../platforms/mcp-openapi.md#direct-host-and-http-admission) distinguishes the client observation after a same-plugin package update from the earlier disposable-ledger OAuth check and from server-resource discovery. Before claiming automatic hosted wake, the intended client must actually discover and subscribe to `mail.wake`, accept its verified callback, and cause the rightful conversation to read its own mail. A callback receipt, an unrelated model turn or shared-history lookup is not that chain. A late notice may correctly lead to an empty read, and retries may repeat the same notice; they do not permit another conversation's inbox or bypass ordinary tool authorization. *The client check is separate from this fixture procedure.*

## Qualify an exact production bundle

The review invocation above is nonpromotable. For production qualification, start only from an independently selected immutable commit and tree, the approved host archive and Bun executable, and a trusted copy of the builder. Obtain the exact recipe hash (`builder_sha`) and Bun executable hash (`bun_sha`) from the approval record, not from artifacts supplied for the build. Set `reviewed_repo`, `trusted_builder`, `approved_bun`, `HOST_ARCHIVE` and `output_parent` to approved absolute paths and select an existing protected output parent. The runner must be the exact approved Bun:

```sh
"$approved_bun" --no-env-file "$trusted_builder" build \
  --repo "$reviewed_repo" --commit "$commit" --tree "$tree" \
  --archive "$HOST_ARCHIVE" --bun "$approved_bun" --bun-sha256 "$bun_sha" \
  --builder-sha256 "$builder_sha" --out "$output_parent"
```

The builder exports the selected source, verifies its recipe, lock, host and runtime identities, and returns the directory and manifest SHA-256. An operator independent of that bundle retains the approved digest and source identities. Set `PRIVATE_BUNDLE` and `expected_sha` from that external record, not by rehashing an untrusted copy. Qualify the same selected object in each lane:

```sh
"$approved_bun" --no-env-file scripts/qualify-private-peer.ts "$HOST_ARCHIVE" \
  --bundle "$PRIVATE_BUNDLE" --expect "$expected_sha" --commit "$commit" --tree "$tree"
"$approved_bun" --no-env-file scripts/qualify-private-bundle.ts "$PRIVATE_BUNDLE" \
  --expect "$expected_sha" --commit "$commit" --tree "$tree"
"$approved_bun" --no-env-file scripts/qualify-private-events.ts "$HOST_ARCHIVE" \
  --bundle "$PRIVATE_BUNDLE" --expect "$expected_sha" --commit "$commit" --tree "$tree"
```

Expected: all lanes check the same externally selected manifest and source identity before host import, with the relocation and fixture controls above. A dirty worktree's review output, a matching digest declared only by the bundle, or a mismatched source identity cannot qualify it. This does not authorize activation or establish existing client behavior. *Unverified for the integrated production candidate until selection and exact artifact qualification run.*

## Compare the direct and local tunnel paths

Set `TUNNEL_CLIENT` to the absolute path of the trusted full OpenAI `tunnel-client` executable. Check that `"$TUNNEL_CLIENT" dev proxy --help` lists `--print-json`. Pass the flag below to compare the direct and proxied paths. Omit it for the ordinary Events run. Both paths use the same disposable peer, synthetic issuer, two members and one unmapped caller. No hosted account or tunnel profile is needed.

```sh
bun --no-env-file scripts/qualify-private-events.ts "$HOST_ARCHIVE" \
  --bundle "$PRIVATE_BUNDLE" --tunnel-client "$TUNNEL_CLIENT"
```

Habitat’s `withOpenAiMcpProxy` from `@habitat-ai/sdk/testing/mcp` starts an isolated loopback proxy and verifies its endpoint. The Bus supervisor stops the child if the runner exits. Only the MCP requests use the proxy. The OAuth audience stays bound to the original peer.

Keep the same `--expect`, `--commit` and `--tree` arguments as above when testing a production bundle. Expect the local proxy confirmation followed by a successful Events run. The check compares tool lists, verifies each member’s addresses and reads the same absent ID at one ledger position. It also checks empty history, the anonymous challenge and refusals for a wrong audience and an unmapped caller. After the proxy stops, the direct host must still respond. *Rehearsed 2026-12-28* on a [disposable ledger](../platforms/mcp-openapi.md#direct-host-and-http-admission). A [saved ChatGPT connection](deploy-hosted-peer.md) requires a separate check.

## If it fails

If the executable rejects `dev` or lacks `--print-json`, check whether `TUNNEL_CLIENT` points to [the standalone runtime](../platforms/mcp-openapi.md#direct-host-and-http-admission). Select the full client for the fixture. Leave the running tunnel and its profile unchanged. Rerun the same fixture without `--tunnel-client` to check the origin independently. A direct pass leaves the proxy path unverified.

Check the pinned runtime and fixture output. A checksum mismatch refuses before host import; obtain the intended artifact rather than relaxing the check. Enabled Events with incompatible storage/key, missing or damaged watch authority, or unsupported native authorization must refuse rather than silently fall back to tools-only operation; omission of Events is the intentional disabled mode. Never delete watch state to recover from a refusal or capacity bound: preserve the evidence and use an explicitly scoped operator recovery. Identify any fixture process by its own supervisor before stopping it; never kill by a shared pattern or touch the installed Bus. For installed-service recovery, see [recover](recover.md).
