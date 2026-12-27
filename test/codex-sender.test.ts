import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { CodexError, type ReservedAdd } from "../resources/native/contract.ts";
import { senderStorage } from "../resources/native/providers/codex/journal.ts";
import {
  type OriginalConnection,
  retainedCodex,
} from "../resources/native/providers/codex/retained.ts";
import {
  type CodexAssignment,
  deliverOnce,
  formatNudge,
  retainedPeer,
  type SenderAuthority,
} from "../services/bus/src/service/modules/wake/model/policy";
import { BusFixture, layerBus } from "./bus-fixture.ts";
import {
  close,
  closing,
  key,
  nudge,
  owner,
  senderFixture,
  serving,
  status,
} from "./codex-sender-fixture.ts";
import { layerJsonl } from "./jsonl-ledger.ts";
import { takeMail } from "./mailbox-reader.ts";
import { ownership } from "./processes.ts";

const run = Effect.runPromise;
const refused = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.result(effect), (r) => {
    expect(r._tag === "Failure" && r.failure).toMatchObject({ _tag: "RecoveryRefused" });
  });
const fixture = async (use: (root: string) => Promise<void>) => {
  const root = mkdtempSync(join(tmpdir(), "bus-sender-"));
  try {
    writeFileSync(join(root, "installation-id"), owner.installation, { mode: 0o600 });
    writeFileSync(join(root, "dispatches"), "", { mode: 0o600 });
    await run(senderFixture(root).enroll);
    await use(root);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
};
const dispatches = (root: string) =>
  readFileSync(join(root, "dispatches"), "utf8").split("\n").filter(Boolean);
const child = async (root: string, cut: string) => {
  const processes = ownership();
  try {
    const proc = processes.parent(
      Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "codex-sender-fixture.ts"),
          root,
          cut,
        ],
        { env: { HOME: root, PATH: process.env.PATH }, stdout: "ignore", stderr: "inherit" }
      )
    );
    const code = await proc.exited;
    if (cut === "contend") expect(code).toBe(0);
    else {
      expect(proc.signalCode).toBe("SIGKILL");
      expect(readFileSync(join(root, "boundary"), "utf8")).toBe(cut);
    }
  } finally {
    await processes.stop();
  }
};
const closed = { ...key, phase: "closed" } as const;
const stillConflicted = (root: string) =>
  run(
    Effect.scoped(
      Effect.gen(function* () {
        const f = senderFixture(root);
        const s = yield* f.open();
        yield* refused(s.send({ ...nudge, operationId: "after-conflict" }));
        f.state.authority = closing;
        expect(yield* s.manage(close)).toEqual(closed);
        expect(yield* s.manage(status)).toEqual(
          drained({
            acceptedPending: null,
            unknownAdds: null,
            activeExecution: null,
            unknownExecution: null,
            unprovenRoutes: null,
          })
        );
      })
    )
  );
const drained = (
  changes: Partial<
    Record<
      "unknownAdds" | "acceptedPending" | "activeExecution" | "unknownExecution" | "unprovenRoutes",
      number | null
    >
  > = {}
) => ({
  ...key,
  phase: "drained" as const,
  current: true as const,
  inventory: {
    acceptedPending: 0,
    unknownAdds: 0,
    activeExecution: 0,
    unknownExecution: 0,
    unprovenRoutes: 0,
    ...changes,
  },
});
function evidence(clientUserMessageId: string) {
  const { operationId, threadId } = nudge;
  const message = { clientUserMessageId, plainText: true, text: formatNudge(nudge.address) };
  const pending = {
    operationId,
    threadId,
    kind: "pending",
    item: { id: "q1", ...message },
  } as const;
  const running = {
    operationId,
    threadId,
    kind: "execution",
    turnId: "turn",
    itemId: "item",
    status: "inProgress",
    ...message,
  } as const;
  const done = { ...running, status: "completed", completedAt: 1 } as const;
  return { pending, running, done };
}

