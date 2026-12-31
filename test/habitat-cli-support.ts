import { expect } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperationId } from "@agent-bus/protocol/orientation";
import type { Ledger } from "@agent-bus/store/contract";
import { Effect, Schema } from "effect";

/** Run the participant commands in fresh processes with only the fixture writer available. */
export function cliProof(url: URL, ledger: Ledger["Service"], station?: string) {
  return Effect.gen(function* () {
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.port).not.toBe("");
    const home = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "agent-bus-cli-"))),
      (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true }))
    );
    const dir = join(home, "no-store");
    const session = "cli-owner";
    const run = (args: string[], warning: string | RegExp = "", status = 0) =>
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
            stdin: "ignore",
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
