import { expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Fiber } from "effect";
import { makeAdmission } from "../resources/native/providers/codex/admission.ts";
import {
  type HomeObservation,
  retireHome,
} from "../services/bus/src/service/modules/wake/model/policy";
import { installation, openWriter } from "./codex-home-writer.ts";
import { ownership } from "./processes.ts";

const key = { instanceId: "desk", oldGenerationId: "g1", attemptId: "one" };
const next = { ...key, oldGenerationId: "g2", attemptId: "two" };
const pair = { ...key, replacementGenerationId: "g2" };
const clear = {
  acceptedPending: 0,
  unknownAdds: 0,
  activeExecution: 0,
  unknownExecution: 0,
  unprovenRoutes: 0,
};
const closed = {
  ...key,
  installation,
  intent: "close",
  priorWorkSettled: true,
  inventory: clear,
} as const;
const bound = { ...closed, ...pair, intent: "bind" } as const;
const released = { ...bound, intent: "release" } as const;
const close = { ...key, action: "close" } as const;
const bind = { ...pair, action: "bind" } as const;
const release = { ...pair, action: "release" } as const;
const status = { ...key, action: "status" } as const;
const run = Effect.runPromise;
const refused = async <A, E>(work: Effect.Effect<A, E>) => {
  const r = await run(Effect.result(work));
  expect(r._tag === "Failure" && r.failure).toMatchObject({ _tag: "RecoveryRefused" });
};
const fixture = async (check: (root: string) => Promise<void>) => {
  const root = mkdtempSync(join(tmpdir(), "bus-home-"));
  try {
    writeFileSync(join(root, "installation-id"), installation, { mode: 0o600 });
    await check(root);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
};
const snapshot = (root: string) =>
  readdirSync(root)
    .sort()
    .map((file) => {
      const path = join(root, file);
      const { ino, mode } = lstatSync(path);
      return { file, ino, mode: mode & 0o777, bytes: readFileSync(path, "utf8") };
    });

test(
  "each lost decision reply recovers by status, with original receipts and no second publication",
  () =>
    fixture(async (root) => {
      const processes = ownership();
      try {
        for (const [proof, request, expected] of [
          [closed, close, { ...key, phase: "closed" }],
          [bound, bind, { ...key, phase: "bound", replacementGenerationId: "g2" }],
          [released, release, { ...key, phase: "released", replacementGenerationId: "g2" }],
        ] as const) {
          const child = processes.parent(
            Bun.spawn(
              [
                process.execPath,
                "--no-env-file",
                join(import.meta.dir, "codex-home-writer.ts"),
                root,
                JSON.stringify(proof),
                JSON.stringify(request),
              ],
              {
                env: { HOME: tmpdir(), PATH: process.env.PATH },
                stdout: "ignore",
                stderr: "inherit",
              }
            )
          );
          await child.exited;
          expect(child.signalCode).toBe("SIGKILL");
          const before = snapshot(root);
          expect(before).toContainEqual(
            expect.objectContaining({
              file: ".home-v1.desk.g1." + expected.phase,
              mode: 0o600,
              bytes: JSON.stringify({ version: 1, installation, ...expected }),
            })
          );
          // A new provider has no local activity. That cannot settle the prior writer.
          const { decide, gate } = await openWriter(root, "g1", () => ({
            ...proof,
            priorWorkSettled: false,
          }));
          let sent = 0;
          expect((await run(Effect.result(gate.use(Effect.sync(() => ++sent)))))._tag).toBe(
            "Failure"
          );
          expect(sent).toBe(0);
          expect(await run(decide(status))).toEqual({ ...expected, current: true });
          expect(await run(decide(request))).toEqual(expected);
          expect(snapshot(root)).toEqual(before);
        }
      } finally {
        await processes.stop();
      }
    }),
  15000
);

test("inventory is sampled at each decision, including after local cleanup", () =>
  fixture(async (root) => {
    const { files } = await openWriter(root, "g1", () => undefined);
    const gate = makeAdmission();
    let authority: HomeObservation = closed;
    const entered = Deferred.makeUnsafe<void>();
    const leave = Deferred.makeUnsafe<void>();
    await run(
      Effect.gen(function* () {
        const active = yield* Effect.forkChild(
          gate.use(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(leave))))
        );
        yield* Deferred.await(entered);
        const decide = yield* retireHome(
          files,
          { ...key, installation, admission: gate.admission },
          (use) => {
            const sampled = authority;
            if (sampled !== bound || gate.admission.isDrained()) return use(sampled);
            // The last lease settles after the witness sampled zero but before the decision.
            return Deferred.succeed(leave, undefined).pipe(
              Effect.andThen(Fiber.join(active).pipe(Effect.orDie)),
              Effect.andThen(use(sampled))
            );
          }
        );
        yield* decide(close);
        expect((yield* decide(status)).phase).toBe("closed");
        authority = bound;
        expect((yield* Effect.result(decide(bind)))._tag).toBe("Failure");
        expect(gate.admission.isDrained()).toBe(true);
        const read = decide(status);
        expect(yield* read).toEqual({ ...key, phase: "drained", current: true, inventory: clear });
        const request = decide(bind);
        for (const name of Object.keys(clear)) {
          authority = { ...bound, inventory: { ...clear, [name]: 1 } };
          expect(yield* read).toMatchObject({ inventory: { [name]: 1 } });
          expect((yield* Effect.result(request))._tag).toBe("Failure");
        }
        authority = { ...bound, inventory: null };
        expect(yield* read).toMatchObject({
          inventory: { unknownAdds: null, unknownExecution: null },
        });
        expect((yield* Effect.result(request))._tag).toBe("Failure");
        authority = bound;
        yield* request;
        authority = { ...released, inventory: { ...clear, activeExecution: 1 } };
        expect((yield* Effect.result(decide(release)))._tag).toBe("Failure");
      })
    );
  }));