test("a managed wake follows eligible mail across sender reopen, renewal, partial read and replay", () =>
  fixture(async (root) => {
    const layer = layerBus(owner.installation).pipe(
      Layer.provide(layerJsonl(join(root, "ledger.jsonl"))),
      Layer.provide(Layer.merge(BunFileSystem.layer, BunPath.layer))
    );
    await run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        const { address, threadId: session } = nudge;
        const recipient = {
          address,
          session,
          codexThreadId: session,
          runtime: "codex" as const,
          topics: ["quiet"],
          cwd: root,
        };
        const writer = {
          address: "fixture/writer",
          session: "writer",
          runtime: "other" as const,
          cwd: root,
        };
        yield* bus.join(recipient);
        yield* bus.join(writer);
        const mute = (on: boolean) =>
          bus.activity({
            address,
            session,
            operation: Bun.randomUUIDv7(),
            mutes: on ? [{ scope: "topic", topic: "quiet" }] : [],
          });
        yield* mute(true);
        for (const to of ["#quiet", address])
          yield* bus.publish({ from: writer.address, session: writer.session, to: [to], body: to });
        const pass = Effect.scoped(
          Effect.gen(function* () {
            const f = senderFixture(root);
            const sender = yield* f.open(
              Effect.succeed({
                ...f.peer,
                openQueue: Effect.map(f.peer.openQueue, (q) => ({
                  ...q,
                  addReserved: (id, text, reservation) =>
                    q.addReserved(id, text, reservation).pipe(
                      Effect.map((item) => ({
                        ...item,
                        id: "queue-" + reservation.clientUserMessageId,
                      }))
                    ),
                })),
                // An independent receipt from the original connection for every completed nudge.
                inspect: (sent) =>
                  Effect.succeed({
                    complete: true,
                    unprovenRoutes: 0,
                    observations: sent.map((row) => ({
                      ...evidence(row.clientUserMessageId).done,
                      operationId: row.operationId,
                      turnId: row.operationId,
                    })),
                  }),
              })
            );
            const { binding } = yield* bus.observeWake({ address, session });
            const peer = (yield* bus.localPeers).find((p) => p.address === address);
            if (!peer) throw new Error("missing holder");
            const home = { kind: "managed" as const, owner, sender };
            const route: CodexAssignment = { home, binding, joinId: peer.joinId };
            const homes = new Map([[session, home]]);
            yield* deliverOnce(
              bus,
              { inventory: () => ({ homes, assignments: [route] }) },
              new Map()
            );
          })
        );
        yield* pass;
        yield* bus.join(recipient);
        yield* pass;
        expect(dispatches(root)).toHaveLength(1);
        yield* mute(false);
        yield* pass; // A newly eligible, older ID, at the same cursor.
        yield* mute(true);
        yield* pass;
        yield* mute(false);
        yield* pass;
        expect(dispatches(root)).toHaveLength(2);
        expect((yield* takeMail(bus, address, session, 1)).map((m) => m.body)).toEqual(["#quiet"]);
        yield* pass;
        expect(dispatches(root)).toHaveLength(3);
        expect((yield* takeMail(bus, address, session)).map((m) => m.body)).toEqual([address]);
        yield* pass;
        expect(dispatches(root)).toHaveLength(3);
        yield* bus.join({ ...recipient, replay: true });
        yield* pass;
        expect(new Set(dispatches(root)).size).toBe(4);
      }).pipe(Effect.provide(layer))
    );
  }));

const binding = {
  address: nudge.address,
  session: nudge.threadId,
  runtime: "codex" as const,
  installation: owner.installation,
  incarnation: "ledger",
  run: "run",
};
const pendingMail = { cursor: 1, messages: [{ id: "a", ts: "now", to: [nudge.address] }] };

