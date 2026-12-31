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
function isolatedCli(url: URL) {
  return Effect.gen(function* () {
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.port).not.toBe("");
    const home = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "agent-bus-cli-"))),
      (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true }))
    );
    const dir = join(home, "no-store");
    const session = "cli-owner";
    const run = (
      args: string[],
      warning: string | RegExp = "",
      status = 0,
      stdin: Blob | "ignore" = "ignore"
    ) =>
      Effect.promise(async (signal) => {
        const child = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            join(import.meta.dir, "../apps/agent-bus/src/bin.ts"),
            ...args,
          ],
          {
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
          }
        );
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect({ code, stderr }).toEqual({
          code: status,
          stderr: typeof warning === "string" ? warning : expect.stringMatching(warning),
        });
        return stdout;
      });

    return { run, dir, session };
  });
}

export function cliProof(url: URL, ledger: Ledger["Service"], station?: string) {
  return Effect.gen(function* () {
    const { run, dir, session } = yield* isolatedCli(url);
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
    const send = (from: string) => [
      "publish",
      "--from",
      from,
      "--to",
      absent,
      "--body",
      "hello",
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
    if (station !== undefined) {
      // A fresh CLI process can recover the station-issued operation by its printed ID.
      const ordinary = send(address);
      const sent = yield* run(ordinary, warning(before + 2));
      const id = Schema.decodeUnknownSync(OperationId)(sent.trim());
      expect(sent).toBe(`${id}\n`);
      expect(id).not.toBe(operation);
      const repeated = "already sent: nothing was written\n" + warning(before + 3);
      expect(yield* run([...ordinary, "--operation", id], repeated)).toBe(sent);
      expect(yield* ledger.end).toBe(before + 3);
    }
    expect(existsSync(dir)).toBe(false);
  }).pipe(Effect.scoped);
}

/** A hook replaces the waiter for its own installation, even when session IDs coincide. */
export function stationWakeProof(url: URL, local: ModernHttp, ledger: Ledger["Service"]) {
  return Effect.gen(function* () {
    const station = modernHttp(url, "participant", {}, { name: "agent-bus", version: BUILD });
    const { run, dir } = yield* isolatedCli(url);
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
