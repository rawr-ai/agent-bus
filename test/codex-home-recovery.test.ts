import { expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Fiber } from "effect";
import {
  CodexError,
  type CodexTurn,
  type HomeActivity,
  SWITCH_PROOF_BYTES,
  type SwitchStore,
} from "../resources/native/contract.ts";
import { makeAdmission } from "../resources/native/providers/codex/admission.ts";
import {
  type HomeObservation,
  retireHome,
} from "../services/bus/src/service/modules/wake/model/policy";
import { residentSwitch } from "../services/bus/src/service/modules/wake/model/policy/switch.ts";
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

const settled = { adds: 0, removals: 0, resumes: 0, helpers: 0 };
const enrolled = {
  instanceId: "desk",
  oldGenerationId: "g1",
  aliases: ["alias"],
  home: "/fixture",
};
const holding = { ...key, action: "hold" };
const digest = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

// Keep the store across reconstructions. A fresh admission by itself must never
// dispose of a predecessor's open scope or uncertain dispatch.
function residentFixture() {
  const journal = new Map<string, string>();
  let proof: unknown;
  let valid = true;
  const store: SwitchStore = {
    installation,
    defaultHome: enrolled.home,
    enrollment: { version: 1, installation, homes: [enrolled] },
    current: () => valid,
    read: () => [...journal].map(([key, value]) => ({ key, value })),
    verified: () => proof,
    commit: (key, value) => journal.set(key, value),
  };
  const start = () => {
    const { control, handle } = residentSwitch(store);
    const activities: HomeActivity[] = [];
    let provider: ReturnType<typeof makeAdmission>;
    control.attach((activity) => {
      activities.push(activity);
      const gate = makeAdmission(activity);
      provider = gate;
      const denied = Effect.fail(new CodexError({ method: "fixture", message: "No native calls" }));
      return { admission: gate.admission, openQueue: denied, daemon: { borrow: () => denied } };
    });
    return {
      gate: () => control.current().admission,
      provider: () => provider,
      activity: () => activities.at(-1) as HomeActivity,
      act: (input: unknown) => run(handle(input)),
    };
  };
  return {
    store,
    start,
    journal,
    verify: (value: unknown) => {
      proof = value;
    },
    invalidate: () => {
      valid = false;
    },
  };
}

function accept(activity: HomeActivity, id: string) {
  const row = {
    threadId: "thread-" + id,
    clientUserMessageId: "client-" + id,
    queueId: "q-" + id,
    input: digest("nudge"),
  };
  expect(activity.reserve(row.threadId, row.clientUserMessageId, "nudge", [digest(id)])).toBe(true);
  activity.accepted(row.threadId, {
    id: row.queueId,
    clientUserMessageId: row.clientUserMessageId,
    text: "nudge",
    plainText: true,
  });
  return { ...row, itemId: "item-" + id, turnId: "turn-" + id, completedAt: 100 };
}

test("a dead writer cannot lose an in-flight helper, reservation or hold by reopening", async () => {
  const f = residentFixture();
  const a = f.start();
  expect(a.activity().enter()).toBe(true);
  expect(a.activity().reserve("thread", "client", "nudge", [digest("mail")])).toBe(true);
  expect(await a.act(holding)).toMatchObject({ phase: "draining", inventory: { unknownAdds: 1 } });
  const b = f.start();
  const snapshot = [...f.journal];
  expect(b.activity().enter()).toBe(false);
  expect(await b.act(status)).toMatchObject({ phase: "unknown", inventory: { unknownAdds: 1 } });
  expect(await b.act(holding)).not.toHaveProperty("receipt");
  expect([...f.journal]).toEqual(snapshot);
});

test("an unanswered native effect keeps the attempt unknown across restart", async () => {
  for (const method of ["adds", "removals", "resumes", "helpers"] as const) {
    const f = residentFixture();
    const w = f.start();
    expect(w.activity().enter()).toBe(true);
    if (method === "adds")
      expect(w.activity().reserve("t", "c", "nudge", [digest("m")])).toBe(true);
    w.activity().leave({ ...settled, [method]: 1 });
    expect(await w.act(holding)).toMatchObject({ phase: "unknown", unanswered: { [method]: 1 } });
    const b = f.start();
    expect(await b.act(holding)).toMatchObject({ phase: "unknown", unanswered: { [method]: 1 } });
    expect(b.gate()?.isClosed()).toBe(true);
  }
});