test("a reopened sweep can recover a late receipt for unchanged mail before the native row disappears", () =>
  fixture(async (root) => {
    const f = senderFixture(root);
    await run(
      Effect.scoped(
        Effect.gen(function* () {
          const sender = yield* f.open(
            Effect.succeed({
              ...f.peer,
              openQueue: Effect.map(f.peer.openQueue, (q) => ({
                ...q,
                addReserved: (id, text, reservation) =>
                  q
                    .addReserved(id, text, reservation)
                    .pipe(
                      Effect.andThen(
                        Effect.fail(new CodexError({ method: "add", message: "lost reply" }))
                      )
                    ),
              })),
            })
          );
          yield* sender.wake(owner, binding, pendingMail, () => true);
        })
      )
    );
    const [client] = dispatches(root);
    if (!client) throw new Error("no native dispatch");
    await run(
      Effect.scoped(
        Effect.gen(function* () {
          const next = senderFixture(root);
          let pending = true;
          const sender = yield* next.open(
            Effect.succeed({
              ...next.peer,
              inspect: (sent) =>
                Effect.succeed({
                  complete: true,
                  unprovenRoutes: 0,
                  observations: sent.map(({ operationId }) => ({
                    ...(pending ? evidence(client).pending : evidence(client).done),
                    operationId,
                  })),
                }),
            })
          );
          yield* sender.wake(owner, binding, pendingMail, () => true);
          pending = false;
          next.state.authority = closing;
          yield* sender.manage(close);
          expect(yield* sender.manage(status)).toEqual(drained());
          expect(dispatches(root)).toEqual([client]);
        })
      )
    );
  }));

test.each(["writer", "holding"])(
  "a proven refusal before the write by the %s leaves the mail eligible under a fresh assignment",
  (source) =>
    fixture(async (root) => {
      const f = senderFixture(root);
      let assigned = true;
      let issued = false;
      const original: OriginalConnection = {
        ownerId: owner.ownerId,
        assigned: () => source !== "writer" || assigned,
        async request(method, _params, admit) {
          if (method === "thread/queue/list" && admit()) return { data: [], nextCursor: null };
          if (method === "thread/queue/add") {
            assigned = false;
            issued = admit();
          }
          throw new Error("refused");
        },
      };
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const sender = yield* f.open(
              Effect.succeed(
                retainedPeer(
                  retainedCodex(original),
                  () => serving,
                  () => 0
                )
              )
            );
            yield* refused(
              sender.wake({ ...owner, ownerId: "b".repeat(64) }, binding, pendingMail, () => true)
            );
            yield* refused(
              sender.wake(owner, binding, pendingMail, () => source !== "holding" || assigned)
            );
            expect(assigned).toBe(false);
            expect(issued).toBe(false);
          })
        )
      );
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const next = senderFixture(root);
            const sender = yield* next.open();
            yield* sender.wake(owner, binding, pendingMail, () => true);
            yield* sender.wake(owner, binding, pendingMail, () => true);
            expect(dispatches(root)).toHaveLength(1);
          })
        )
      );
    })
);

