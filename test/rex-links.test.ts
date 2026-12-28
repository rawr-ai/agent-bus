import { expect, test } from "bun:test";
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LedgerError } from "@agent-bus/protocol/errors";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem, Layer } from "effect";
import { InstallationError, type ServeBinding } from "../resources/installation/contract.ts";
import { recordsAt } from "../resources/installation/providers/files/index.ts";
import { databaseAt } from "../resources/installation/providers/sqlite/index.ts";
import type { RexObserver } from "../resources/native/contract.ts";
import { type InstallationHistory, InstallationReader } from "../resources/store/contract.ts";
import { createClient } from "../services/installation/src/client.ts";
import { ownership } from "./processes.ts";
import { spawnSupervised } from "./supervised.ts";

const socket = "/fixture/rex.sock";
const endpoint = { socket, executable: "/fixture/bin/rex", host: "fixture-host" };
const request = () => ({
  operation: Bun.randomUUIDv7(),
  topic: "Review",
  session: `session:${crypto.randomUUID()}`,
});
const refused = (result: Promise<unknown>, code = "InstallationError") =>
  expect(result).rejects.toMatchObject({ defined: true, code });

async function setup(dir: string) {
  const fs = await Effect.runPromise(
    FileSystem.FileSystem.pipe(Effect.provide(BunFileSystem.layer))
  );
  const files = recordsAt(dir, fs);
  const target = { url: "http://127.0.0.1:9", ledger: "fixture:main" };
  const binding: ServeBinding = {
    version: 1,
    installation: crypto.randomUUID(),
    ...target,
    incarnation: "babc",
    era: 1,
    anchor: { head: 1, commit: "babc" },
  };
  const save = (current: ServeBinding) => {
    writeFileSync(join(dir, "installation-id"), current.installation + "\n", { mode: 0o600 });
    writeFileSync(join(dir, ".serve-binding-v1"), JSON.stringify(current), { mode: 0o600 });
  };
  save(binding);
  const control: {
    offline: boolean;
    changed: boolean;
    instance: string | undefined;
    duringObservation?: () => Promise<void>;
  } = { offline: false, changed: false, instance: "first" };
  const calls = { opens: 0, observations: 0 };
  const history: InstallationHistory = {
    selected: Effect.gen(function* () {
      const installation = yield* files.identity;
      if (!installation) return yield* Effect.die("missing fixture identity");
      return {
        installation,
        target,
        unchanged: Effect.suspend(() =>
          control.changed
            ? Effect.fail(new LedgerError({ message: "configuration changed" }))
            : Effect.void
        ),
        existing: Layer.effect(
          InstallationReader,
          Effect.gen(function* () {
            calls.opens++;
            if (control.offline) return yield* new LedgerError({ message: "fixture offline" });
            return {
              instance: "babc",
              pin: Effect.succeed({ incarnation: "babc", head: 3 }),
              ownershipEraAt: () => Effect.succeed(1),
              sourceCommitAt: () => Effect.succeed("babc"),
            };
          })
        ),
      };
    }),
  };
  const rex: RexObserver = {
    identify: (chosen) => Effect.succeed(chosen === socket ? endpoint : undefined),
    observe: (selected, session) =>
      Effect.promise(async () => {
        calls.observations++;
        expect(selected).toEqual(endpoint);
        expect(session).toMatch(/^session:/);
        const instance = control.instance;
        const pause = control.duringObservation;
        delete control.duringObservation;
        await pause?.();
        return instance;
      }),
  };
  const client = () =>
    createClient({ deps: { files, history, rex, database: databaseAt(dir) } }).rex;
  return { client, control, calls, binding, save, dir, file: join(dir, "rex", "links.sqlite") };
}

