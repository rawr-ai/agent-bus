# Check a deployment

Use these checks before and after deployment as directed by the [activation lane](deploy-activate.md). Diagnosis is in [operate](operate.md) and [recover](recover.md).

## Before you start

Run each check when a lane step names it. The end-to-end check joins and removes its own test addresses.

## Query tools

If the release changes the [saved query cursor format](../architecture/interfaces.md#bus_run_query), give readers the following instructions before switching in either direction. Check both directions on the candidate and its predecessor with the currently installed clients and guidance.

1. Finish each traversal on its original server or set its pages aside. An upgrade can report that the cursor predates commit verification. After rollback the earlier server can say only “The cursor is not one this bus issued.” Both require a fresh traversal.
2. Restart `bus_run_query` without `cursor` or `bus_orient` without `candidateCursor`, keeping the original arguments and working directory. Omit `t` unless you can verify the original commit in the same history. Expect the first page again, including for directory discovery. A new search can rank the results differently. Never combine pages from the two traversals.
3. In the rehearsal, check that an existing `readId` still returns its original result. Acknowledge the same pending peek twice and verify that the mailbox advances only once. Read the remaining mail in order. Keep live mailbox positions, read IDs and receipts intact. A query cursor refusal requires no mailbox repair.

*Rehearsed 2026-12-16* in both directions on disposable source builds with an MCP SDK client. The [cursor test](../../test/search-selection-fluree.test.ts) checks refusal of a cursor that lacks the selected commit. Qualify installed clients and the hosted service separately.

For every deployment or rollback, enumerate every `serve` that can front the shared ledger. Each must run a commit that either refuses public queries (public-query containment) or validates them ([connections rule 6](../architecture/connections.md#rules)); a commit from before containment runs SPARQL unvalidated. No Fluree credential change, reindex, migration or rejoin is needed. Do not widen credentials or change governance to make a query succeed. Refresh cached tool and skill guidance as described in [upgrade](upgrade.md#refreshing-guidance-in-running-sessions). This check is about the endpoint: a session that connected before the restart keeps the tool list it was given, so it says nothing about what running sessions can call.

From a credential-free verification worktree with its frozen dependencies and approved Bun, verify each machine's local endpoint with this bounded check. A release needs no source dependencies to run; this SDK-based check uses the verification worktree, not the retained primary or release directory. It reads the ledger head, runs one pinned query and one forbidden one, prints no result data and changes no bus state:

```sh
bun --no-env-file -e '
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const client = new Client({ name: "query-tools-check", version: "1" });
const fail = (what) => { throw new Error(`Query tools check failed: ${what}.`); };
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${process.env.AGENT_BUS_PORT ?? 8096}/mcp`)));
  const names = (await client.listTools()).tools.map((tool) => tool.name);
  for (const name of ["bus_queries", "bus_run_query", "bus_query"]) if (!names.includes(name)) fail(`${name} is not listed`);
  const listing = await client.callTool({ name: "bus_queries", arguments: {} });
  const head = listing.structuredContent?.headT;
  if (listing.isError === true || !Number.isInteger(head)) fail("bus_queries gave no head");
  const pinned = await client.callTool({ name: "bus_query", arguments: {
    query: "SELECT ?id WHERE { ?m a bus:Message ; bus:id ?id } LIMIT 1", t: head
  } });
  if (pinned.isError === true || pinned.structuredContent?.t !== head) fail("a pinned bus_query did not answer at its t");
  const forbidden = await client.callTool({ name: "bus_query", arguments: {
    query: "SELECT * WHERE { SERVICE <urn:example> { ?s ?p ?o } }"
  } });
  const text = forbidden.content?.[0]?.text ?? "";
  if (forbidden.isError !== true || !text.startsWith("SERVICE is not allowed")) fail("a SERVICE query was not refused");
  console.log("PASS: pinned query answers, forbidden query refused");
} finally {
  await client.close();
}
'
```

Expected: `PASS: pinned query answers, forbidden query refused` on every machine, then the existing end-to-end message check passes. Record which exact reviewed commit each restarted process runs. *Rehearsed 2026-11-01 and 2026-11-02* against a disposable `serve` and authenticated throwaway Fluree; *Checked read-only 2026-11-02* against both installed endpoints. The query contract itself is checked on disposable servers by `test/query.test.ts` and `bun run qualify:fluree`.

If an endpoint fails the check, treat rollout as incomplete and keep that `serve` stopped until a reviewed repair is ready, or roll it back to a commit that keeps queries refused or validated. Stopping `serve` interrupts that machine's delivery and hooks, but preserves the ledger and cursors. After any rollback, rerun the end-to-end check on each affected machine; a commit with the refusal answers `bus_query` with "Public SPARQL queries are disabled while the public-data boundary is being qualified. Use bus_history or bus_peers." rather than passing this check.

## Check that `serve` restarted

Run after every restart and rollback. It only reads.

```sh
for i in $(seq 1 30); do curl -fs http://127.0.0.1:8096/health && break; sleep 1; done; echo
tail -n 2 ~/.agent-bus/agent-bus.log
launchctl print gui/$(id -u)/ai.rawr.agent-bus | grep -E 'state =|pid =|agent-bus'
ps -o lstart= -p "$(launchctl print gui/$(id -u)/ai.rawr.agent-bus | awk '/pid =/{print $3}')"; date
```

Expected: `ok`; a recent `Listening on http://127.0.0.1:8096` line, `state = running`, a pid and a recent process start time. Inspect the launcher's exact runtime and source binding and the running process separately; this check alone does not prove their identity. The revised launcher and process identity were *Rehearsed 2026-11-02* on a disposable launchd installation.