test.each(["reserved", "accepted", "receipted"])(
  "writer death at %s never reissues the add",
  (cut) =>
    fixture(async (root) => {
      await child(root, cut);
      const sent = dispatches(root);
      const receipted = cut === "receipted";
      expect(sent).toHaveLength(cut === "reserved" ? 0 : 1);
      const writer = senderFixture(root);
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const s = yield* writer.open();
            expect(yield* s.send(nudge)).toBe(receipted ? "accepted" : "uncertain");
            yield* refused(s.send({ ...nudge, address: "another" }));
            yield* refused(s.send({ ...nudge, operationId: "fresh-id" }));
            if (cut === "accepted" && sent[0]) {
              const { running, done } = evidence(sent[0]);
              writer.state.observations = [{ ...running, itemId: "live" }];
              yield* refused(s.send({ ...nudge, operationId: "during-turn" }));
              writer.state.observations = [done];
              yield* refused(s.send({ ...nudge, operationId: "after-turn" }));
              writer.state.observations = [];
            }
            writer.state.authority = { ...closing, priorWorkSettled: false };
            expect(yield* s.manage(close)).toEqual(closed);
            expect(yield* s.manage(status)).toEqual({ ...closed, current: true });
            writer.state.authority = closing;
            const sample = s.manage(status);
            expect(yield* sample).toEqual(
              drained(receipted ? { unknownExecution: 1 } : { unknownAdds: 1 })
            );
            expect(writer.state.inspected).toHaveLength(1);
            if (!sent[0]) return;
            expect(writer.state.inspected).toEqual(sent);
            const { pending, running, done } = evidence(sent[0]);
            if (!receipted) {
              writer.state.observations = [done];
              expect(yield* sample).toEqual(drained({ unknownAdds: 1 }));
              return;
            }
            writer.state.observations = [pending];
            expect(yield* sample).toEqual(drained({ acceptedPending: 1 }));
            writer.state.observations = [pending, running];
            yield* refused(sample);
            writer.state.observations = [running];
            expect(yield* sample).toEqual(drained({ activeExecution: 1 }));
            writer.state.observations = [];
            expect(yield* sample).toEqual(drained({ unknownExecution: 1 }));
            writer.state.observations = [done];
            expect(yield* sample).toEqual(drained());
          })
        )
      );
      const restarted = senderFixture(root);
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const s = yield* restarted.open();
            yield* refused(s.send({ ...nudge, operationId: "after-close" }));
            restarted.state.authority = closing;
            expect(yield* s.manage(close)).toEqual(closed);
            expect(yield* s.manage(status)).toEqual(drained(receipted ? {} : { unknownAdds: 1 }));
            if (cut === "accepted" && sent[0]) {
              restarted.state.observations = [{ ...evidence(sent[0]).done, turnId: "another" }];
              yield* refused(s.manage(status));
            } else if (receipted && sent[0]) {
              restarted.state.observations = [{ ...evidence(sent[0]).done, itemId: "another" }];
              yield* refused(s.manage(status));
            }
          })
        )
      );
      if (cut === "accepted" || receipted) await stillConflicted(root);
      expect(dispatches(root)).toEqual(sent);
    }),
  15000
);

test.each(["sealed", "published"])(
  "writer death at %s keeps the immutable close",
  (cut) =>
    fixture(async (root) => {
      await child(root, cut);
      const path = join(root, ".home-v1.desk.g1.closed");
      expect(existsSync(path)).toBe(cut === "published");
      const writer = senderFixture(root);
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const s = yield* writer.open();
            yield* refused(s.send(nudge));
            writer.state.authority = { ...closing, attemptId: "changed" };
            yield* refused(s.manage({ ...close, attemptId: "changed" }));
            writer.state.authority = closing;
            if (cut === "sealed") yield* refused(s.manage(status));
            else expect(yield* s.manage(status)).toEqual(drained());
            expect(yield* s.manage(close)).toEqual(closed);
            expect(yield* s.manage(close)).toEqual(closed);
            expect(yield* s.manage(status)).toEqual(drained());
          })
        )
      );
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        version: 1,
        installation: owner.installation,
        ...closed,
      });
      expect(dispatches(root)).toEqual([]);
    }),
  15000
);

test("an idle sender reports the owner's current route uncertainty and rejects a revision change", () =>
  fixture(async (root) => {
    const writer = senderFixture(root);
    let replace = false;
    const { state, peer } = writer;
    await run(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* writer.open(
            Effect.succeed({
              ...peer,
              inspect: (ids, current) =>
                peer.inspect(ids, current).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      if (replace) state.authority = { ...closing, revision: 7 };
                    })
                  )
                ),
            })
          );
          state.authority = closing;
          state.unprovenRoutes = 1;
          yield* s.manage(close);
          const sample = s.manage(status);
          expect(yield* sample).toEqual(drained({ unprovenRoutes: 1 }));
          state.authority = { ...closing, revision: 3 };
          state.unprovenRoutes = null;
          expect(yield* sample).toEqual(drained({ unprovenRoutes: null }));
          state.authority = { ...closing, revision: 4 };
          state.unprovenRoutes = 0;
          state.complete = false;
          yield* refused(sample);
          state.complete = true;
          expect(yield* sample).toEqual(drained());
          state.authority = { ...closing, revision: 5, ownerId: "f".repeat(64) };
          yield* refused(sample);
          state.authority = { ...closing, revision: 6 };
          replace = true;
          yield* refused(sample);
          replace = false;
          expect(yield* sample).toEqual(drained());
        })
      )
    );
  }));

