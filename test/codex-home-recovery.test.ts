import { expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type DispatchKey, MAX_DISPATCH_BYTES } from "@agent-bus/protocol/wake";
import { Deferred, Duration, Effect, Fiber, Logger } from "effect";
import {
  type CodexConnections,
  CodexError,
  type CodexTurn,
  type DesktopWakes,
  type HomeActivity,
  type Queue,
  type Queued,
  SWITCH_PROOF_BYTES,
  type SwitchStore,
} from "../resources/native/contract.ts";
import { makeAdmission } from "../resources/native/providers/codex/admission.ts";
import {
  appServerQueue,
  fixedInspection,
} from "../resources/native/providers/codex/connections.ts";
import { helperAdmissions } from "../resources/native/providers/codex/helper-admission.ts";
import { openJournal } from "../resources/native/providers/codex/journal.ts";
import {
  desktopStore,
  recoverDesktopStore,
} from "../resources/native/providers/codex/switch-store.ts";
import {
  type HomeObservation,
  retireHome,
} from "../services/bus/src/service/modules/wake/model/policy";
import type { Holds } from "../services/bus/src/service/modules/wake/model/policy/codex.ts";
import {
  desktopInventory,
  residentSwitch,
} from "../services/bus/src/service/modules/wake/model/policy/switch.ts";
import { createClient } from "../services/station/src/client.ts";
import { makeDispatchExecutor } from "../services/station/src/service/modules/dispatch/model/policy";
import {
  helperDescriptor,
  installation,
  openWriter,
  ordinaryThread,
  stationCodexPeer,
} from "./codex-home-writer.ts";
import { identify, ownership } from "./processes.ts";
import { fixedQueue } from "./station-dispatch.ts";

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
function residentFixture(options?: {
  readonly retirement?: SwitchStore["retirement"];
  readonly recoverQueue?: CodexConnections["recoverQueue"];
}) {
  const journal = new Map<string, string>();
  const writes: Array<ReadonlyMap<string, string>> = [];
  let proof: unknown;
  let valid = true;
  const store: SwitchStore = {
    installation,
    defaultHome: enrolled.home,
    enrollment: { version: 1, installation, homes: [enrolled] },
    current: () => valid,
    read: () => [...journal].map(([key, value]) => ({ key, value })),
    verified: () => proof,
    commit: (changes, current) => {
      if (current && !current()) throw new Error("lost witness");
      writes.push(changes);
      for (const [key, value] of changes) journal.set(key, value);
    },
    shared: () => {
      throw new Error("unexpected helper");
    },
    verifyHelper: () => true,
    exclusive: Effect.succeed(3),
    retirement: options?.retirement ?? (() => Effect.die("unexpected retirement")),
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
      return {
        admission: gate.admission,
        openQueue: denied,
        daemon: { borrow: () => denied },
        ...(options?.recoverQueue && { recoverQueue: options.recoverQueue }),
      };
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
    writes,
    verify: (value: unknown) => {
      proof = value;
    },
    invalidate: () => {
      valid = false;
    },
  };
}

function desktopFixture(fixture = residentFixture()) {
  const gates: ReturnType<typeof makeAdmission>[] = [];
  const { store, invalidate, writes } = fixture;
  const denied = Effect.fail(new CodexError({ method: "fixture", message: "No native calls" }));
  const ordinary = { openQueue: denied, daemon: { borrow: () => denied } };
  const activities: HomeActivity[] = [];
  const connect: DesktopWakes["connect"] = (instance, home, activity) => {
    expect([instance, home]).toEqual(["desk", enrolled.home]);
    activities.push(activity);
    const gate = makeAdmission(activity);
    gates.push(gate);
    return { enrolled: true, admission: gate.admission, openQueue: denied };
  };
  const binding = {
    address: "codex/a",
    session: Bun.randomUUIDv7(),
    runtime: "codex",
    installation,
    run: Bun.randomUUIDv7(),
    incarnation: "ledger",
  };
  const route = { instanceId: "desk", generationId: "g1", joinId: Bun.randomUUIDv7(), binding };
  const held = { address: "codex/b", session: Bun.randomUUIDv7() };
  const snapshot = { version: 1, assignments: [route], held: [held] };
  const selected: Array<string | undefined> = [];
  const open = (routes: unknown, inspection?: DesktopWakes["inspection"]) =>
    desktopInventory(
      {
        store,
        ...(inspection && { inspection }),
        current: () => store.current(enrolled.home),
        connect,
        routes,
        ordinary: (instanceId) => {
          selected.push(instanceId);
          return ordinary;
        },
      },
      installation
    );
  return { open, selected, activities, route, binding, held, snapshot, invalidate, writes, gates };
}

test("ordinary dispatch selects only the enrolled default home even without fixed assignments", () => {
  const fixture = residentFixture();
  const empty = { version: 1, assignments: [], held: [] };
  const matching = desktopFixture(fixture);
  expect(matching.open(empty)()?.ordinary).toBeDefined();
  expect(matching.selected).toEqual(["desk"]);
  const sibling = desktopFixture({
    ...fixture,
    store: { ...fixture.store, defaultHome: "/elsewhere" },
  });
  expect(sibling.open(empty)()?.ordinary).toBeDefined();
  expect(sibling.selected).toEqual([undefined]);
});

test("fixed Desktop refuses the whole snapshot before connecting a queue on ambiguous or invalid input", () => {
  const { open, selected, activities, route, binding, held, snapshot, writes } = desktopFixture();
  const distinct = {
    ...route,
    joinId: Bun.randomUUIDv7(),
    binding: { ...binding, session: Bun.randomUUIDv7(), address: "codex/c" },
  };
  for (const invalid of [
    undefined,
    { ...snapshot, extra: true },
    { ...snapshot, version: 2 },
    { ...snapshot, held: [held.session] },
    { ...snapshot, held: [held, held] },
    { ...snapshot, held: [{ ...held, address: binding.address }] },
    { ...snapshot, held: [{ ...held, session: binding.session }] },
    ...[
      { ...distinct, instanceId: "alias" },
      { ...distinct, generationId: "g2" },
      { ...distinct, joinId: "invalid" },
      { ...distinct, joinId: route.joinId },
      ...[
        { runtime: "other" },
        { installation: "other" },
        { extra: true },
        { session: "alias" },
        { address: binding.address },
        { session: binding.session },
      ].map((change) => ({ ...distinct, binding: { ...distinct.binding, ...change } })),
    ].map((second) => ({ ...snapshot, assignments: [route, second] })),
  ])
    expect(open(invalid)()).toBeUndefined();
  expect(desktopInventory("disabled", installation)()).toBeUndefined();
  expect(selected).toEqual([]);
  expect(activities).toHaveLength(0);
  expect(writes).toHaveLength(0);
});

test("withdrawing a Desktop before any post keeps both identities out of the ordinary route", () => {
  const { open, activities, route, binding, held, snapshot, writes } = desktopFixture();
  expect(open(snapshot)()?.assignments).toHaveLength(1);
  const withdrawn = open({ version: 1, assignments: [], held: [] })();
  expect(withdrawn?.assignments).toEqual([]);
  for (const { address, session } of [binding, held]) {
    expect(withdrawn?.homes.get(session)).toBe("held");
    expect(withdrawn?.ordinary?.reservedAddresses.has(address)).toBe(true);
  }
  expect(activities).toHaveLength(1);
  const renewed = { ...route, joinId: Bun.randomUUIDv7() };
  const next = open({ version: 1, assignments: [renewed], held: [] })();
  expect(next?.assignments.map((grant) => grant.joinId)).toEqual([renewed.joinId]);
  expect(next?.homes.get(held.session)).toBe("held");
  expect(activities).toHaveLength(2);
  expect(writes).toHaveLength(1);
});

test("fixed Desktop shares one admission per slot and keeps uncertain writes fenced across restart", () => {
  const { open, activities, route, binding, held, snapshot, invalidate } = desktopFixture();
  const second = {
    ...route,
    joinId: Bun.randomUUIDv7(),
    binding: {
      ...binding,
      address: "codex/c",
      session: Bun.randomUUIDv7(),
      run: Bun.randomUUIDv7(),
    },
  };
  const routes = { ...snapshot, assignments: [route, second] };
  const read = open(routes);
  const view = read();
  expect(view?.homes.get(held.session)).toBe("held");
  expect(view?.ordinary?.reservedAddresses.has(held.address)).toBe(true);
  expect(view?.homes.get(second.binding.session)).toBe(view?.homes.get(binding.session));
  expect(activities).toHaveLength(1);
  const activity = activities[0];
  if (!activity) throw new Error("missing activity");
  expect(activity.enter()).toBe(true);
  expect(activity.reserve(binding.session, "client", "notice", [digest("mail")])).toBe(true);
  activity.leave({ ...settled, adds: 1 });
  const resumed = open(routes)()?.homes.get(binding.session);
  if (!resumed || resumed === "held" || resumed.kind !== "desktop")
    throw new Error("missing desktop");
  expect(resumed.native.admission.isClosed()).toBe(true);
  invalidate();
  expect(read()).toBeUndefined();
});

