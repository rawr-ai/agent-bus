import { expect } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReadResult } from "@agent-bus/protocol/mailbox";
import { OperationId } from "@agent-bus/protocol/orientation";
import { BUILD } from "@agent-bus/protocol/version";
import type { Ledger } from "@agent-bus/store/contract";
import { Effect, Fiber, Schema } from "effect";
import { formatWake } from "../apps/agent-bus/src/claude.ts";
import { type ModernHttp, modernHttp } from "../scripts/private-modern-http.ts";

/** Run the participant commands in fresh processes with only the fixture writer available. */
function isolatedCli(url: URL, executable = join(import.meta.dir, "../apps/agent-bus/src/bin.ts")) {
  return Effect.gen(function* () {
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.port).not.toBe("");
    const home = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "agent-bus-cli-"))),
      (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true }))
    );
    const dir = join(home, "no-store");
    const session = "cli-owner";
    const invoke = (args: string[], stdin: Blob | "ignore" = "ignore") =>
      Effect.promise(async (signal) => {
        const child = Bun.spawn([process.execPath, "--no-env-file", executable, ...args], {
          cwd: home,
          env: {
            HOME: home,
            PATH: "/usr/bin:/bin",
            AGENT_BUS_DIR: dir,
            AGENT_BUS_PORT: url.port,
            AGENT_BUS_SESSION: session,
            CLAUDE_CODE_SESSION_ID: "unrelated-claude",
            CODEX_THREAD_ID: "unrelated-codex",
          },
          stdin,
          stdout: "pipe",
          stderr: "pipe",
          timeout: 5000,
          killSignal: "SIGKILL",
          signal,
        });
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        return { code, stdout, stderr };
      });
    const run = (
      args: string[],
      warning: string | RegExp = "",
      status = 0,
      stdin: Blob | "ignore" = "ignore"
    ) =>
      Effect.map(invoke(args, stdin), ({ code, stdout, stderr }) => {
        expect({ code, stderr }).toEqual({
          code: status,
          stderr: typeof warning === "string" ? warning : expect.stringMatching(warning),
        });
        return stdout;
      });

    return { invoke, run, dir, session };
  });
}

// Lose the completed reply on the CLI side of either endpoint. Count requests
// independently of appends so even an automatic, deduplicated retry fails.
function losePublishReply(url: URL) {
  const args = Schema.Struct({ operation: Schema.optionalKey(Schema.String) });
  const decode = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ params: Schema.Struct({ arguments: args }) }))
  );
  const attempts: Array<string | undefined> = [];
  let dropped: unknown;
  const relay = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.text();
      const publish = request.headers.get("mcp-name") === "bus_publish";
      if (publish) attempts.push(decode(body).params.arguments.operation);
      const headers = new Headers(request.headers);
      headers.set("host", url.host);
      headers.delete("content-length");
      const reply = await fetch(url, { method: request.method, headers, body });
      if (publish && attempts.length === 1) {
        dropped = await reply.json();
        return new Response(null, { status: 504 });
      }
      return reply;
    },
  });
  return { relay, attempts, dropped: () => dropped };
}