test.each(["interrupt", "close", "reply"])(
  "closing across a reserved write preserves its outcome (%s)",
  (mode) =>
    fixture(async (root) => {
      const writer = senderFixture(root);
      const entered = Deferred.makeUnsafe<ReservedAdd>();
      const fenced = Deferred.makeUnsafe<void>();
      const reply = Deferred.makeUnsafe<void>();
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const s = yield* writer.open(
              Effect.succeed({
                ...writer.peer,
                admission: {
                  ...writer.gate.admission,
                  close: writer.gate.admission.close.pipe(
                    Effect.andThen(Deferred.succeed(fenced, undefined)),
                    Effect.asVoid
                  ),
                },
                openQueue: Effect.andThen(
                  writer.gate.acquire,
                  Effect.succeed({
                    ...writer.queue,
                    addReserved: (thread: string, text: string, r: ReservedAdd) =>
                      Effect.gen(function* () {
                        const receipt =
                          mode === "reply"
                            ? yield* writer.queue.addReserved(thread, text, r)
                            : undefined;
                        yield* Deferred.succeed(entered, r);
                        if (!receipt) return yield* Effect.never;
                        yield* Deferred.await(reply);
                        return receipt;
                      }),
                  })
                ),
              })
            );
            const send = yield* Effect.forkChild(s.send(nudge));
            const reservation = yield* Deferred.await(entered);
            if (mode !== "interrupt") {
              writer.state.authority = closing;
              const retiring = yield* Effect.forkChild(s.manage(close));
              yield* Deferred.await(fenced);
              expect(writer.gate.admission.isDrained()).toBe(false);
              expect(reservation.admit()).toBe(false);
              if (mode === "reply") {
                yield* Deferred.succeed(reply, undefined);
                expect(yield* Fiber.join(send)).toBe("accepted");
              } else yield* Fiber.interrupt(send);
              expect(yield* Fiber.join(retiring)).toEqual(closed);
            } else {
              yield* Fiber.interrupt(send);
              expect(reservation.admit()).toBe(false);
              expect(yield* s.send(nudge)).toBe("uncertain");
              writer.state.authority = closing;
              yield* s.manage(close);
            }
            expect(yield* s.manage(status)).toEqual(
              drained(mode === "reply" ? { unknownExecution: 1 } : { unknownAdds: 1 })
            );
          })
        )
      );
      expect(dispatches(root)).toHaveLength(mode === "reply" ? 1 : 0);
    })
);

test("a contradictory receipt during service still allows the original owner to close", () =>
  fixture(async (root) => {
    const f = senderFixture(root);
    await run(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* f.open();
          expect(yield* s.send(nudge)).toBe("accepted");
          // The synthetic peer reuses q1 for a different thread and client.
          yield* refused(s.send({ ...nudge, threadId: "t-2", operationId: "op-2" }));
          yield* refused(s.send({ ...nudge, threadId: "t-3", operationId: "op-3" }));
        })
      )
    );
    await stillConflicted(root);
    expect(dispatches(root)).toHaveLength(2);
  }));