function accept(activity: HomeActivity, id: string, threadId = "thread-" + id) {
  const row = {
    threadId,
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

function siblingDesktop(f = residentFixture()) {
  const d = desktopFixture({ ...f, store: { dispatchAddresses: () => [], ...f.store } });
  const sibling = {
    ...d.binding,
    address: "codex/c",
    session: Bun.randomUUIDv7(),
    run: Bun.randomUUIDv7(),
  };
  const routes = {
    ...d.snapshot,
    assignments: [d.route, { ...d.route, joinId: Bun.randomUUIDv7(), binding: sibling }],
  };
  let admitted = true;
  let inspections = 0;
  const start = (protectedHome = true) =>
    d.open(
      routes,
      protectedHome
        ? () => {
            inspections++;
            return Effect.succeed({
              current: () => admitted,
              list: () => Effect.die("unexpected queue lookup"),
            });
          }
        : undefined
    );
  const siblingQueue = (read: ReturnType<typeof start>) => {
    const home = read()?.homes.get(sibling.session);
    if (!home || home === "held" || home.kind !== "desktop") throw new Error("missing sibling");
    return home.native;
  };
  return {
    ...d,
    f,
    start,
    sibling,
    siblingQueue,
    admit: (value: boolean) => {
      admitted = value;
    },
    inspections: () => inspections,
  };
}

test.each([false, true])(
  "a fixed Desktop initialize timeout fences siblings only on uncertain exit (forced=%s)",
  (forced) =>
    fixture(async (root) => {
      const bin = join(root, "stalled");
      const report = join(root, "request");
      writeFileSync(
        bin,
        `#!${process.execPath}
import { exitWithParent } from ${JSON.stringify(join(import.meta.dir, "processes.ts"))};
if (${forced}) exitWithParent();
for await (const line of console) {
  if (!line.trim()) continue;
  await Bun.write(${JSON.stringify(report)}, JSON.stringify([process.pid, JSON.parse(line).method]));
}
`,
        { mode: 0o700 }
      );
      const f = residentFixture();
      const d = siblingDesktop({
        ...f,
        store: { ...f.store, shared: () => openSync(bin, constants.O_RDONLY) },
      });
      const read = d.start();
      const gate = d.gates[0];
      const activity = d.activities[0];
      if (!gate || !activity) throw new Error("missing shared admission");
      const first = d.binding.session;
      expect(activity.enter()).toBe(true);
      const row = accept(activity, "spent", first);
      activity.listed?.(first, []);
      activity.observed?.(first, [
        {
          turnId: row.turnId,
          status: "interrupted",
          completedAt: 100,
          users: [
            {
              itemId: row.itemId,
              clientId: row.clientUserMessageId,
              plainText: true,
              text: "nudge",
            },
          ],
        },
      ]);
      activity.leave(settled);
      const saved = f.journal.get("desk");
      expect(saved).toContain('"consumed"');
      expect(d.siblingQueue(read).admission.isClosed()).toBe(false);
      const result = await run(
        Effect.result(Effect.scoped(appServerQueue(bin, root, Duration.seconds(1), gate)))
      );
      expect(result._tag === "Failure" && result.failure.method).toBe("initialize");
      expect(result._tag === "Failure" && result.failure.message).toContain("no answer within");
      const [pid, method] = JSON.parse(readFileSync(report, "utf8"));
      expect(method).toBe("initialize");
      expect(identify(pid)).toBeUndefined();
      expect(JSON.parse(f.journal.get("@scope:desk") ?? "null")).toMatchObject({
        active: false,
        unanswered: { ...settled, helpers: forced ? 1 : 0 },
        hazard: null,
        cohortId: expect.any(String),
      });
      expect(d.siblingQueue(read).admission.isClosed()).toBe(forced);
      const restored = d.start();
      const prior = d.siblingQueue(restored).admission;
      expect(prior.isClosed()).toBe(forced);
      const view = restored();
      if (!view?.recoverHelpers) throw new Error("missing fixed reconciliation");
      await run(view.recoverHelpers(new Map()));
      expect(d.inspections()).toBe(forced ? 1 : 0);
      expect(prior.isClosed()).toBe(forced);
      expect(d.siblingQueue(restored).admission.isClosed()).toBe(false);
      if (forced) {
        const fresh = d.activities.at(-1);
        if (!fresh) throw new Error("missing replacement");
        expect(fresh.enter()).toBe(true);
        expect(fresh.reserve(first, "duplicate", "nudge", [digest("spent")])).toBe(false);
        expect(fresh.reserve(first, "new", "nudge", [digest("news")])).toBe(true);
        fresh.refused(first, "new");
        fresh.leave(settled);
      }
      expect(f.journal.get("desk")).toBe(saved);
    })
);

test("a transient current check leaves the same healthy fixed Desktop usable", async () => {
  const f = residentFixture();
  let miss = false;
  const d = siblingDesktop({
    ...f,
    store: {
      ...f.store,
      current: () => {
        if (!miss) return true;
        miss = false;
        return false;
      },
    },
  });
  const read = d.start();
  const view = read();
  if (!view) throw new Error("missing fixed inventory");
  const original = d.siblingQueue(read);
  const before = new Map(f.journal);
  const writes = f.writes.length;
  const logs: string[] = [];
  const capture = Logger.make(({ message }) => logs.push(String(message)));
  const sweep = view.recoverHelpers(new Map()).pipe(Effect.provide(Logger.layer([capture])));
  for (const count of [1, 2]) {
    miss = true;
    await run(sweep);
    expect(miss).toBe(false);
    expect(original.admission.isClosed()).toBe(false);
    await run(sweep);
    expect(logs.length).toBe(count);
    expect(d.siblingQueue(read)).toBe(original);
  }
  expect(d.inspections()).toBe(0);
  expect(f.writes.length).toBe(writes);
  expect(f.journal).toEqual(before);
});

test("fixed Desktop replaces only a drained gate and keeps holds after a deferred attempt", async () => {
  const d = siblingDesktop();
  const read = d.start();
  const view = read();
  const gate = d.gates[0];
  const activity = d.activities[0];
  if (!gate || !activity || !view?.recoverHelpers) throw new Error("missing fixed reconciliation");
  const hold = {
    home: gate.admission,
    binding: { ...d.binding, runtime: "codex" as const },
    joinId: d.route.joinId,
    refused: true,
    failures: 3,
    until: 500,
    backlog: { cursor: 1, id: "mail", since: 1n, warned: true },
    posted: { id: "q", clientUserMessageId: "client", text: "nudge" },
  };
  const other = { ...hold, home: makeAdmission().admission };
  const holds: Holds = new Map([
    [d.binding.address, hold],
    ["codex/other", other],
  ]);
  const recover = view.recoverHelpers(holds);
  const grant = view.assignments[0];
  await run(
    gate.use(
      Effect.sync(() => {
        accept(activity, "pending", d.binding.session);
        gate.uncertainHelper();
      })
    )
  );
  const before = new Map(d.f.journal);
  d.admit(false);
  await run(recover);
  expect(d.f.journal).toEqual(before);
  expect(d.gates.length).toBe(1);
  expect(holds.get(d.binding.address)).toBe(hold);
  d.admit(true);
  await run(recover);
  const current = d.siblingQueue(read);
  expect(d.inspections()).toBe(2);
  expect(current.admission).not.toBe(gate.admission);
  expect(current.admission.isClosed()).toBe(false);
  expect((await run(Effect.result(gate.use(Effect.void))))._tag).toBe("Failure");
  expect(read()?.assignments[0]?.binding).toBe(grant?.binding);
  for (const assignment of view.assignments) {
    expect(view.homes.get(assignment.binding.session)).toBe(assignment.home);
    expect(view.homes.get(d.sibling.session)).toBe(assignment.home);
  }
  expect(read()?.homes.get(d.held.session)).toBe("held");
  expect(d.selected).toEqual(["desk"]);
  expect(holds.get(d.binding.address)).toEqual({ ...hold, home: current.admission });
  expect(holds.get("codex/other")).toBe(other);
  expect([...(d.writes.at(-1)?.keys() ?? [])]).toEqual(["@scope:desk"]);
  expect(d.f.journal.get("desk")).toBe(before.get("desk"));
  expect(d.f.journal.get("@desktops")).toBe(before.get("@desktops"));
  expect(JSON.parse(d.f.journal.get("@scope:desk") ?? "null")).toMatchObject({
    cohortId: null,
    unanswered: settled,
  });
  await run(recover);
  expect(d.gates.length).toBe(2);
});

test.each([
  "active",
  "missing cohort",
  "no CIM",
  "comparison",
  "hazard",
  "adds",
  "resumes",
  "removals",
  "reservation",
  "history",
  "dispatch",
  "stale revision",
  "changed receipt",
  "changed exclusions",
  "lost evidence",
  "withdrawn",
])("fixed Desktop keeps a helper fence with %s", async (kind) => {
  const f = residentFixture();
  const d = siblingDesktop({
    ...f,
    store: { ...f.store, dispatchAddresses: () => (kind === "dispatch" ? ["codex/a"] : []) },
  });
  d.start();
  const first = d.activities[0];
  if (!first) throw new Error("missing fixed activity");
  expect(first.enter()).toBe(true);
  if (kind === "reservation")
    expect(first.reserve(d.binding.session, "id", "notice", [digest("mail")])).toBe(true);
  if (kind === "changed receipt") accept(first, "prior", d.binding.session);
  if (kind === "comparison") first.beginCompare?.();
  if (kind === "hazard") first.hazard?.("conflict");
  first.leave({
    ...settled,
    helpers: 1,
    ...(["adds", "resumes", "removals"].includes(kind) ? { [kind]: 1 } : {}),
  });
  const scope = JSON.parse(f.journal.get("@scope:desk") ?? "null");
  if (kind === "missing cohort") scope.cohortId = null;
  if (kind === "active") scope.active = true;
  if (kind === "history")
    f.journal.set(
      "desk",
      JSON.stringify({
        history: [{ oldGenerationId: "g1", attemptId: "attempt" }],
        submissions: [],
      })
    );
  f.journal.set("@scope:desk", JSON.stringify(scope));
  const read = d.start(kind !== "no CIM");
  const view = read();
  const gate = d.gates.at(-1);
  if (!gate || !view?.recoverHelpers) throw new Error("missing restored view");
  if (kind === "lost evidence")
    gate.record(() => {
      throw new Error("lost observation");
    });
  if (kind === "withdrawn") d.invalidate();
  if (kind === "changed receipt")
    f.journal.set("desk", (f.journal.get("desk") ?? "").replace("q-prior", "q-other"));
  if (kind === "changed exclusions")
    f.journal.set("@desktops", JSON.stringify({ addresses: [], sessions: [] }));
  if (kind === "stale revision")
    f.journal.set("@scope:desk", JSON.stringify({ ...scope, revision: digest("other") }));
  const before = new Map(f.journal);
  const writes = f.writes.length;
  const logs: string[] = [];
  const capture = Logger.make(({ message }) => logs.push(String(message)));
  const attempt = view.recoverHelpers(new Map()).pipe(Effect.provide(Logger.layer([capture])));
  await run(attempt);
  await run(attempt);
  expect(logs).toEqual(["Codex Desktop admission remains closed for desk"]);
  expect(f.journal).toEqual(before);
  expect(f.writes.length).toBe(writes);
  expect(gate.admission.isClosed()).toBe(true);
  expect(d.gates.length).toBe(2);
});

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

test("legacy ambiguity, conflicting evidence and previous mutations cannot become a clean inspection", async () => {
  const fake = {
    caseId: digest("case"),
    cohortId: digest("cohort"),
    challenge: digest("challenge"),
  };
  for (const kind of [
    "legacy",
    "remove",
    "resume",
    "compare",
    "unsupported",
    "conflict",
    "multiple",
  ] as const) {
    const f = residentFixture();
    if (kind === "legacy") {
      f.journal.set(
        key.instanceId,
        JSON.stringify({ active: true, unanswered: settled, history: [], submissions: [] })
      );
    } else {
      const a = f.start().activity();
      expect(a.enter()).toBe(true);
      if (kind === "multiple") {
        expect(a.reserve("a", "id1", "one", [digest("one")])).toBe(true);
        expect(a.reserve("b", "id2", "two", [digest("two")])).toBe(true);
      } else {
        if (kind === "compare") a.beginCompare?.();
        else a.hazard?.(kind);
        a.beginCompare?.();
        a.endCompare?.();
        a.listed?.("another", []);
      }
    }
    const after = f.start();
    const blocked = await after.act(holding);
    expect(blocked).toMatchObject({ phase: "unknown" });
    expect(blocked).not.toHaveProperty("caseId");
    expect(await after.act({ ...holding, settlement: fake })).toEqual(blocked);
    expect(await f.start().act(status)).toEqual(blocked);
    expect(f.start().activity().enter()).toBe(false);
  }
});

test("empty helper scopes only write the small marker, including after reopening", () => {
  const f = residentFixture();
  const a = f.start().activity();
  expect(a.enter()).toBe(true);
  for (let i = 0; i < 64; i++) accept(a, String(i));
  a.leave(settled);
  const saved = f.journal.get(key.instanceId);
  expect(saved?.length).toBeGreaterThan(8000);
  const next = f.start().activity();
  expect(next.enter()).toBe(true);
  next.leave(settled);
  for (const write of f.writes.slice(-2)) {
    expect([...write.keys()]).toEqual(["@scope:desk"]);
    expect(write.get("@scope:desk")?.length).toBeLessThan(512);
  }
  expect(f.journal.get(key.instanceId)).toBe(saved);
});

test("only a unique complete lost-add match can atomically become pending under the original hold", async () => {
  const exact = { id: "q", clientUserMessageId: "client", text: "nudge", plainText: true };
  let items = [exact];
  let authorizations = 0;
  let probes = 0;
  let live = true;
  const f = residentFixture({
    retirement: () =>
      Effect.succeed({
        current: () => live,
        authorize: Effect.sync(() => {
          authorizations++;
        }),
        done: Effect.void,
      }),
    recoverQueue: () =>
      Effect.sync(() => {
        probes++;
        return items;
      }),
  });
  const a = f.start().activity();
  expect(a.enter()).toBe(true);
  accept(a, "other");
  expect(a.reserve("thread", "client", "nudge", [digest("mail")])).toBe(true);
  const writer = f.start();
  const first = await writer.act(holding);
  if (!("caseId" in first) || !("cohortId" in first)) throw new Error("Missing settlement case");
  const attempt = () =>
    writer.act({
      ...holding,
      settlement: {
        caseId: first.caseId,
        cohortId: first.cohortId,
        challenge: digest(String(probes)),
      },
    });
  const before = [...f.journal];
  for (items of [
    [],
    [{ ...exact, id: "" }],
    [{ ...exact, id: "q-other" }],
    [{ ...exact, id: "client-other" }],
    [{ ...exact, text: "edited" }],
    [{ ...exact, plainText: false }],
    [exact, { ...exact, id: "second" }],
    [exact, { ...exact, clientUserMessageId: "other" }],
    [exact, { ...exact, clientUserMessageId: "q", id: "other" }],
    [exact, { ...exact, clientUserMessageId: "other", id: "client" }],
  ]) {
    expect(await attempt()).toEqual(first);
    expect([...f.journal]).toEqual(before);
  }
  expect(probes).toBe(10);
  expect(authorizations).toBe(0);
  items = [exact];
  live = false;
  expect(await attempt()).toEqual(first);
  expect(probes).toBe(10);
  live = true;
  const result = await attempt();
  expect(result).toMatchObject({
    phase: "held",
    inventory: { acceptedPending: 2, unknownAdds: 0 },
  });
  if (!("pending" in result)) throw new Error("No receipt");
  expect(result.pending).toContainEqual({
    threadId: "thread",
    clientUserMessageId: "client",
    queueId: "q",
    input: digest("nudge"),
  });
  expect(authorizations).toBe(1);
  expect([...(f.writes.at(-1)?.keys() ?? [])].sort()).toEqual(["@scope:desk", "desk"]);
  expect(f.journal.get("desk")).toContain(digest("mail"));
  expect(await f.start().act(status)).toEqual(result);
  expect(await writer.act(holding)).toEqual(result);
  expect(probes).toBe(11);
  expect(writer.activity().enter()).toBe(false);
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
  expect(JSON.parse(f.journal.get("@scope:" + key.instanceId) ?? "null")).toMatchObject({
    active: true,
  });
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

function desktopAttempt() {
  const fixture = residentFixture();
  const { open, activities, snapshot, binding } = desktopFixture(fixture);
  const restart = () => {
    const before = activities.length;
    expect(open(snapshot)()?.homes.get(binding.session)).toMatchObject({ kind: "desktop" });
    const activity = activities[before];
    if (!activity) throw new Error("missing Desktop activity");
    expect(activity.enter()).toBe(true);
    return activity;
  };
  const a = restart();
  const { threadId, clientUserMessageId, turnId, itemId } = accept(a, "first", binding.session);
  const user = { itemId, clientId: clientUserMessageId, plainText: true, text: "nudge" };
  const turn = { turnId, status: "interrupted", completedAt: 100, users: [user] } as const;
  return { fixture, a, address: binding.address, threadId, turn, user, restart };
}

test("a confirmed fixed add survives recovery without a lookup and a later Stop prevents repost", async () => {
  const { fixture, address, threadId, turn, restart } = desktopAttempt();
  const { instanceId } = enrolled;
  const before = fixture.journal.get(instanceId);
  const exclusions = fixture.journal.get("@desktops");
  let pending = [address];
  const homes = createClient({
    journal: { ...fixture.store, dispatchAddresses: () => pending },
    inspection: () =>
      Effect.succeed({
        current: () => true,
        list: () => Effect.die("A confirmed add cannot need a probe"),
      }),
  }).homes;
  const unresolved = { status: "unresolved" } as const;
  expect(await homes.inspect({ instanceId })).toEqual(unresolved);
  pending = [];
  const state = await homes.inspect({ instanceId });
  if (state.status !== "required") throw new Error("Missing interrupted fixed home");
  const { request } = state;
  const count = fixture.writes.length;
  expect(await homes.settle({ ...request, revision: digest("stale") })).toEqual(unresolved);
  expect(fixture.writes).toHaveLength(count);
  expect(await homes.settle(request)).toEqual({ status: "settled" });
  expect(await homes.settle(request)).toEqual(unresolved);
  expect(await homes.inspect({ instanceId })).toEqual({ status: "clear" });
  expect(fixture.journal.get(instanceId)).toBe(before);
  expect(fixture.journal.get("@desktops")).toBe(exclusions);
  const next = restart();
  next.listed?.(threadId, []);
  next.observed?.(threadId, [{ ...turn, completedAt: null }]);
  expect(next.needsHistory?.(threadId)).toBe(true);
  next.observed?.(threadId, [turn]);
  expect(next.reserve(threadId, "old", "nudge", [digest("first")])).toBe(false);
  expect(next.reserve(threadId, "fresh", "nudge", [digest("second")])).toBe(true);
});

test("a late fixed add requires its original queue identity through an authorized commit", async () => {
  const fixture = residentFixture();
  const { open, activities, binding, snapshot } = desktopFixture(fixture);
  const { instanceId } = enrolled;
  const { session } = binding;
  const exact = { id: "item", clientUserMessageId: "client", text: "nudge", plainText: true };
  open(snapshot)();
  const first = activities[0];
  if (!first || !first.enter()) throw new Error("Missing Desktop admission");
  const marks = [digest("message")];
  expect(first.reserve(session, exact.clientUserMessageId, exact.text, marks)).toBe(true);
  const before = [...fixture.journal];
  let items: Queued[] = [];
  let lost = false;
  const homes = createClient({
    journal: { ...fixture.store, dispatchAddresses: () => [] },
    inspection: (instance, home, fd) =>
      Effect.sync(() => {
        expect([instance, home, fd]).toEqual([instanceId, enrolled.home, 3]);
        let current = true;
        return {
          current: () => current,
          list: (thread) =>
            Effect.sync(() => {
              expect(thread).toBe(session);
              current = !lost;
              const result = items;
              items = []; // The Desktop may pick up the item after this observation.
              return result;
            }),
        };
      }),
  }).homes;
  const state = await homes.inspect({ instanceId });
  if (state.status !== "required") throw new Error("Missing fixed reservation");
  const settle = () => homes.settle(state.request);
  const unresolved = { status: "unresolved" } as const;
  expect(await settle()).toEqual(unresolved);
  items = [exact, { ...exact, id: "ambiguous" }];
  expect(await settle()).toEqual(unresolved);
  items = [exact];
  lost = true;
  expect(await settle()).toEqual(unresolved);
  expect([...fixture.journal]).toEqual(before);
  lost = false;
  items = [exact];
  expect(await settle()).toEqual({ status: "settled" });
  expect([...(fixture.writes.at(-1)?.keys() ?? [])].sort()).toEqual(["@scope:desk", "desk"]);
  const stored = fixture.journal.get(instanceId);
  if (!stored) throw new Error("Missing fixed submission");
  expect(JSON.parse(stored).submissions).toEqual([
    {
      disposition: "pending",
      threadId: session,
      queueId: exact.id,
      clientUserMessageId: exact.clientUserMessageId,
      input: digest(exact.text),
      wake: marks,
      execution: null,
    },
  ]);
  open(snapshot)();
  const next = activities[1];
  if (!next || !next.enter()) throw new Error("Missing new Desktop admission");
  expect(items).toEqual([]);
  next.listed?.(session, items);
  expect(next.needsHistory?.(session)).toBe(true);
  expect(next.reserve(session, "retry", "nudge", marks)).toBe(false);
});

for (const status of ["interrupted", "failed"] as const) {
  test(`fixed Desktop retains a spent ${status} nudge across restart and admits fresh mail`, () => {
    const { fixture, a, threadId, turn, restart } = desktopAttempt();
    const terminal = { ...turn, status };
    // History alone cannot retire an item that is still pending.
    a.observed?.(threadId, [terminal]);
    expect(a.reserve(threadId, "new", "nudge", [digest("second")])).toBe(false);
    a.listed?.(threadId, []);
    a.observed?.(threadId, [terminal]);
    expect(a.needsHistory?.(threadId)).toBe(false);
    a.leave(settled);
    const bytes = fixture.journal.get(enrolled.instanceId);
    if (!bytes) throw new Error("missing Desktop journal");
    expect(JSON.parse(bytes)).toMatchObject({
      submissions: [
        {
          disposition: "consumed",
          execution: { turnId: turn.turnId, completed: false },
          wake: [digest("first")],
        },
      ],
    });
    const b = restart();
    expect(b.covered?.([digest("first")])).toBe(true);
    expect(b.reserve(threadId, "retry", "nudge", [digest("first")])).toBe(false);
    expect(b.reserve(threadId, "new", "nudge", [digest("first"), digest("second")])).toBe(true);
    b.refused(threadId, "new");
    b.leave(settled);
    // Even without the separate Desktop exclusions, switch recovery must refuse this state.
    fixture.journal.delete("@desktops");
    expect(fixture.start).toThrow();
  });
}

test("fixed Desktop blocks fresh mail while an interruption could still be live or ambiguous", () => {
  const { a, threadId, turn, user, restart } = desktopAttempt();
  a.listed?.(threadId, []);
  expect(a.missingClient?.(threadId)).toBe(user.clientId);
  const projected = { ...turn, completedAt: null };
  const live = { ...projected, status: "inProgress" } as const;
  for (const turns of [
    [],
    [projected],
    [live],
    [{ ...turn, completedAt: 0 }],
    [{ ...turn, completedAt: 0.5 }],
    [{ ...turn, users: [{ ...user, clientId: "another" }] }],
  ]) {
    a.observed?.(threadId, turns);
    expect(a.needsHistory?.(threadId)).toBe(true);
    expect(a.reserve(threadId, "new", "nudge", [digest("second")])).toBe(false);
  }
  a.leave(settled);
  const b = restart();
  for (const turns of [
    [turn, live],
    [{ ...turn, turnId: "other" }],
    [{ ...turn, users: [{ ...user, text: "edit" }] }],
  ]) {
    expect(() => b.observed?.(threadId, turns)).toThrow();
    expect(b.reserve(threadId, "new", "nudge", [digest("second")])).toBe(false);
  }
  b.observed?.(threadId, [turn]);
  expect(b.needsHistory?.(threadId)).toBe(false);
  b.leave(settled);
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
    [{ ...done, status: "interrupted" as const }],
    [{ ...done, status: "failed" as const }],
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

function desktopCase(
  recoveryCase: string,
  check: (
    root: string,
    control: string,
    put: (name: string, value: string) => void,
    home: string,
    bytes: string
  ) => Promise<void>
) {
  return fixture(async (root) => {
    // The journal binds to the process's canonical default home at startup.
    if (process.env.BUS_TEST_DESKTOP_RECOVERY !== recoveryCase) {
      mkdirSync(join(root, ".codex"), { mode: 0o700 });
      const child = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          "--config=/dev/null",
          "test",
          import.meta.path,
          "-t",
          recoveryCase,
        ],
        {
          env: { HOME: root, PATH: process.env.PATH, BUS_TEST_DESKTOP_RECOVERY: recoveryCase },
          stderr: "inherit",
          timeout: 10000,
        }
      );
      expect(child.exitCode).toBe(0);
      return;
    }
    const control = join(root, "codex-desktops");
    mkdirSync(control, { mode: 0o700 });
    const home = realpathSync.native(join(homedir(), ".codex"));
    expect(home).toBe(realpathSync.native(join(process.env.HOME ?? "", ".codex")));
    const bytes = JSON.stringify({ version: 1, installation, homes: [{ ...enrolled, home }] });
    const put = (file: string, value: string) =>
      writeFileSync(join(control, file), value, { mode: 0o600, flag: "wx" });
    put("enrollment.json", bytes);
    await check(root, control, put, home, bytes);
  });
}

const lifetimeCase = "Fixed Desktop retains both lifetime locks through helper recovery";
test.skipIf(process.platform !== "darwin")(
  lifetimeCase,
  () =>
    desktopCase(lifetimeCase, async (_root, control, put) => {
      const { availableLock } = await import("./codex-home-writer.ts");
      const descriptor = managedHelper(realpathSync.native(homedir()));
      const lifetime = join(control, "helper.lock");
      put("routes.json", JSON.stringify(desktopFixture().snapshot));
      const denied = Effect.fail(new CodexError({ method: "fixture", message: "No native calls" }));
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const options = yield* desktopStore(control, installation);
            const store = options.store;
            let inject = false;
            let replaceRoutes = false;
            const locks: boolean[][] = [];
            const gates: ReturnType<typeof makeAdmission>[] = [];
            const read = desktopInventory(
              {
                ...options,
                inspection: fixedInspection(store, { helperAdmission: [descriptor] }),
                store: {
                  ...store,
                  commit: (changes, current) =>
                    store.commit(changes, () => {
                      if (replaceRoutes) {
                        put("replacement", readFileSync(join(control, "routes.json"), "utf8"));
                        renameSync(join(control, "replacement"), join(control, "routes.json"));
                      }
                      if (inject) {
                        locks.push([
                          availableLock(lifetime, "shared"),
                          availableLock(descriptor.lifetime.path, "exclusive"),
                        ]);
                        writeFileSync(descriptor.intent, "{}", { flag: "wx", mode: 0o600 });
                      }
                      return current?.() ?? true;
                    }),
                },
                ordinary: () => ({ openQueue: denied, daemon: { borrow: () => denied } }),
                connect: (_id, _home, activity) => {
                  const gate = makeAdmission(activity);
                  gates.push(gate);
                  return { enrolled: true, admission: gate.admission, openQueue: denied };
                },
              },
              installation
            );
            const view = read();
            const old = gates[0];
            if (!old || !view?.recoverHelpers) throw new Error("missing fixed reconciliation");
            yield* old.use(Effect.sync(old.uncertainHelper));
            const before = store.read();
            const recover = view.recoverHelpers(new Map());
            const child = store.shared();
            try {
              yield* recover;
              expect(store.read()).toEqual(before);
              expect(gates.length).toBe(1);
            } finally {
              closeSync(child);
            }
            inject = true;
            yield* recover;
            expect(locks).toEqual([[false, false]]);
            expect(store.read()).toEqual(before);
            expect(old.admission.isClosed()).toBe(true);
            expect(gates.length).toBe(1);
            inject = false;
            rmSync(descriptor.intent);
            yield* recover;
            expect(gates[1]?.admission.isClosed()).toBe(false);
            expect(old.admission.isClosed()).toBe(true);
            expect(availableLock(lifetime, "exclusive")).toBe(true);
            expect(availableLock(descriptor.lifetime.path, "exclusive")).toBe(true);
            const fresh = gates[1];
            if (!fresh) throw new Error("missing replacement");
            yield* fresh.use(Effect.sync(fresh.uncertainHelper));
            const fenced = store.read();
            replaceRoutes = true;
            yield* recover;
            expect(read()).toBeUndefined();
            expect(store.current(descriptor.home.path)).toBe(true);
            expect(store.read()).toEqual(fenced);
            expect(gates.length).toBe(2);
            expect(fresh.admission.isClosed()).toBe(true);
          })
        )
      );
    }),
  15000
);