async function fixture(use: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "bus-rex-"));
  try {
    await use(await setup(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("Rex replay and exact retirement use the saved pair even when both providers are offline", () =>
  fixture(async ({ client, control, calls }) => {
    const api = client();
    const pair = request();
    const key = { operation: pair.operation };
    await api.enroll({ socket });
    expect(await api.link({ ...pair, topic: " #Review " })).toEqual({
      ...pair,
      state: "current",
      history: "verified",
      availability: "observed",
    });
    control.instance = "restarted";
    control.offline = true;
    const before = { ...calls };
    const reopened = client();
    await refused(reopened.link({ ...pair, topic: "review" }));
    await refused(reopened.link({ ...pair, session: request().session }));
    expect(await reopened.link(pair)).toEqual({
      ...pair,
      state: "current",
      history: "recorded-only",
      availability: "unverified",
    });
    expect(calls).toEqual(before);
    expect(await reopened.inspect({ session: pair.session })).toEqual({
      ...pair,
      state: "current",
      history: "recorded-only",
      availability: "unverified",
    });
    expect(calls.observations).toBeGreaterThan(before.observations);
    const offline = { ...calls };
    control.instance = undefined;
    const retired = { ...pair, state: "retired", history: "recorded-only" } as const;
    expect(await reopened.retire(key)).toEqual(retired);
    expect(await reopened.link(pair)).toEqual(retired);
    expect(await reopened.inspect(key)).toEqual(retired);
    expect(await reopened.inspect({ topic: pair.topic })).toEqual({
      state: "absent",
      history: "recorded-only",
    });
    expect(calls).toEqual(offline);
    expect(calls.opens).toBe(before.opens);
    await refused(reopened.link(request()), "LedgerError");
    expect(calls.observations).toBe(offline.observations);
  }));

test("both Rex keys stay claimed across a restart and a late inspection cannot return a replaced pair", () =>
  fixture(async ({ client, control }) => {
    const api = client();
    const other = client();
    const pair = request();
    const next = request();
    const key = { operation: pair.operation };
    await api.enroll({ socket });
    // Another invocation wins the topic while this one is observing Rex.
    control.duringObservation = async () => {
      await other.link(pair);
    };
    await refused(api.link(next));
    control.instance = "restarted";
    await refused(api.link({ ...request(), topic: "Other", session: pair.session }));
    await refused(api.link(next));
    control.duringObservation = async () => {
      await other.retire(key);
      await other.link(next);
    };
    await refused(api.inspect({ topic: pair.topic }));
    expect(await api.retire(key)).toMatchObject({ ...pair, state: "retired" });
    expect(await api.inspect({ topic: "#Review" })).toEqual({
      ...next,
      state: "current",
      availability: "observed",
      history: "recorded-only",
    });
  }));

test("drift in the selected configuration or saved binding during Rex observation refuses the link", () =>
  fixture(async ({ client, control, binding, save }) => {
    const api = client();
    const pair = request();
    await api.enroll({ socket });
    control.instance = undefined;
    await refused(api.link(pair));
    control.instance = "back";
    control.duringObservation = async () => {
      control.changed = true;
    };
    await refused(api.link(pair), "LedgerError");
    control.changed = false;
    control.duringObservation = async () =>
      save({ ...binding, anchor: { head: 2, commit: "bdef" } });
    await refused(api.link(pair), "LedgerError");
    save(binding);
    expect(await api.inspect({ operation: pair.operation })).toEqual({
      state: "absent",
      history: "recorded-only",
    });
    expect(await api.link({ ...pair, operation: Bun.randomUUIDv7() })).toMatchObject({
      state: "current",
    });
  }));

test("neither a foreign installation nor another incarnation may inspect or retire local Rex claims", () =>
  fixture(async ({ client, binding, save, calls }) => {
    const api = client();
    const pair = request();
    const key = { operation: pair.operation };
    await api.enroll({ socket });
    await api.link(pair);
    const before = { ...calls };
    for (const foreign of [
      { ...binding, installation: crypto.randomUUID() },
      { ...binding, incarnation: "bdef", anchor: { head: 1, commit: "bdef" } },
    ]) {
      save(foreign);
      await refused(client().inspect(key));
      await refused(client().retire(key));
    }
    expect(calls).toEqual(before);
    save(binding);
    expect(await client().inspect(key)).toMatchObject({ ...pair, state: "current" });
  }));

test("missing, replaced or damaged Rex storage cannot pass as an empty enrollment", () =>
  fixture(async ({ client, file }) => {
    const api = client();
    const query = { topic: "Review" };
    await refused(api.inspect(query));
    await refused(api.enroll({ socket: "/fixture/missing.sock" }));
    expect(existsSync(file)).toBe(false);
    expect(await api.enroll({ socket })).toEqual({ state: "enrolled", history: "verified" });
    expect(await api.inspect(query)).toEqual({ state: "absent", history: "recorded-only" });
    const original = file + ".original";
    renameSync(file, original);
    await refused(api.inspect(query));
    await refused(api.enroll({ socket }));
    expect(existsSync(file)).toBe(false);
    copyFileSync(original, file);
    await refused(api.inspect(query));
    renameSync(original, file);
    expect(await api.inspect(query)).toMatchObject({ state: "absent" });
    writeFileSync(file, "invalid database");
    await refused(api.inspect(query));
    await refused(api.link(request()));
  }));

// A large uncommitted value forces dirty pages out of a tiny cache without a timing race.
const crashWriter = `
  import { Database } from "bun:sqlite";
  const db = new Database("links.sqlite", { create: false, readwrite: true });
  db.run("PRAGMA cache_size=3; PRAGMA cache_spill=ON; BEGIN EXCLUSIVE");
  const result = db.run(
    "UPDATE links SET retired=1, instance=hex(zeroblob(262144)) WHERE operation=?",
    [process.env.OP]
  );
  if (result.changes !== 1 || !db.inTransaction) throw Error("expected an uncommitted link");
  process.kill(process.pid, "SIGKILL");
`;

test(
  "the first Rex inspection rolls back a killed writer without granting application writes",
  () =>
    fixture(async ({ client, file, dir }) => {
      const api = client();
      const pair = request();
      await api.enroll({ socket });
      await api.link(pair);
      const before = readFileSync(file);
      const cwd = dirname(file);
      const owned = ownership();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const writer = owned.supervisor(
          spawnSupervised(
            [process.execPath, "--no-env-file", "--config=/dev/null", "-e", crashWriter],
            { cwd, env: { HOME: cwd, TMPDIR: cwd, OP: pair.operation }, stdout: "ignore" }
          )
        );
        let timedOut = false;
        timer = setTimeout(() => {
          timedOut = true;
          writer.kill("SIGTERM");
        }, 3000);
        expect(await writer.exited).toBe(137);
        expect(timedOut).toBe(false);
      } finally {
        clearTimeout(timer);
        await owned.stop();
      }
      expect(readFileSync(file).equals(before)).toBe(false);
      expect(existsSync(file + "-journal")).toBe(true);
      expect(await client().inspect({ topic: pair.topic })).toEqual({
        ...pair,
        state: "current",
        history: "recorded-only",
        availability: "observed",
      });
      expect(existsSync(file + "-journal")).toBe(false);
      await Effect.runPromise(
        databaseAt(dir).transact("read", (tx) => {
          expect(() => tx.run("DELETE FROM links")).toThrow(InstallationError);
          expect(() => tx.all("DELETE FROM links RETURNING *")).toThrow(InstallationError);
          expect(() => tx.all("PRAGMA query_only=OFF")).toThrow(InstallationError);
          expect(tx.all("SELECT query_only FROM pragma_query_only")).toEqual([{ query_only: 1 }]);
        })
      );
      expect(readFileSync(file).equals(before)).toBe(true);
    }),
  10000
);