test(
  "the original owner resolves a late add after sender death without dispatching a second time",
  () =>
    fixture(async (root) => {
      await child(root, "forwarded");
      const clientId = dispatches(root)[0];
      if (!clientId) throw new Error("no dispatch");
      const input = [{ type: "text", text: formatNudge(nudge.address), text_elements: [] }];
      const row = { id: "q1", clientUserMessageId: clientId, input };
      const turn = {
        id: "turn",
        status: "completed",
        completedAt: 1,
        itemsView: "full",
        items: [{ type: "userMessage", id: "item-0", clientId, content: input }],
      };
      const active = {
        ...turn,
        status: "inProgress",
        completedAt: null,
        items: [{ type: "userMessage", id: "live-id", clientId, content: input }],
      };
      const pending: { data: unknown[]; nextCursor: string | null } = {
        data: [],
        nextCursor: null,
      };
      const history: { data: unknown[]; nextCursor: string | null } = {
        data: [],
        nextCursor: null,
      };
      let authority: SenderAuthority = { ...closing, priorWorkSettled: false };
      let calls = 0;
      let newAdds = 0;
      let changeOwner = false;
      let changeAtCommit = false;
      const storage = senderStorage(root);
      const changing = {
        ...storage,
        claim: (key: string) =>
          storage.claim(key).pipe(
            Effect.map((journal) => ({
              ...journal,
              commit: (...args: Parameters<typeof journal.commit>) => {
                if (changeAtCommit && args[0].has(nudge.operationId))
                  authority = { ...closing, revision: 5 };
                return journal.commit(...args);
              },
            }))
          ),
      };
      const original: OriginalConnection = {
        ownerId: owner.ownerId,
        assigned: (thread) => thread === nudge.threadId,
        async request(method, params, admit) {
          calls++;
          if (method === "thread/queue/add") newAdds++;
          if (params.threadId !== nudge.threadId || params.cursor !== null || !admit())
            throw new Error("unexpected request");
          if (method === "thread/queue/list") return pending;
          if (method !== "thread/turns/list" || params.itemsView !== "full")
            throw new Error("expected original writer's full turns");
          if (changeOwner) authority = { ...closing, revision: 4 };
          return history;
        },
      };
      const reopen = () =>
        senderFixture(root, undefined, changing).open(
          Effect.succeed(
            retainedPeer(
              retainedCodex(original),
              () => authority,
              () => 0
            )
          )
        );
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const s = yield* reopen();
            yield* refused(s.send(nudge));
            yield* s.manage(close);
            expect(yield* s.manage(status)).toEqual({ ...closed, current: true });
            expect(calls).toBe(0);
            pending.data = [row];
            authority = { ...closing, revision: 3 };
            changeOwner = true;
            yield* refused(s.manage(status));
            expect(calls).toBe(2);
            changeOwner = false;
            changeAtCommit = true;
            yield* refused(s.manage(status));
            expect(authority.revision).toBe(5);
          })
        )
      );
      // Each new sample reopens the real journal with a new local admission gate.
      const sample = Effect.suspend(reopen).pipe(
        Effect.flatMap((sender) => sender.manage(status)),
        Effect.scoped
      );
      changeAtCommit = false;
      pending.data = [];
      expect(await run(sample)).toEqual(drained({ unknownAdds: 1 }));
      pending.data = [row];
      pending.nextCursor = "another";
      await run(refused(sample));
      pending.nextCursor = null;
      // This may be the only time the lost queue ID is visible.
      history.data = [active];
      await run(refused(sample));
      await run(refused(sample));

      pending.data = [];
      history.data = [];
      expect(await run(sample)).toEqual(drained({ unknownExecution: 1 }));
      history.data = [{ ...turn, status: "interrupted", completedAt: null }];
      await run(refused(sample));
      history.data = [{ ...turn, itemsView: "summary" }];
      await run(refused(sample));
      // Live and reconstructed history can identify the same user item differently.
      history.data = [active];
      expect(await run(sample)).toEqual(drained({ activeExecution: 1 }));
      history.data = [turn];
      history.nextCursor = "earlier";
      await run(refused(sample));
      history.nextCursor = null;
      expect(await run(sample)).toEqual(drained());

      history.data = [{ ...active, items: [] }];
      await run(refused(sample));
      history.data = [{ ...turn, items: [{ ...active.items[0], clientId: "unrelated" }] }];
      await run(refused(sample));
      history.data = [turn];
      expect(await run(sample)).toEqual(drained());
      // A reused physical ID cannot hide behind a different client after completion.
      pending.data = [{ ...row, clientUserMessageId: "other" }];
      await run(refused(sample));
      await stillConflicted(root);
      expect(dispatches(root)).toEqual([clientId]);
      expect(newAdds).toBe(0);
    }),
  15000
);