const recoveryCase = "Desktop recovery opens only the original journal after route withdrawal";
test.skipIf(process.platform !== "darwin")(
  recoveryCase,
  () =>
    desktopCase(recoveryCase, async (root, control, put, home, bytes) => {
      const recover = recoverDesktopStore(control, installation);
      const files = () =>
        readdirSync(control)
          .sort()
          .map((file) => {
            const path = join(control, file);
            const { ino, mode, mtimeNs } = lstatSync(path, { bigint: true });
            return { file, ino, mode, mtimeNs, digest: Bun.SHA256.hash(readFileSync(path), "hex") };
          });
      const refuses = async () => {
        const before = files();
        expect((await run(Effect.result(Effect.scoped(recover))))._tag).toBe("Failure");
        expect(files()).toEqual(before);
      };
      await refuses();
      const { binding: assigned, held, snapshot: routes } = desktopFixture();
      const reservations = JSON.stringify({
        addresses: [assigned.address, held.address],
        sessions: [assigned.session, held.session],
      });
      put("routes.json", JSON.stringify(routes));
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const { store } = yield* desktopStore(control, installation);
            store.commit(new Map([["@desktops", reservations]]));
            if (!store.dispatch) throw new Error("missing dispatch");
            for (const address of ["codex/z", assigned.address]) {
              const slot = yield* store.dispatch(address);
              slot.write("private body");
            }
          })
        )
      );
      rmSync(join(control, "routes.json"));
      const before = files();
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const store = yield* recover;
            expect(store.dispatchAddresses?.()).toEqual([assigned.address, "codex/z"]);
            expect(store.read()).toEqual([{ key: "@desktops", value: reservations }]);
            for (const name of ["@dispatch/codex/a", "@lifetime"])
              expect(() => store.commit(new Map([[name, "replacement"]]))).toThrow(CodexError);
            expect((yield* Effect.result(Effect.scoped(recover)))._tag).toBe("Failure");
            const fd = store.shared();
            try {
              expect((yield* Effect.result(Effect.scoped(store.exclusive)))._tag).toBe("Failure");
            } finally {
              closeSync(fd);
            }
            yield* store.exclusive;
            const marker = join(control, "enrolled");
            const saved = join(root, "enrolled");
            renameSync(marker, saved);
            expect(() => store.dispatchAddresses?.()).toThrow(CodexError);
            renameSync(saved, marker);
          })
        )
      );
      expect(files()).toEqual(before);
      for (const file of ["enrolled", "helper.lock", "sender.sqlite", "enrollment.json"]) {
        const path = join(control, file);
        const saved = join(root, file);
        renameSync(path, saved);
        await refuses();
        if (file !== "sender.sqlite") {
          // A copied lock must fail even if the nonce is identical.
          const original = readFileSync(saved, "utf8");
          put(file, file === "helper.lock" ? original : original + " ");
          await refuses();
          rmSync(path);
        }
        renameSync(saved, path);
      }
      const id = join(root, "installation-id");
      writeFileSync(id, Bun.randomUUIDv7());
      await refuses();
      writeFileSync(id, installation);
      const seed = readFileSync(join(control, "enrolled"), "utf8");
      const binding = JSON.stringify(["switch-v1", installation, home, seed, bytes]);
      const db = openJournal(control, binding, false);
      try {
        db.commit(new Map([["@dispatch/#topic", "private body"]]));
      } finally {
        db.close();
      }
      const damaged = files();
      await run(
        Effect.scoped(
          Effect.map(recover, (store) => {
            expect(() => store.dispatchAddresses?.()).toThrow(
              "Cannot verify local Codex enrollment"
            );
          })
        )
      );
      expect(files()).toEqual(damaged);
      // A pre-lifetime journal is eligible for migration only on ordinary open.
      rmSync(join(control, "sender.sqlite"));
      rmSync(join(control, "helper.lock"));
      openJournal(control, binding, true).close();
      await refuses();
    }),
  15000
);