test("completion must settle the complete original inventory and cannot spend old coverage again", async () => {
  const f = residentFixture();
  const w = f.start();
  const old = w.activity();
  expect(old.enter()).toBe(true);
  const one = accept(old, "a");
  const two = accept(old, "b");
  old.listed?.(one.threadId, []);
  old.leave(settled);
  const held = await w.act({ ...holding, instanceId: "alias" });
  expect(held).toMatchObject({
    ...key,
    phase: "held",
    inventory: { acceptedPending: 1, unknownExecution: 1 },
  });
  if (!("receipt" in held)) throw Error("missing receipt");
  const releaseWithReceipt = { ...release, receipt: held.receipt };
  const proof = { version: 1, ...pair, installation, home: enrolled.home, receipt: held.receipt };
  const snapshot = [...f.journal];
  for (const completed of [
    [one],
    [one, one, two],
    [one, { ...two, queueId: "other" }],
    [one, { ...two, completedAt: 0 }],
  ]) {
    f.verify({ ...proof, completed });
    expect(await w.act(releaseWithReceipt)).toMatchObject({ phase: "unknown" });
    expect([...f.journal]).toEqual(snapshot);
  }
  f.verify({ ...proof, completed: [one, two] });
  expect(await w.act(releaseWithReceipt)).toMatchObject({ ...pair, phase: "released" });
  const fresh = w.activity();
  expect(fresh.enter()).toBe(true);
  expect(old.enter()).toBe(false);
  expect(fresh.reserve(one.threadId, "client-new", "nudge", [digest("a")])).toBe(false);
  const current = accept(fresh, "c");
  const kept = [...f.journal];
  expect(() => old.listed?.(current.threadId, [])).toThrow();
  expect(() => old.removed(current.threadId, current.queueId)).toThrow();
  expect([...f.journal]).toEqual(kept);
  fresh.leave(settled);
  const again = f.start();
  expect(await again.act({ ...next, action: "hold" })).toMatchObject({
    phase: "held",
    inventory: { acceptedPending: 1 },
  });
  expect(await again.act(status)).toMatchObject({ ...pair, phase: "released" });
  expect(await again.act(releaseWithReceipt)).toMatchObject({ phase: "unknown" });
  expect(again.activity().enter()).toBe(false);
});

test("a drained helper with conflicting terminal evidence stays unknown across restart", async () => {
  const f = residentFixture();
  const w = f.start();
  const gate = w.provider();
  await run(
    gate.use(
      Effect.gen(function* () {
        const row = accept(w.activity(), "lost");
        expect(gate.record((a) => a.listed?.(row.threadId, []))).toBe(true);
        const recorded = gate.record((a) =>
          a.observed?.(row.threadId, [
            {
              turnId: row.turnId,
              status: "completed",
              completedAt: row.completedAt,
              users: [
                {
                  itemId: row.itemId,
                  clientId: row.clientUserMessageId,
                  text: "changed",
                  plainText: true,
                },
              ],
            },
          ])
        );
        expect(recorded).toBe(false);
        expect(gate.admission.isDrained()).toBe(false);
        expect(yield* Effect.promise(() => w.act(holding))).toMatchObject({ phase: "draining" });
      })
    )
  );
  expect(gate.admission.isDrained()).toBe(true);
  const before = [...f.journal];
  expect(JSON.parse(f.journal.get(key.instanceId) ?? "null")).toMatchObject({ active: true });
  for (const writer of [w, f.start()]) {
    for (const request of [holding, status]) {
      const result = await writer.act(request);
      expect(result).toMatchObject({ phase: "unknown", inventory: { unknownExecution: 1 } });
      expect(result).not.toHaveProperty("receipt");
    }
    expect(writer.activity().enter()).toBe(false);
    expect([...f.journal]).toEqual(before);
  }
});

test("a queue conflict, wrong selector or missing enrollment cannot clear a switch", async () => {
  const f = residentFixture();
  const w = f.start();
  for (const instanceId of ["local", "all", "a".repeat(33), "absent", "../desk"]) {
    expect(await w.act({ ...holding, instanceId })).toMatchObject({ phase: "unknown" });
  }
  expect(f.journal.size).toBe(0);
  expect(w.activity().enter()).toBe(true);
  const row = accept(w.activity(), "x");
  const item = {
    id: row.queueId,
    clientUserMessageId: row.clientUserMessageId,
    text: "nudge",
    plainText: true,
  };
  expect(() => w.activity().listed?.(row.threadId, [item, item])).toThrow();
  expect(() => w.activity().listed?.(row.threadId, [{ ...item, text: "edited" }])).toThrow();
  f.invalidate();
  expect(w.activity().current()).toBe(false);
  expect(await w.act(holding)).toMatchObject({ phase: "unknown" });
  expect(() => f.start()).toThrow();
  const home = residentFixture().store;
  for (const other of [
    { ...enrolled, instanceId: "second", aliases: [] },
    { ...enrolled, instanceId: "other", home: "/other" },
  ]) {
    expect(() =>
      residentSwitch({
        ...home,
        enrollment: { version: 1, installation, homes: [enrolled, other] },
      })
    ).toThrow();
  }
});