export function cliProof(
  url: URL,
  ledger: Ledger["Service"],
  station?: string,
  executable?: string
) {
  return Effect.gen(function* () {
    const { run, dir, session } = yield* isolatedCli(url, executable);
    const before = yield* ledger.end;
    const address = "fixture/cli";
    const associations = '[{"directory":"project","concerns":["delivery"]}]';
    const joined = yield* run([
      "join",
      "--address",
      address,
      "--runtime",
      "other",
      "--topics",
      "#alpha",
      "--associations",
      associations,
      "--orient",
    ]);
    const [summary, ...orientation] = joined.split("\n");
    expect(summary).toBe(`joined as ${address}; topics: ["alpha"]; associations: ${associations}`);
    const handoff = { status: "COMPLETE", programme: { body: "Fixture handoff" } };
    expect(JSON.parse(orientation.join("\n"))).toMatchObject(handoff);

    const peers = yield* run(["peers"]);
    expect(peers).toMatch(/^fixture\/cli \(other\).* #alpha$/m);
    expect(peers).not.toContain(session);
    const selected = yield* run(["orient", "--directory", "project", "--concern", "delivery"]);
    expect(JSON.parse(selected)).toMatchObject({
      ...handoff,
      selection: { directory: "project" },
      concern: { id: "delivery", state: "REGISTERED" },
    });
    expect(yield* ledger.end).toBe(before + 1);

    // Omit runtime and session so publish has to discover the address's runtime first.
    const absent = "fixture/absent";
    const operation = Bun.randomUUIDv7();
    const issueRef = { namespace: "linear/workspace", id: "BUS-5" };
    const prRef = {
      namespace: "github/github.com/org/repo",
      id: "5",
      url: "https://github.com/org/repo/pull/5",
    };
    const send = (from: string, body = "hello") => [
      "publish",
      "--from",
      from,
      "--to",
      absent,
      "--body",
      body,
      "--issue-ref",
      JSON.stringify(issueRef),
      "--pr-ref",
      JSON.stringify(prRef),
    ];
    const keyed = [...send(address), "--operation", operation];
    if (station !== undefined) {
      expect(
        (yield* ledger.presenceAt()).entries.find((entry) => entry.from === address)?.presence
          ?.installation
      ).toBe(station);
    }
    const warning = (t: number) => `${absent}: not-joined at t=${t}\n`;
    expect(yield* run(keyed, warning(before + 1))).toBe(`${operation}\n`);
    expect(yield* ledger.end).toBe(before + 2);
    const replay = "already sent: nothing was written\n" + warning(before + 2);
    expect(yield* run(keyed, replay)).toBe(`${operation}\n`);
    const refusal = `${absent} has not joined the bus; join first, or pass --runtime.\n`;
    expect(yield* run(send(absent), refusal, 1)).toBe("");
    const persisted = yield* ledger.read(before);
    if (station !== undefined)
      for (const { message } of persisted.entries) expect(message).not.toHaveProperty("origin");
    expect(persisted).toMatchObject({
      next: before + 2,
      entries: [
        { message: { from: address, presence: { session, runtime: "other" } } },
        { message: { id: operation, from: address, to: [absent], body: "hello", issueRef, prRef } },
      ],
    });
    const { relay, attempts, dropped } = yield* Effect.acquireRelease(
      Effect.sync(() => losePublishReply(url)),
      ({ relay }) => Effect.promise(() => relay.stop(true))
    );
    const caller = yield* isolatedCli(relay.url, executable);
    const ordinary = send(address, "recover me");
    const lost = yield* caller.invoke(ordinary);
    expect(lost).toMatchObject({ code: 1, stdout: "" });
    const match = /--operation\s+([0-9a-f-]+)\b/.exec(lost.stderr);
    if (!match) throw new Error("The CLI omitted --operation after losing the publish reply");
    const id = Schema.decodeUnknownSync(OperationId)(match[1]);
    expect(id).not.toBe(operation);
    expect(attempts).toEqual([id]);
    expect(dropped()).toMatchObject({ result: { structuredContent: { id } } });
    const committed = yield* ledger.read(before + 2);
    expect(committed).toMatchObject({
      next: before + 3,
      entries: [
        { message: { id, from: address, to: [absent], body: "recover me", issueRef, prRef } },
      ],
    });
    const repeated = "already sent: nothing was written\n" + warning(before + 3);
    expect(yield* caller.run([...ordinary, "--operation", id], repeated)).toBe(`${id}\n`);
    expect(attempts).toEqual([id, id]);
    expect(yield* ledger.end).toBe(before + 3);
    const changed = [...send(address, "different"), "--operation", id];
    expect(yield* caller.run(changed, /already names another entry/, 1)).toBe("");
    expect(attempts).toEqual([id, id, id]);
    expect(yield* ledger.read(before + 2)).toEqual(committed);
    expect(existsSync(caller.dir)).toBe(false);
    expect(existsSync(dir)).toBe(false);
  }).pipe(Effect.scoped);
}

/** A hook replaces the waiter for its own installation, even when session IDs coincide. */
export function stationWakeProof(
  url: URL,
  local: ModernHttp,
  ledger: Ledger["Service"],
  executable: string
) {
  return Effect.gen(function* () {
    const station = modernHttp(url, "participant", {}, { name: "agent-bus", version: BUILD });
    const { run, dir } = yield* isolatedCli(url, executable);
    const session = Bun.randomUUIDv7();
    const address = "claude/station";
    const sibling = "claude/resident";
    const call = (client: ModernHttp, name: string, args: object) =>
      Effect.promise(async () => {
        const result = await client.callTool({ name, arguments: args });
        if (result.isError || !result.structuredContent) throw new Error(`${name} did not succeed`);
        return result.structuredContent;
      });
    const arm = (client: ModernHttp, address: string) =>
      Effect.gen(function* () {
        const join = { address, session, runtime: "claude", cwd: "/fixture" };
        const joined = yield* call(client, "bus_join", join);
        expect(joined).toMatchObject({ address });
        expect(joined).not.toHaveProperty("hooked");
        const waiter = yield* call(client, "bus_wake", { session }).pipe(Effect.forkChild);
        // The competing join observes the wait count without changing the holding.
        const deadline = Date.now() + 2_000;
        while (Date.now() < deadline) {
          if (waiter.pollUnsafe()) throw new Error(`Wake ended before ${address} was waiting`);
          const refused = yield* Effect.promise(() =>
            client.callTool({ name: "bus_join", arguments: { ...join, session: "other" } })
          );
          expect(refused.isError).toBe(true);
          const first = refused.content[0];
          if (first?.type === "text" && first.text.includes("a wait open now")) return waiter;
          yield* Effect.sleep("20 millis");
        }
        throw new Error(`No active wake observed for ${address}`);
      });
    const older = yield* arm(station, address);
    const resident = yield* arm(local, sibling);
    expect(older.pollUnsafe()).toBeUndefined();

    const input = new Blob([JSON.stringify({ session_id: session, hook_event_name: "Stop" })]);
    const hint = `${formatWake(address)}\n`;
    const hook = yield* run(["claude-wake"], hint, 2, input).pipe(Effect.forkChild);
    expect(yield* Fiber.join(older)).toEqual({ addresses: [], owns: true, superseded: true });

    const before = yield* ledger.end;
    const body = "Private mail stays out of the hook";
    const sent = yield* call(local, "bus_publish", { from: sibling, session, to: [address], body });
    expect(yield* Fiber.join(hook)).toBe("");
    expect(existsSync(dir)).toBe(false);
    expect(yield* ledger.end).toBe(before + 1);
    expect(resident.pollUnsafe()).toBeUndefined();

    const read = (readId?: string) =>
      call(station, "bus_read", { address, session, readId }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ReadResult))
      );
    const batch = yield* read();
    expect(batch.messages).toMatchObject([{ id: sent.id, body }]);
    if (!batch.receipt) throw new Error("Missing Claude read receipt");
    expect(batch.receipt.replayed).toBe(false);
    const replay = yield* read(batch.receipt.readId);
    expect(replay.messages).toEqual(batch.messages);
    expect(replay.receipt).toEqual({ ...batch.receipt, replayed: true });
    expect(yield* ledger.end).toBe(before + 2);

    yield* call(station, "bus_publish", { from: address, session, to: [sibling], body: "sibling" });
    expect(yield* Fiber.join(resident)).toEqual({
      addresses: [sibling],
      owns: true,
      superseded: false,
    });
  }).pipe(Effect.timeout("8 seconds"), Effect.scoped);
}