## Check the paired wake path

Use this after an update or recovery of writers configured with [`wakeEvidence`](../architecture/interfaces.md#configuration-and-environment). The [private scan](../architecture/delivery.md#reusing-a-native-mailbox-scan) authenticates the build as well as the pair. A listening socket and a short mailbox read can both pass while the builds disagree.

1. Check both running processes against the selected release and confirm the original `request` and `serve` roles. Record when both became current. For source installations also compare the actual revisions because distinct checkouts can report the same `+source` version.
2. In [writer traces](operate.md#trace-the-local-writer), filter by the requester's current `service.version` and `service.instance.id` after both writers switched. Look for `Ledger.remoteWakeScan` on an ordinary pass with a known native commit and more than 4,000 transactions left to scan.
3. Within one `TraceId`, match each child's `ParentSpanId` to its parent's `SpanId`. Follow `Bus.deliver` → `Bus.wakeEntries` → `Ledger.remoteWakeScan`. Check both the scan and its parent for errors and deadlines. A scan can show `Unset` when the lookup timed out.
4. Under that same `Bus.deliver`, find a direct child `Ledger.sourceCommitAt` starting at or after the end of `Bus.wakeEntries`. Reaching this check shows the lookup returned a result. The check can still fail or find a different commit. Report the delivery outcome separately. Missing spans leave the affected stage unverified.

Expect a completed lookup followed by a commit check without a reported error, and no recurring scan failures. These spans cannot establish that anyone read the mail. *Checked read-only 2026-12-29* in HyperDX’s trace store after a rolling update.

For `bus_attention`, the scan and subsequent commit check are children of `Bus.attentionWindow`. Check that window separately. It provides no wake delivery evidence.

If no eligible scan is visible, resume verified functions and state that paired scans remain unverified. Check the next ordinary qualifying pass. Do not generate a backlog or replay work. For persistent failures, check [pairing](operate.md#pair-the-writers-for-long-wake-scans) and [partial activation](deploy-activate.md#release-rollback-and-partial-failure). Wake reconciliation can retry on a later pass. A caller whose `bus_attention` failed can request it again.

## Check the bus end to end

Use `curl` and `jq` for this check before and after deployment and after a rollback. In a [rolling deployment](deploy.md#deploy-a-packaged-release), send the linked return as soon as service is available. Then check one writer at a time. Each health request has two seconds and each MCP request has five. Each wait allows 30 seconds for attempts within a 90-second window. A call in progress and its cleanup can finish later.

**Save the host, run number and port before interpreting a timeout.** A missing join reply can mean the writer is still working. The join can commit after cleanup found the address vacant.

If the check prints `LEAVE_RUN`, wait for the original operation to settle. On the same host, replace the first `sh` below with the printed `AGENT_BUS_PORT=… LEAVE_RUN=… sh`. This only tries to leave the two test addresses with their original sessions. Repeat after settlement if the first cleanup ran early. If the outcome is still unclear, keep the run number for recovery. Never take over, substitute another session or repeat a publication.

The test runs the plugin's `agent-bus claude-wake` command with a synthetic Claude session. It checks that the writer sees the hook, that mail rings it for the expected address and that the receiver can read the exact published message. It does not exercise a signed-in Claude session.

```sh
sh <<'EOF'
port=${AGENT_BUS_PORT:-8096}
case "$port" in *[!0-9]*) echo "FAIL: expected a numeric port"; exit 1;; esac
url=http://127.0.0.1:$port/mcp
deadline=$(( $(date +%s) + 90 ))
run=${LEAVE_RUN-$(od -An -N 12 -tu4 /dev/urandom | tr -d ' \n')}
case "$run" in ''|*[!0-9]*) echo "FAIL: expected a numeric run"; exit 1;; esac
recv=deploy-check/r$run send=deploy-check/s$run
command -v jq >/dev/null || { echo "FAIL: jq required"; exit 1; }
ring=$(mktemp) || exit 1
trap 'rm -f "$ring"' EXIT
hook= sid= msg= problems= unknown= jr=0 js=0
echo "Run $run on port $port: $recv ($run-r), $send ($run-s)"
rpc() { curl -fs --max-time 5 -X POST "$url" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -H "mcp-session-id: $sid" -H "mcp-protocol-version: 2025-11-25" -d "$1"; }
call() {
  reply=$(rpc "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":$2}}") || return 1
  printf '%s\n' "$reply" | sed -n 's/^data: *//; /^ *{/p' |
    jq -ecs 'map(select(.jsonrpc == "2.0" and .id == 2)) | select(length == 1) | .[0].result | objects' 2>/dev/null
}
open_session() {
  headers=$(curl -fs --max-time 5 -D - -o /dev/null -X POST "$url" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"deploy-check","version":"1"}}}') || return 1
  sid=$(printf '%s\n' "$headers" | awk 'tolower($1)=="mcp-session-id:"{print $2}' | tr -d '\r')
  [ -n "$sid" ] && rpc '{"jsonrpc":"2.0","method":"notifications/initialized"}' >/dev/null
}
in_time() { [ "$(date +%s)" -lt "$deadline" ] || { msg="probe deadline reached"; return 1; }; }
until_ok() {
  reason=$1; shift; stop=$(( $(date +%s) + 30 ))
  while [ "$(date +%s)" -lt "$stop" ] && in_time; do
    "$@" && return 0
    [ -z "$msg" ] || return 1
    sleep 1
  done
  msg=$reason; return 1
}
healthy() { curl -fs --max-time 2 "http://127.0.0.1:$port/health" >/dev/null; }
join_once() { # ADDRESS ARGUMENTS
  answer=$(call bus_join "$2") || answer=
  state=$(printf '%s\n' "$answer" | jq -r --arg a "$1" '
    if .isError == false and .structuredContent.address == $a and (.structuredContent.cursor | type) == "number"
    then if .structuredContent.hooked == true then "hooked" else "joined" end
    elif .isError == true and (.content[0].text | startswith($a + " is held by another session ("))
    then "held"
    elif .isError == true and (.content[0].text | startswith($a + " changed while this call was deciding, so nothing was written."))
    then "conflict" else "unknown" end' 2>/dev/null)
  case "$state" in
    joined|hooked) return 0;;
    held) msg="$1 join refused: held by another session"
          if [ "$1" = "$recv" ]; then jr=0; else js=0; fi;;
    conflict) msg="$1 join refused: concurrent change";;
    *) unknown=$1; msg="$1 join outcome unknown";;
  esac
  return 1
}
hooked() { join_once "$recv" "$join" && [ "$state" = hooked ]; }
hook_ended() { ! kill -0 "$hook" 2>/dev/null; }
leave() { # ADDRESS SESSION
  answer=$(call bus_leave "{\"address\":\"$1\",\"session\":\"$2\"}") || return 1
  printf '%s\n' "$answer" | jq -er --arg a "$1" '
    if .isError == false and .structuredContent.address == $a then "Left " + $a
    elif .isError == true and .content[0].text == ($a + " has not joined the bus; join first.")
    then $a + " absent at this check only" else empty end' 2>/dev/null
}
body() {
  until_ok "serve does not answer on port $port" healthy || return 1
  open_session || { msg="no MCP session"; return 1; }
  join="{\"address\":\"$recv\",\"runtime\":\"claude\",\"session\":\"$run-r\",\"cwd\":\"/tmp\"}"
  jr=1
  join_once "$recv" "$join" || return 1
  echo "{\"session_id\":\"$run-r\"}" | agent-bus claude-wake >/dev/null 2>"$ring" &
  hook=$!
  until_ok "the hook never called serve (hooked stayed unset)" hooked || return 1
  in_time || return 1
  js=1
  join_once "$send" "{\"address\":\"$send\",\"runtime\":\"other\",\"session\":\"$run-s\",\"cwd\":\"/tmp\"}" || return 1
  in_time || return 1
  published=$(call bus_publish "{\"from\":\"$send\",\"session\":\"$run-s\",\"to\":[\"$recv\"],\"body\":\"deploy check\"}" |
    jq -ers 'select(length == 1) | .[0] | select(.isError == false) | .structuredContent.id | strings | select(length > 0)') ||
    { msg="publish unconfirmed, do not resend"; return 1; }
  until_ok "the hook did not wake" hook_ended || return 1
  wait "$hook"; code=$?; hook=
  [ "$code" -eq 2 ] && grep -Fq "\"$recv\"" "$ring" ||
    { msg="the hook did not ring for the receiver"; return 1; }
  in_time || return 1
  call bus_read "{\"address\":\"$recv\",\"session\":\"$run-r\"}" |
    jq -es --arg s "$send" --arg id "$published" 'length == 1 and (.[0] | .isError == false and
      any(.structuredContent.messages[]; .id == $id and .from == $s and .body == "deploy check"))' >/dev/null ||
    { msg="the message was not read"; return 1; }
}
cleanup() {
  if [ -n "$hook" ]; then
    kill "$hook" 2>/dev/null
    wait "$hook" 2>/dev/null
  fi
  if [ -n "${LEAVE_RUN:-}" ]; then
    open_session || problems=" no MCP session"
    if [ -z "$problems" ]; then jr=1 js=1; fi
  fi
  if [ $jr = 1 ]; then leave $recv $run-r || problems="$problems $recv"; fi
  if [ $js = 1 ]; then leave $send $run-s || problems="$problems $send"; fi
  if [ -n "$problems$unknown" ]; then
    [ -z "$problems" ] || echo "Leave unconfirmed:$problems"
    [ -z "$unknown" ] || echo "A late join of $unknown may still commit."
    echo "After settlement use this same block with: AGENT_BUS_PORT=$port LEAVE_RUN=$run sh"
  fi
}
status=PASS
if [ -z "${LEAVE_RUN:-}" ]; then body || status=FAIL; fi
cleanup
if [ $status = PASS ] && [ -z "$problems" ]; then
  if [ -n "${LEAVE_RUN:-}" ]; then echo "Leave check only. Repeat after any late join."; else echo PASS; fi
  exit 0
fi
echo "FAIL: ${msg:-cleanup incomplete}"; exit 1
EOF
```

A fresh run prints `PASS` and exits 0 after the hook wakes, the receiver reads the message and cleanup succeeds. A failed probe exits 1 even if cleanup succeeds. A leave-only run exits 0 for confirmed leaves or addresses absent at that check. Confirm both addresses are absent in `agent-bus peers` after settlement. A different holder or an unconfirmed leave requires operator review. *Rehearsed 2026-12-31* on a disposable writer with a real hook command. Tests covered normal delivery, lost sender and receiver replies, joins that committed after cleanup, an unconfirmed leave and a different owner who remained joined.

An earlier exercise observed a waiting hook reconnect six seconds after a restart. *Unverified* in a real Claude session. To check it, call `bus_join` again with that session’s address and session ID after the restart. Expect `hooked: true` within about ten seconds.

## If it fails

| Symptom | Action |
| --- | --- |
| A join or leave reply is missing | Reconcile the test addresses [with the original run](#check-the-bus-end-to-end). Check which operations completed before diagnosing a service failure. |
| Health, process identity, query tools or delivery fails | Keep the affected `serve` stopped if query guarding is uncertain; otherwise use the lane's complete approved rollback ([release](deploy-activate.md#release-rollback-and-partial-failure), [source step 8](deploy-activate.md#deploy-a-new-version)). Consult [operate](operate.md) and [recover](recover.md) for diagnosis. |