test("an interrupted helper without a queue reservation is still outstanding after restart", async () => {
  const f = residentFixture();
  const first = f.start();
  expect(first.activity().enter()).toBe(true);
  const next = f.start();
  expect(next.activity().enter()).toBe(false);
  const result = await next.act(holding);
  expect(result).toMatchObject({
    phase: "unknown",
    inventory: { unknownAdds: 0, unprovenRoutes: null },
  });
  expect(result).not.toHaveProperty("receipt");
  expect(await f.start().act(status)).toEqual(result);
});

test("ordinary observation settles the original input once and frees its thread for new mail", async () => {
  const f = residentFixture();
  const a = f.start().activity();
  expect(a.enter()).toBe(true);
  const row = accept(a, "first");
  const user = {
    itemId: "live",
    clientId: row.clientUserMessageId,
    plainText: true,
    text: "nudge",
  };
  const live = { turnId: "turn", status: "inProgress", completedAt: null, users: [user] } as const;
  const done = {
    ...live,
    status: "completed",
    completedAt: 12,
    users: [{ ...user, itemId: "history" }],
  } as const;
  const observe = (turns: readonly CodexTurn[]) => a.observed?.(row.threadId, turns);
  a.listed?.(row.threadId, []);
  expect(a.needsHistory?.(row.threadId)).toBe(true);
  observe([live]);
  a.listed?.(row.threadId, []);
  expect(a.needsHistory?.(row.threadId)).toBe(true);
  for (const turns of [
    [done, live],
    [{ ...done, turnId: "other" }],
    [{ ...done, users: [{ ...user, text: "edit" }] }],
  ]) {
    expect(() => observe(turns)).toThrow();
  }
  for (const turns of [
    [],
    [{ ...live, status: "interrupted" as const }],
    [{ ...done, completedAt: null }],
  ]) {
    observe(turns);
    expect(a.reserve(row.threadId, "new", "nudge", [digest("next")])).toBe(false);
  }
  observe([done]);
  expect(a.needsHistory?.(row.threadId)).toBe(false);
  expect(a.covered?.([digest("first")])).toBe(true);
  expect(a.covered?.([digest("first"), digest("next")])).toBe(false);
  expect(a.reserve(row.threadId, "new", "nudge", [digest("first"), digest("next")])).toBe(true);
  a.accepted(row.threadId, {
    id: "next-queue",
    clientUserMessageId: "new",
    plainText: true,
    text: "nudge",
  });
  a.leave(settled);
  const w = f.start();
  expect(await w.act(holding)).toMatchObject({
    phase: "held",
    pending: [
      {
        threadId: row.threadId,
        queueId: "next-queue",
        clientUserMessageId: "new",
        input: digest("nudge"),
      },
    ],
  });
});