test.each(["reassigned", "duplicated"])(
  "a %s terminal user item stays in conflict after reopening",
  (caseName) =>
    fixture(async (root) => {
      const f = senderFixture(root);
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const sender = yield* f.open();
            expect(yield* sender.send(nudge)).toBe("accepted");
            f.state.authority = closing;
            yield* sender.manage(close);
            const [clientId] = dispatches(root);
            if (!clientId) throw new Error("missing dispatch");
            f.state.observations = [evidence(clientId).done];
            expect(yield* sender.manage(status)).toEqual(drained());
          })
        )
      );
      const clientId = dispatches(root)[0];
      const item = {
        type: "userMessage",
        id: "item",
        clientId,
        content: [{ type: "text", text: formatNudge(nudge.address), text_elements: [] }],
      };
      const items =
        caseName === "reassigned"
          ? [{ ...item, clientId: "different" }]
          : [item, { ...item, id: "other" }];
      const turn = { id: "turn", itemsView: "full", status: "completed", completedAt: 1, items };
      const native = retainedCodex({
        ownerId: owner.ownerId,
        assigned: (id) => id === nudge.threadId,
        async request(method, _params, admit) {
          if (!admit() || method === "thread/queue/add") throw new Error("unexpected request");
          return { data: method === "thread/turns/list" ? [turn] : [], nextCursor: null };
        },
      });
      const peer = retainedPeer(
        native,
        () => closing,
        () => 0
      );
      await run(
        Effect.scoped(
          Effect.flatMap(senderFixture(root).open(Effect.succeed(peer)), (s) =>
            refused(s.manage(status))
          )
        )
      );
      await stillConflicted(root);
    })
);

test("two original writers can share a thread ID without sharing authority", () =>
  fixture(async (root) => {
    let authority: SenderAuthority = serving;
    const other = "b".repeat(64);
    const calls: string[] = [];
    const connect = (ownerId: string) =>
      retainedPeer(
        retainedCodex({
          ownerId,
          assigned: (id) => id === nudge.threadId,
          async request(method, params, admit) {
            calls.push(`${ownerId} ${method}`);
            if (!admit()) throw new Error("not admitted");
            if (method === "thread/queue/list") return { data: [], nextCursor: null };
            if (method === "thread/queue/add") return { queuedSubmission: { ...params, id: "q1" } };
            throw new Error("unexpected request");
          },
        }),
        () => authority,
        () => 0
      );
    const f = senderFixture(root);
    await run(Effect.scoped(refused(f.open(Effect.succeed(connect(other))))));
    expect(calls).toEqual([]);
    const peer = connect(owner.ownerId);
    expect(peer.current()).toEqual(serving);
    authority = { ...serving, revision: 2, ownerId: other };
    expect(peer.current()).toBeUndefined();
    authority = { ...serving, revision: 3 };
    expect(peer.current()).toEqual(authority);
    expect(
      await run(Effect.scoped(Effect.flatMap(f.open(Effect.succeed(peer)), (s) => s.send(nudge))))
    ).toBe("accepted");
    expect(calls).toEqual([
      `${owner.ownerId} thread/queue/list`,
      `${owner.ownerId} thread/queue/add`,
    ]);
  }));

test(
  "exclusive enrollment survives a competing process and refuses damaged or absent state",
  () =>
    fixture(async (root) => {
      const journal = join(root, "sender.sqlite");
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const f = senderFixture(root);
            yield* refused(f.enroll);
            const substitute = { ...owner, ownerId: "e".repeat(64) };
            f.state.authority = { ...serving, ...substitute };
            yield* refused(f.open(undefined, substitute));
            f.state.authority = undefined;
            yield* refused(f.open());
            const ownerWriter = senderFixture(root);
            const s = yield* ownerWriter.open();
            yield* refused(senderFixture(root).open());
            yield* Effect.promise(() => child(root, "contend"));
            expect(yield* s.send(nudge)).toBe("accepted");
          })
        )
      );
      chmodSync(journal, 0o644);
      await run(Effect.scoped(refused(senderFixture(root).open())));
      chmodSync(journal, 0o600);
      writeFileSync(journal, "damaged");
      await run(Effect.scoped(refused(senderFixture(root).open())));
      rmSync(journal);
      await run(Effect.scoped(refused(senderFixture(root).open())));
      expect(existsSync(journal)).toBe(false);
      expect(dispatches(root)).toHaveLength(1);
    }),
  15000
);