test("a successor hold overrides stale proof and old commands cannot reopen it", () =>
  fixture(async (root) => {
    let authority: HomeObservation = closed;
    const old = await openWriter(root, "g1", () => authority);
    await run(old.decide(close));
    authority = bound;
    await run(old.decide(bind));
    authority = released;
    await run(old.decide(release));
    const successor = { ...closed, ...next, inventory: { ...clear, unknownAdds: 1 } };
    const { decide, gate } = await openWriter(root, "g2", () => successor);
    await run(decide({ ...next, action: "close" }));
    const before = snapshot(root);
    await refused(old.decide(status));
    expect(await run(decide(status))).toEqual({ ...pair, phase: "released", current: false });
    expect(await run(decide({ ...next, action: "status" }))).toMatchObject({
      current: true,
      inventory: { unknownAdds: 1 },
    });
    expect(await run(decide(release))).toEqual({ ...pair, phase: "released" });
    await refused(decide({ ...release, replacementGenerationId: "g3" }));
    await refused(decide({ ...close, attemptId: "other" }));
    expect(gate.admission.isClosed()).toBe(true);
    expect(snapshot(root)).toEqual(before);
  }));

test("missing authority, conflicting tuples and damaged history refuse without bootstrapping", () =>
  fixture(async (root) => {
    let proof: HomeObservation | undefined;
    const { decide, files, gate } = await openWriter(root, "g1", () => proof);
    const empty = snapshot(root);
    await refused(decide(close));
    proof = closed;
    await refused(decide(status));
    await refused(decide({ ...close, oldGenerationId: "../other" }));
    await refused(decide({ ...close, instanceId: "other" }));
    await refused(decide({ ...close, attemptId: "other" }));
    proof = { ...closed, installation: "another" };
    await refused(decide(close));
    proof = bound;
    await refused(decide(bind));
    expect(snapshot(root)).toEqual(empty);
    proof = closed;
    await run(decide(close));
    proof = released;
    await refused(decide(release));
    proof = bound;
    await refused(decide({ ...bind, replacementGenerationId: "g3" }));
    await run(decide(bind));
    proof = released;
    await run(decide(release));
    const path = join(root, ".home-v1.desk.g1.bound");
    const bytes = readFileSync(path, "utf8");
    await expect(run(files.publishHome({ ...key, phase: "bound" }, "other"))).rejects.toThrow();
    expect(readFileSync(path, "utf8")).toBe(bytes);
    chmodSync(path, 0o644);
    await refused(decide(status));
    chmodSync(path, 0o600);
    writeFileSync(path, bytes.replace("g2", "g3"));
    await refused(decide(status));
    rmSync(path);
    await refused(decide(status));
    expect(gate.admission.isClosed()).toBe(true);
  }));