test.skipIf(process.platform !== "darwin")(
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

async function withOrdinaryHelper(
  root: string,
  mode: "pinned" | "unpinned" | "station",
  exercise: (fixture: {
    launch: (mode?: string) => ReturnType<typeof import("./supervised.ts").spawnSupervised>;
    command: (mode: string) => Promise<Record<string, unknown>>;
    observe: ReturnType<typeof ownership>["process"];
    events: () => string[];
  }) => Promise<void>
) {
  const { installQueuePeer } = await import("./codex-home-writer.ts");
  const { spawnSupervised } = await import("./supervised.ts");
  const control = join(root, mode === "station" ? "codex-ordinary" : "codex-switch");
  mkdirSync(control, { mode: 0o700 });
  mkdirSync(join(root, ".codex"), { mode: 0o700 });
  const home = realpathSync.native(join(root, ".codex"));
  const hash = installQueuePeer(root);
  if (mode === "station") writeFileSync(join(root, "pin"), hash);
  else
    writeFileSync(
      join(control, "enrollment.json"),
      JSON.stringify({
        version: 1,
        installation,
        helperSha256: mode === "pinned" ? hash : undefined,
        homes: [{ ...enrolled, home }],
      }),
      { mode: 0o600 }
    );
  const owned = ownership();
  const launch = (mode = "inspect") =>
    owned.supervisor(
      spawnSupervised(
        [
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "codex-home-writer.ts"),
          root,
          "helper-" + mode,
          JSON.stringify(holding),
        ],
        { cwd: root, env: { HOME: root, PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "inherit" }
      )
    );
  try {
    await exercise({
      launch,
      command: async (mode) => {
        const child = launch(mode);
        const reply = await new Response(child.stdout).text();
        expect(await child.exited).toBe(0);
        return JSON.parse(reply);
      },
      observe: owned.process,
      events: () => readFileSync(join(root, "events"), "utf8").trim().split("\n"),
    });
  } finally {
    await owned.stop();
  }
}

async function pausedHelper(
  root: string,
  supervisor: ReturnType<typeof import("./supervised.ts").spawnSupervised>,
  observe: ReturnType<typeof ownership>["process"]
) {
  const { childrenOf } = await import("./processes.ts");
  const deadline = Date.now() + 6000;
  let parent, helper;
  while (Date.now() < deadline && supervisor.exitCode === null) {
    if (!parent) {
      [parent] = childrenOf(supervisor.pid);
      if (parent) observe(parent);
    }
    if (parent && !helper) {
      [helper] = childrenOf(parent.pid);
      if (helper) observe(helper);
    }
    if (helper && readdirSync(root).includes("paused")) break;
    await Bun.sleep(10);
  }
  if (!parent || !helper) throw new Error("No live queue helper");
  expect(readFileSync(join(root, "paused"), "utf8")).toBe(String(helper.pid));
  return { parent, helper };
}

const inspection = ["launch", "initialize", "initialized", "thread/queue/list"];

function managedHelper(root: string) {
  const state = join(root, "Library/Application Support/CodexInstanceManager");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const descriptor = helperDescriptor(state, "desk", join(root, ".codex"));
  writeFileSync(join(root, "selection"), JSON.stringify({ helperAdmission: [descriptor] }));
  return descriptor;
}

test.skipIf(process.platform !== "darwin")(
  "CIM gate, lifetime, intent and a replaced inode each defer before the executable starts",
  () =>
    fixture((dir) => {
      const root = realpathSync.native(dir);
      return withOrdinaryHelper(root, "unpinned", async ({ command, events }) => {
        const d = managedHelper(root);
        writeFileSync(join(root, "finish"), "");
        const denied = async () => {
          expect(await command("managed")).toEqual({ outcome: "Failure", deferred: true });
          expect(readdirSync(root)).not.toContain("events");
        };
        const unrelated = join(root, "unrelated");
        mkdirSync(unrelated, { mode: 0o700 });
        const wrong = helperDescriptor(unrelated, "desk", d.home.path);
        const selection = join(root, "selection");
        writeFileSync(selection, JSON.stringify({ helperAdmission: [wrong] }));
        await denied();
        writeFileSync(selection, JSON.stringify({ helperAdmission: [d] }));
        for (const pin of [d.gate, d.lifetime]) {
          const exclusive = openSync(pin.path, constants.O_RDWR | constants.O_NONBLOCK | 0x20);
          try {
            await denied();
          } finally {
            closeSync(exclusive);
          }
        }
        symlinkSync("missing", d.intent);
        await denied();
        rmSync(d.intent);
        expect(await command("managed")).toEqual({ outcome: "Success" });
        renameSync(d.lifetime.path, d.lifetime.path + ".old");
        writeFileSync(d.lifetime.path, "", { flag: "wx", mode: 0o600 });
        expect(await command("managed")).toEqual({ outcome: "Failure", deferred: true });
        expect(events()).toEqual(inspection);
      });
    }),
  15000
);

test.skipIf(process.platform !== "darwin")(
  "only a unique, exact CIM descriptor can admit its seeded home",
  () =>
    fixture(async (dir) => {
      const root = realpathSync.native(dir);
      const home = join(root, ".codex");
      mkdirSync(home, { mode: 0o700 });
      const d = managedHelper(root);
      const sibling = join(root, "sibling");
      mkdirSync(sibling, { mode: 0o700 });
      const other = helperDescriptor(d.state.path, "other", sibling);
      for (const setting of [
        null,
        {},
        { helperAdmission: [] },
        { helperAdmission: [d], extra: true },
      ])
        expect(helperAdmissions(setting)).toBeUndefined();
      for (const rows of [
        [],
        [d, d],
        [{ ...d, extra: true }],
        [{ ...d, protocol: 2 }],
        [{ ...d, instance: "wrong" }],
        [{ ...d, home: { ...d.home, path: sibling } }],
        [{ ...d, gate: { ...d.gate, birthtimeNs: "0" } }],
        [{ ...d, intent: d.intent + ".other" }],
      ]) {
        const select = helperAdmissions({ helperAdmission: [...rows, other] }, root);
        if (!select) throw new Error("Invalid fixture wrapper");
        const managed = select(home, "desk");
        if (!managed) throw new Error("Enrolled home fell through to unmanaged");
        expect(managed()).toBeUndefined();
        if (rows[0]?.home.path === sibling) {
          const conflict = select(sibling, "other");
          if (!conflict) throw new Error("Crossed home fell through to unmanaged");
          expect(conflict()).toBeUndefined();
        } else {
          const fd = select(sibling, "other")?.();
          if (fd === undefined) throw new Error("Unrelated sibling blocked");
          closeSync(fd);
        }
      }
      const select = helperAdmissions({ helperAdmission: [d] }, root);
      if (!select) throw new Error("Invalid fixture wrapper");
      expect(select(sibling, undefined)).toBeUndefined();
      for (const claim of [d, { home: { path: home } }]) {
        const unseeded = helperAdmissions({ helperAdmission: [claim] }, root)?.(home, undefined);
        if (!unseeded) throw new Error("Unseeded claim fell through to unmanaged");
        expect(unseeded()).toBeUndefined();
      }
      const attempt = select(home, "desk");
      if (!attempt) throw new Error("Missing managed gate");
      const fd = attempt();
      if (fd === undefined) throw new Error("Cannot admit enrolled helper");
      closeSync(fd);
      renameSync(home, home + ".old");
      mkdirSync(home, { mode: 0o700 });
      expect(attempt()).toBeUndefined();
    })
);

test.skipIf(process.platform !== "darwin").each(["pinned", "unpinned", "managed"])(
  "the %s ordinary queue helper keeps the lifetime lock when its writer dies before hold",
  (pin) =>
    fixture((dir) => {
      const root = realpathSync.native(dir);
      return withOrdinaryHelper(
        root,
        pin === "pinned" ? "pinned" : "unpinned",
        async ({ launch, command, observe, events }) => {
          const { availableLock } = await import("./codex-home-writer.ts");
          const { alive, exitsWithin, killOwned } = await import("./processes.ts");
          const managed = pin === "managed" ? managedHelper(root) : undefined;
          const lifetime = managed?.lifetime.path ?? join(root, "codex-switch", "helper.lock");
          const supervisor = launch(managed ? "managed" : "inspect");
          const { parent, helper: reader } = await pausedHelper(root, supervisor, observe);
          expect(events()).toEqual(inspection);
          expect(availableLock(lifetime, "shared")).toBe(true);
          expect(availableLock(lifetime, "exclusive")).toBe(false);
          if (managed) expect(availableLock(managed.gate.path, "exclusive")).toBe(true);
          killOwned(parent);
          expect(await supervisor.exited).toBe(137);
          expect(alive(reader)).toBe(true);
          expect(availableLock(lifetime, "shared")).toBe(true);
          expect(availableLock(lifetime, "exclusive")).toBe(false);
          let unresolved;
          if (!managed) {
            // No switch had even been requested. A new writer still cannot launch.
            expect(await command("inspect")).toEqual({ outcome: "Failure" });
            unresolved = await command("hold");
            expect(unresolved).toMatchObject({
              ...key,
              phase: "unknown",
              inventory: { unknownAdds: 0 },
            });
            expect(unresolved).not.toHaveProperty("receipt");
            if (pin === "pinned") {
              expect(unresolved.caseId).toMatch(/^[a-f0-9]{64}$/);
              expect(unresolved.cohortId).toMatch(/^[a-f0-9]{64}$/);
            } else {
              expect(unresolved).not.toHaveProperty("caseId");
              expect(unresolved).not.toHaveProperty("cohortId");
            }
          }
          expect(alive(reader)).toBe(true);
          writeFileSync(join(root, "finish"), "");
          expect(await exitsWithin(reader)).toBe(true);
          expect(availableLock(lifetime, "exclusive")).toBe(true);
          if (unresolved) expect(await command("hold")).toEqual(unresolved);
          expect(events()).toEqual(inspection);
        }
      );
    }),
  20000
);

test.skipIf(process.platform !== "darwin")(
  "an ordinary queue helper holds off exact retirement across writer death",
  () =>
    fixture((dir) => {
      const root = realpathSync.native(dir);
      return withOrdinaryHelper(root, "station", async ({ launch, command, observe, events }) => {
        const { availableLock } = await import("./codex-home-writer.ts");
        const { alive, exitsWithin, killOwned } = await import("./processes.ts");
        const control = join(root, "codex-ordinary");
        const lock = join(control, "helper.lock");
        expect(await command("dispatch-recover")).toEqual({ status: "unavailable" });
        expect(readdirSync(control)).toEqual([]);
        const supervisor = launch("dispatch-orphan");
        const { parent, helper } = await pausedHelper(root, supervisor, observe);
        const grant = JSON.parse(readFileSync(join(root, "grant"), "utf8"));
        const action = { address: grant.binding.address, operation: grant.operation };
        const expected = [...inspection, "thread/queue/list", "thread/queue/add"];
        expect(events()).toEqual(expected);
        expect(availableLock(lock, "exclusive")).toBe(false);
        killOwned(parent);
        expect(await supervisor.exited).toBe(137);
        expect(alive(helper)).toBe(true);
        expect(availableLock(lock, "exclusive")).toBe(false);
        expect(await command("dispatch-recover")).toEqual({
          result: { status: "unresolved" },
          action,
          retired: [],
        });
        expect(alive(helper)).toBe(true);
        expect(readdirSync(root)).not.toContain("posted");
        writeFileSync(join(root, "finish"), "");
        expect(await exitsWithin(helper)).toBe(true);
        expect(availableLock(lock, "exclusive")).toBe(true);
        expect(JSON.parse(readFileSync(join(root, "posted"), "utf8")).input[0].text).toContain(
          "codex/ordinary"
        );
        expect(await command("dispatch-recover")).toEqual({
          result: { status: "retired", outcome: "unknown" },
          action,
          retired: [{ key: grant, outcome: "unknown" }],
        });
        expect(await command("dispatch-recover")).toEqual({ status: "ok", actions: [] });
        expect(events()).toEqual(expected);
        expect(readdirSync(control)).not.toContain("enrollment.json");
        renameSync(join(root, ".codex"), join(root, "old"));
        mkdirSync(join(root, ".codex"), { mode: 0o700 });
        expect(await command("dispatch-recover")).toEqual({ status: "unavailable" });
      });
    }),
  20000
);

test.skipIf(process.platform !== "darwin").each(["late", "forced"] as const)(
  "ordinary station shutdown after a sent resume (%s)",
  async (mode) => {
    const root = realpathSync.native(mkdtempSync("/tmp/ab-"));
    try {
      writeFileSync(join(root, "installation-id"), installation, { mode: 0o600 });
      await withOrdinaryHelper(root, "station", async ({ command }) => {
        const methods = [["thread/resume", ordinaryThread]];
        if (mode === "late") methods.push(["thread/unsubscribe", ordinaryThread]);
        expect(await command("station-" + mode)).toEqual({
          methods,
          unanswered: mode === "late" ? 0 : 1,
          released: true,
          sameOriginal: true,
        });
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  12000
);

test.skipIf(process.platform !== "darwin")(
  "ordinary station lifetime keeps its original journal through queue and daemon shutdown",
  async () => {
    const { spawnSupervised } = await import("./supervised.ts");
    const { availableLock } = await import("./codex-home-writer.ts");
    const root = realpathSync.native(mkdtempSync("/tmp/ab-"));
    const owned = ownership();
    try {
      const interrupted = Bun.randomUUIDv7();
      writeFileSync(join(root, "installation-id"), installation, { mode: 0o600 });
      const peer = await stationCodexPeer(root, root, [interrupted]);
      try {
        const child = owned.supervisor(
          spawnSupervised(
            [
              process.execPath,
              "--no-env-file",
              join(import.meta.dir, "codex-home-writer.ts"),
              root,
              "station-lifetime",
              interrupted,
            ],
            {
              cwd: root,
              env: { HOME: root, PATH: "/usr/bin:/bin" },
              stdout: "pipe",
              stderr: "inherit",
            }
          )
        );
        const report = await new Response(child.stdout).text();
        expect(await child.exited).toBe(0);
        expect(JSON.parse(report)).toEqual({
          wrongHome: true,
          enrolled: true,
          eligible: { compatible: true },
          stopped: { compatible: false, reason: expect.stringContaining("interrupted") },
          borrowed: "loaded",
          draining: true,
          late: "Failure",
          released: true,
          sameOriginal: true,
        });
        expect(peer.queue().map((r) => r.method)).toEqual([
          "thread/queue/list",
          "thread/read",
          "thread/read",
        ]);
        expect(peer.daemon.frames.filter((r) => r.params?.threadId)).toMatchObject([
          { method: "thread/resume", params: { threadId: ordinaryThread } },
          { method: "thread/unsubscribe", params: { threadId: ordinaryThread } },
        ]);
        expect(availableLock(join(root, "codex-ordinary", "helper.lock"), "exclusive")).toBe(true);
      } finally {
        await peer.daemon.stop();
      }
    } finally {
      await owned.stop();
      rmSync(root, { recursive: true, force: true });
    }
  },
  15000
);

test
  .skipIf(process.platform !== "darwin")
  .each(["mismatch", "confirmed", "silent", "partial-add", "partial-delete", "lost-retirement"])(
  "ordinary station dispatch keeps the listener check and accounts for %s",
  async (mode) => {
    const { daemonFixture } = await import("./delivery.ts");
    // Keep the Unix socket path within Darwin's limit.
    const root = realpathSync.native(mkdtempSync("/tmp/ab-"));
    try {
      writeFileSync(join(root, "installation-id"), installation, { mode: 0o600 });
      await withOrdinaryHelper(root, "station", async ({ command, events }) => {
        const home = join(root, ".codex");
        const control = join(home, "app-server-control");
        mkdirSync(control);
        const bin = join(root, ".local/bin");
        mkdirSync(bin, { recursive: true });
        const verdict = {
          v: 1,
          listener: mode === "mismatch" ? "mismatched" : "matched",
          holder: "empty",
        };
        writeFileSync(
          join(bin, "codex-instance-manager"),
          `#!${process.execPath}
import { appendFileSync } from "node:fs";
if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["compare-owner","example","${ordinaryThread}","321"])) process.exit(2);
appendFileSync(${JSON.stringify(join(root, "events"))}, "compare-owner\\n");
console.log(${JSON.stringify(JSON.stringify(verdict))});
`,
          { mode: 0o700 }
        );
        const server = daemonFixture(() => home).standIn(
          (method) =>
            method === "thread/resume"
              ? { error: { message: "thread is closing" } }
              : { result: { process: { id: 321 } } },
          join(control, "app-server-control.sock")
        );
        try {
          const report = await command("dispatch-" + mode);
          if (mode === "lost-retirement") {
            const grant = JSON.parse(readFileSync(join(root, "grant"), "utf8"));
            expect(grant.action).toBe("resume");
            const retired = [{ key: grant, outcome: "unknown" }];
            expect(report).toEqual({ result: "dispatch", decisions: 1, retired });
            // A closing refusal warrants another comparison. The unresolved
            // predecessor prevents another send, even through exact recovery.
            expect(events()).toEqual(["compare-owner", "compare-owner"]);
            expect(await command("dispatch-recover")).toEqual({
              result: { status: "retired", outcome: "unknown" },
              action: { address: "codex/ordinary", operation: grant.operation },
              retired,
            });
            expect(await command("dispatch-recover")).toEqual({ status: "ok", actions: [] });
            expect(
              server.requests.filter((r) => r.method.startsWith("thread/")).map((r) => r.method)
            ).toEqual(["thread/loaded/list", "thread/resume", "thread/loaded/list"]);
            return;
          }
          const mismatch = mode === "mismatch";
          const removing = mode === "confirmed" || mode === "partial-delete";
          const partial = mode === "partial-delete";
          const expected = [...inspection, "thread/queue/list", "compare-owner"];
          if (!mismatch)
            expected.push(mode === "partial-add" ? "partial thread/queue/add" : "thread/queue/add");
          if (removing)
            expected.push(
              ...inspection,
              "thread/queue/list",
              partial ? "partial thread/queue/delete" : "thread/queue/delete"
            );
          expect(events()).toEqual(expected);
          expect(server.requests.filter((r) => r.method === "server/diagnostics")).toHaveLength(
            mismatch ? 1 : 2
          );
          expect(server.requests.some((r) => r.method === "thread/resume")).toBe(false);
          expect(report.add).toEqual({
            status: "retired",
            outcome: mismatch ? "unused" : removing ? "confirmed" : "unknown",
          });
          if (removing)
            expect(report.remove).toEqual({
              status: "retired",
              outcome: partial ? "unknown" : "confirmed",
            });
          expect(report.drained).toMatchObject({
            adds: !mismatch && !removing ? 1 : 0,
            removals: partial ? 1 : 0,
            resumes: 0,
          });
          expect(readdirSync(root).includes("posted")).toBe(mode === "silent" || partial);
        } finally {
          await server.stop();
        }
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  15000
);

test.skipIf(process.platform !== "darwin").each(["lock", "executable"])(
  "replacing the %s after one successful inspection fences later launches and survives reopen",
  (target) =>
    fixture((root) =>
      withOrdinaryHelper(root, "pinned", async ({ command, events }) => {
        writeFileSync(join(root, "finish"), "");
        expect(await command(target)).toEqual({ outcome: "Failure" });
        if (target === "lock") {
          const path = join(root, "codex-switch", "helper.lock");
          expect(readFileSync(path, "utf8")).toBe(readFileSync(path + ".old", "utf8"));
          expect(lstatSync(path).ino).not.toBe(lstatSync(path + ".old").ino);
        }
        expect(await command("inspect")).toEqual({
          outcome: target === "lock" ? "unavailable" : "Failure",
        });
        expect(events()).toEqual(inspection);
      })
    ),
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

// Deliberately independent lifetime and journal controls. Opening the journal
// does not imply that a child of the old executor has stopped writing.
function dispatchFixture(pause?: Deferred.Deferred<() => boolean>) {
  const f = residentFixture();
  const { route } = desktopFixture(f);
  return fixedQueue(f.store, { ...route, binding: { ...route.binding, runtime: "codex" } }, pause);
}
const observeDispatch = (action: "add" | "remove", prior: string | null = null) => ({
  status: "ACTION" as const,
  action,
  prior,
  marks: action === "add" ? [digest("message")] : [],
});
const grantDispatch = (key: DispatchKey) =>
  Effect.succeed({
    status: "GRANTED" as const,
    key,
    marks: key.action === "add" ? [digest("message")] : [],
  });

test("fixed dispatch binds the grant to the original and consumes it once", async () => {
  const f = dispatchFixture();
  const a = f.start();
  const wrong = makeDispatchExecutor({ ...f.fixed, threadId: Bun.randomUUIDv7() });
  expect(await run(wrong.execute(observeDispatch("add"), grantDispatch))).toBeUndefined();
  const stale = await run(
    a.execute(observeDispatch("add"), (k) => grantDispatch({ ...k, targetDigest: digest("wrong") }))
  );
  if (!stale || stale === "idle") throw new Error("missing return");
  expect(stale.outcome).toBe("unused");
  await run(a.settled(stale.key));
  const add = await run(
    a.execute(observeDispatch("add", "closed"), (k) =>
      Effect.gen(function* () {
        expect(
          (yield* Effect.result(f.start().execute(observeDispatch("add", "closed"), grantDispatch)))
            ._tag
        ).toBe("Failure");
        return yield* grantDispatch(k);
      })
    )
  );
  if (!add || add === "idle") throw new Error("missing add");
  expect(add.outcome).toBe("confirmed");
  expect(f.late()).toBe(false);
  expect((await run(Effect.result(a.settled(stale.key))))._tag).toBe("Failure");
  expect(await run(a.pending)).toEqual(add.key);
  expect(await run(f.start().recover(add.key))).toEqual(add);
  await run(a.settled(add.key));
  f.listings.length = 0;
  const edited = await run(
    a.execute(observeDispatch("remove", "next"), (k) => {
      f.edit();
      return grantDispatch(k);
    })
  );
  expect(f.listings).toEqual(["cleanup", "cleanup"]);
  if (!edited || edited === "idle") throw new Error("missing removal");
  expect(edited.outcome).toBe("unused");
  await run(a.settled(edited.key));
  f.edit(f.fixed.nudge);
  expect(await run(a.execute(observeDispatch("remove", "later"), grantDispatch))).toBe("idle");
  expect(f.writes()).toBe(1);
});

test("spent observation skips intent, but a changed decision rechecks fresh marks", async () => {
  const f = dispatchFixture();
  const spent = digest("spent");
  const seen: string[][] = [];
  let listed = 0;
  const executor = makeDispatchExecutor({
    ...f.fixed,
    native: {
      ...f.fixed.native,
      openQueue: Effect.map(f.fixed.native.openQueue, (queue) => ({
        ...queue,
        list: (thread: string) =>
          queue.list(thread).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                listed++;
              })
            )
          ),
        covered: (marks: readonly string[]) => {
          expect(listed).toBe(seen.length + 1);
          seen.push([...marks]);
          return marks.every((m) => m === spent);
        },
      })),
    },
  });
  const hint = observeDispatch("add");
  const skip = () => Effect.die("unexpected grant request");
  expect(await run(executor.execute({ ...hint, marks: [spent] }, skip))).toBe("idle");
  expect(await run(executor.pending)).toBeUndefined();
  expect(await run(executor.execute(observeDispatch("remove"), skip))).toBe("idle");
  const terminal = await run(
    executor.execute(hint, (key) =>
      Effect.succeed({ status: "GRANTED" as const, key, marks: [spent] })
    )
  );
  expect(terminal).toMatchObject({ outcome: "unused" });
  expect(seen).toEqual([[spent], hint.marks, [spent]]);
  expect(f.writes()).toBe(0);
});

test("a dispatch too large to retire cannot record intent or request a grant", async () => {
  const f = dispatchFixture();
  // A key can fit the decision request but strand the larger retirement envelope.
  const key: DispatchKey = {
    binding: f.fixed.binding,
    joinId: f.fixed.joinId,
    generation: "",
    operation: Bun.randomUUIDv7(),
    action: "add",
    targetDigest: digest("target"),
    prior: null,
  };
  const decisionBytes = (key: DispatchKey) =>
    Buffer.byteLength(JSON.stringify({ method: "decide", key }));
  const generation = "é".repeat(Math.floor((MAX_DISPATCH_BYTES - decisionBytes(key)) / 2));
  const large = { ...key, generation };
  expect(decisionBytes(large)).toBeLessThanOrEqual(MAX_DISPATCH_BYTES);
  expect(
    Buffer.byteLength(
      JSON.stringify({ method: "retire", terminal: { key: large, outcome: "confirmed" } })
    )
  ).toBeGreaterThan(MAX_DISPATCH_BYTES);
  const executor = makeDispatchExecutor({ ...f.fixed, generation });
  const attempt = executor.execute(observeDispatch("add"), () =>
    Effect.die("unexpected grant request")
  );
  expect((await run(Effect.result(attempt)))._tag).toBe("Failure");
  expect(await run(executor.pending)).toBeUndefined();
  expect(f.writes()).toBe(0);
});

test("a fixed dispatch must use the same lifetime witness as its selected home", async () => {
  const f = dispatchFixture();
  const wrong = makeDispatchExecutor({
    ...f.fixed,
    store: { ...f.fixed.store, shared: () => 42 },
  });
  expect(
    (await run(Effect.result(wrong.execute(observeDispatch("add"), grantDispatch))))._tag
  ).toBe("Failure");
  expect(await run(wrong.pending)).toBeUndefined();
  expect(f.writes()).toBe(0);
});

test("withdrawal or a lost permission cannot revive an old fixed dispatch", async () => {
  for (const lost of [true, false]) {
    const f = dispatchFixture();
    const a = f.start();
    const done = await run(
      a.execute(observeDispatch("add"), (k) => {
        if (lost) return Effect.succeed({ status: "UNKNOWN" as const });
        f.withdraw();
        return grantDispatch(k);
      })
    );
    if (!done || done === "idle") throw new Error("expected a terminal proof");
    expect(done.outcome).toBe("unused");
    expect(await run(f.start().recover(done.key))).toEqual(done);
    expect(f.writes()).toBe(0);
  }
});

test("a restarted fixed executor must fence the helper before returning the old action", async () => {
  const f = dispatchFixture();
  const a = f.start();
  f.block(true);
  expect((await run(Effect.result(a.execute(observeDispatch("add"), grantDispatch))))._tag).toBe(
    "Failure"
  );
  const restart = makeDispatchExecutor({ ...f.fixed, generation: "new-boot" });
  const open = await run(restart.pending);
  if (!open) throw new Error("intent missing");
  expect((await run(Effect.result(restart.recover(open))))._tag).toBe("Failure");
  expect(await run(restart.execute(observeDispatch("add"), grantDispatch))).toBeUndefined();
  f.block(false);
  expect(await run(restart.recover(open))).toEqual({ key: open, outcome: "unknown" });
  expect(f.writes()).toBe(1);
  expect(f.late()).toBe(false);
});

test("a wording update can retire the original add without acquiring cleanup authority", async () => {
  for (const pending of [true, false]) {
    const f = dispatchFixture();
    const original = f.start();
    f.block(pending);
    const result = await run(
      Effect.result(original.execute(observeDispatch("add"), grantDispatch))
    );
    expect(result._tag).toBe(pending ? "Failure" : "Success");
    const key = await run(original.pending);
    if (!key) throw new Error("missing original intent");
    const updated = makeDispatchExecutor({
      ...f.fixed,
      generation: "new-boot",
      nudge: "test revised wording",
      native: { ...f.fixed.native, openQueue: Effect.die("recovery opened a native helper") },
    });
    expect(await run(updated.pending)).toEqual(key);
    if (pending) {
      expect((await run(Effect.result(updated.recover(key))))._tag).toBe("Failure");
      f.block(false);
    }
    expect(await run(updated.recover(key))).toEqual({
      key,
      outcome: pending ? "unknown" : "confirmed",
    });
    await run(updated.settled(key));
    expect(await run(updated.pending)).toBeUndefined();
    expect(await run(updated.execute(observeDispatch("remove", "closed"), grantDispatch))).toBe(
      "idle"
    );
    expect(f.writes()).toBe(1);
    expect(f.late()).toBe(false);
  }
});

test("a changed target, invalid enrollment or different home generation blocks retirement", async () => {
  const f = dispatchFixture();
  f.block(true);
  const original = f.start();
  expect(
    (await run(Effect.result(original.execute(observeDispatch("add"), grantDispatch))))._tag
  ).toBe("Failure");
  const key = await run(original.pending);
  if (!key) throw new Error("missing original intent");
  f.block(false);
  for (const change of [
    { store: { ...f.fixed.store, enrollment: {} } },
    { generationId: "g2" },
    { home: "/other" },
  ]) {
    const invalid = makeDispatchExecutor({ ...f.fixed, ...change });
    expect((await run(Effect.result(invalid.recover(key))))._tag).toBe("Failure");
    expect(await run(original.pending)).toEqual(key);
  }
  await run(
    Effect.scoped(
      Effect.gen(function* () {
        const slot = yield* f.fixed.store.dispatch();
        const raw = slot.read();
        if (!raw) throw new Error("missing stored intent");
        slot.write(raw.replace(digest(f.fixed.nudge), digest("different")));
      })
    )
  );
  expect((await run(Effect.result(original.recover(key))))._tag).toBe("Failure");
  expect(f.writes()).toBe(1);
});

test("interrupting a granted dispatch permanently retires the unused write callback", () =>
  run(
    Effect.gen(function* () {
      const pause = Deferred.makeUnsafe<() => boolean>();
      const f = dispatchFixture(pause);
      const original = yield* Effect.forkChild(
        f.start().execute(observeDispatch("add"), grantDispatch)
      );
      const admit = yield* Deferred.await(pause);
      yield* Fiber.interrupt(original);
      expect(admit()).toBe(false);
      const restart = f.start();
      const pending = yield* restart.pending;
      if (!pending) throw new Error("missing original intent");
      expect(yield* restart.recover(pending)).toEqual({ key: pending, outcome: "unknown" });
      yield* restart.settled(pending);
      expect(admit()).toBe(false);
      expect(f.writes()).toBe(0);
    })
  ));