test("a full home can reconcile before exchange and can prove every outstanding item after restart", async () => {
  const f = residentFixture();
  const w = f.start();
  const a = w.activity();
  expect(a.enter()).toBe(true);
  const id = (part: string, index: number) => part + String(index).padStart(255, "0");
  const pending = [];
  for (let i = 0; i < 256; i++) {
    const threadId = id("t", i);
    const clientUserMessageId = id("c", i);
    const queueId = id("q", i);
    expect(a.reserve(threadId, clientUserMessageId, "input", [digest(String(i))])).toBe(true);
    if (i === 255) expect(a.reserve("excess", "client", "input", [digest("later")])).toBe(false);
    a.accepted(threadId, { id: queueId, clientUserMessageId, plainText: true, text: "input" });
    pending.push({ threadId, clientUserMessageId, queueId, input: digest("input") });
  }
  expect(a.reserve("excess", "client", "input", [digest("later")])).toBe(false);
  a.listed?.(id("t", 0), []);
  expect(a.needsHistory?.(id("t", 0))).toBe(true);
  a.observed?.(id("t", 0), [
    {
      turnId: "settled",
      completedAt: 1,
      status: "completed",
      users: [{ clientId: id("c", 0), itemId: "item", text: "input", plainText: true }],
    },
  ]);
  pending.shift();
  pending.push({
    threadId: id("t", 256),
    clientUserMessageId: id("c", 256),
    queueId: id("q", 256),
    input: digest("input"),
  });
  expect(a.reserve(id("t", 256), id("c", 256), "input", [digest("later")])).toBe(true);
  a.accepted(id("t", 256), {
    id: id("q", 256),
    clientUserMessageId: id("c", 256),
    text: "input",
    plainText: true,
  });
  a.listed?.(id("t", 1), []);
  a.leave(settled);
  const held = await w.act(holding);
  if (!("receipt" in held) || !("pending" in held)) throw new Error("missing receipt at capacity");
  expect(held).toMatchObject({
    phase: "held",
    inventory: { acceptedPending: 255, unknownExecution: 1 },
  });
  expect(held.pending).toEqual(pending);
  const b = f.start();
  expect(await b.act({ ...status, instanceId: "alias" })).toEqual(held);
  const completed = pending.map((r, i) => ({
    ...r,
    turnId: id("u", i),
    itemId: id("i", i),
    completedAt: Number.MAX_SAFE_INTEGER,
  }));
  const verification = {
    ...pair,
    version: 1,
    home: enrolled.home,
    installation,
    receipt: held.receipt,
    completed,
  };
  expect(Buffer.byteLength(JSON.stringify(verification))).toBeLessThanOrEqual(SWITCH_PROOF_BYTES);
  f.verify(verification);
  expect(await b.act({ ...release, receipt: held.receipt })).toMatchObject({
    ...pair,
    phase: "released",
  });
  expect(await f.start().act({ ...next, action: "hold" })).toMatchObject({
    phase: "held",
    pending: [],
  });
});

test(
  "process death while holding an active native scope cannot authorize a successor",
  () =>
    fixture(async (root) => {
      const control = join(root, "codex-switch");
      mkdirSync(control, { mode: 0o700 });
      mkdirSync(join(root, ".codex"), { mode: 0o700 });
      const home = realpathSync.native(join(root, ".codex"));
      writeFileSync(
        join(control, "enrollment.json"),
        JSON.stringify({ version: 1, installation, homes: [{ ...enrolled, home }] }),
        { mode: 0o600 }
      );
      const processes = ownership();
      const writer = (mode: string, input: object) =>
        processes.parent(
          Bun.spawn(
            [
              process.execPath,
              "--no-env-file",
              join(import.meta.dir, "codex-home-writer.ts"),
              root,
              mode,
              JSON.stringify(input),
            ],
            { env: { HOME: root, PATH: process.env.PATH }, stdout: "pipe", stderr: "inherit" }
          )
        );
      try {
        const dead = writer("open-scope", holding);
        await dead.exited;
        expect(dead.signalCode).toBe("SIGKILL");
        for (const input of [status, holding]) {
          const fresh = writer("recover-scope", input);
          const result = await new Response(fresh.stdout).json();
          expect(await fresh.exited).toBe(0);
          expect(result).toMatchObject({
            ...key,
            phase: "unknown",
            inventory: { unknownAdds: 0, unprovenRoutes: null },
          });
          expect(result).not.toHaveProperty("receipt");
        }
      } finally {
        await processes.stop();
      }
    }),
  15000
);

test("a held live turn can finish after restart only under its original turn ID", async () => {
  const f = residentFixture();
  const active = f.start();
  const a = active.activity();
  expect(a.enter()).toBe(true);
  const row = accept(a, "live");
  a.listed?.(row.threadId, []);
  a.observed?.(row.threadId, [
    {
      turnId: row.turnId,
      status: "inProgress",
      completedAt: null,
      users: [
        {
          itemId: "live-projection",
          clientId: row.clientUserMessageId,
          text: "nudge",
          plainText: true,
        },
      ],
    },
  ]);
  expect(await active.act(holding)).toMatchObject({ phase: "draining" });
  a.leave(settled);
  expect(await active.act(status)).toMatchObject({ phase: "draining" });
  const held = await active.act(holding);
  if (!("receipt" in held)) throw Error("expected held receipt");
  const fresh = f.start();
  expect(await fresh.act(status)).toEqual(held);
  const proof = { ...pair, version: 1, home: enrolled.home, installation, receipt: held.receipt };
  const command = { ...release, receipt: held.receipt };
  f.verify({ ...proof, completed: [{ ...row, turnId: "different-turn" }] });
  expect(await fresh.act(command)).toMatchObject({ phase: "unknown" });
  expect(await fresh.act(status)).toEqual(held);
  f.verify({ ...proof, completed: [row] });
  expect(await fresh.act(command)).toMatchObject({ ...pair, phase: "released" });
  expect(await f.start().act(status)).toMatchObject({ ...pair, phase: "released" });
});
