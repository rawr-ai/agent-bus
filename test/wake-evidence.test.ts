import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Message } from "@agent-bus/protocol/messages";
import { WakeEnvelope } from "@agent-bus/protocol/paired";
import {
  Ledger,
  type LocatedSlice,
  type WakeDispatch,
  type WakeScanInput,
} from "@agent-bus/store/contract";
import { Deferred, Effect, Exit, Fiber, Schema, Scope, Stream } from "effect";
import type { ServeBinding } from "../resources/installation/contract.ts";
import {
  attachRequester,
  listenForEvidence,
} from "../resources/store/providers/fluree/wake-evidence.ts";
import { messageIri } from "../services/bus/src/service/model/policy/entry-identity.ts";
import { bindWakeEvidence } from "../services/bus/src/service/model/policy/paired-scan.ts";

const serving = "70400000-0000-4000-8000-000000000001";
const requesting = "70400000-0000-4000-8000-000000000002";
const other = "70400000-0000-4000-8000-000000000003";
const incarnation = "bgenesis";
const committed = "bpinned";
const changed = "brewritten";
const binding: ServeBinding = {
  version: 1,
  installation: serving,
  url: "http://127.0.0.1:1",
  ledger: "wake-test:main",
  incarnation,
  era: 1,
  anchor: { head: 1, commit: incarnation },
};
const input: WakeScanInput = {
  from: 11,
  cut: { incarnation, head: 4513 },
  address: "codex/target",
  topics: ["reviews"],
};
const basis = "test mailbox basis";
const ts = "2026-12-20T00:00:00.000Z";

const entry = (serial: number, end: number, to: string[], pierce?: string[]) => {
  const id = `019b0000-0000-7000-8000-${String(serial).padStart(12, "0")}`;
  return {
    subject: messageIri(id),
    end,
    message: new Message({
      id,
      ts,
      from: "codex/sender",
      kind: "message",
      body: "Private mailbox carrier",
      to,
      ...(pierce === undefined ? {} : { pierce }),
    }),
  };
};
const direct = entry(1, 22, [input.address], [input.address]);
const topic = entry(2, 4512, ["#reviews"]);
const unrelated = entry(3, 4510, ["codex/unrelated"]);
const slice: LocatedSlice = { entries: [direct, unrelated, topic], next: input.cut.head };

const evidence = {
  raw: slice,
  typed: slice.entries.map(({ subject, end, message: { id, from, to } }) => ({
    subject,
    end,
    routing: { id, from, to },
  })),
};
const unsupported = () => Effect.die(new Error("Unexpected fixture ledger operation"));
const fixture = (overrides: Partial<Ledger["Service"]> = {}) =>
  Ledger.of({
    instance: incarnation,
    append: unsupported,
    guardedPoint: unsupported,
    appendGuarded: unsupported,
    read: unsupported,
    readAt: unsupported,
    mailboxEvidenceAt: () => Effect.succeed(evidence),
    mailboxAdvanceAt: () => Effect.succeed({ _tag: "Reuse" }),
    end: unsupported(),
    changes: Stream.empty,
    presenceAt: unsupported,
    ownershipEraAt: unsupported,
    sourceCommitAt: () => Effect.succeed(committed),
    admit: unsupported,
    mailboxAt: unsupported,
    mailboxReceiptAt: unsupported,
    admitWithStart: unsupported,
    appendMailboxAck: unsupported,
    appendCommand: unsupported,
    readCommand: unsupported,
    log: unsupported,
    direct: unsupported,
    readEntry: unsupported,
    ...overrides,
  });

const withRoot = <A, E>(scenario: (root: string) => Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.acquireRelease(
        Effect.sync(() => mkdtempSync("/tmp/ab-evidence-")),
        (root) => Effect.sync(() => rmSync(root, { recursive: true, force: true }))
      ).pipe(
        Effect.tap((root) =>
          Effect.sync(() =>
            writeFileSync(join(root, "key"), `${randomBytes(32).toString("hex")}\n`, {
              mode: 0o600,
              flag: "wx",
            })
          )
        ),
        Effect.flatMap(scenario),
        Effect.timeout("3 seconds")
      )
    )
  );

// Isolate the signed socket protocol from the full plugin integration in habitat-mailbox.
const dispatch =
  (scan: ReturnType<typeof bindWakeEvidence>): WakeDispatch =>
  async (request) => {
    const { from, cut, address, topics, commit } = Schema.decodeUnknownSync(WakeEnvelope)(
      await request.json(),
      { onExcessProperty: "error" }
    );
    return Response.json(
      await Effect.runPromise(scan({ from, cut, address, topics }, commit), {
        signal: request.signal,
      })
    );
  };
const unrestricted = { instance: binding.incarnation, history: { unfiltered: true } };
const serve = (root: string, ledger: Ledger["Service"]) =>
  listenForEvidence(
    { ...unrestricted, instance: ledger.instance },
    binding,
    { root, role: "serve", peer: requesting },
    dispatch(bindWakeEvidence(ledger))
  );

const requester = (root: string, installation = requesting, peer = serving) =>
  attachRequester(
    unrestricted,
    {
      ...binding,
      installation,
    },
    { root, role: "request", peer }
  );

const scan = (
  ledger: Pick<Ledger["Service"], "remoteWakeScan">,
  cut = input.cut,
  commit = committed
) => (ledger.remoteWakeScan ?? unsupported)({ ...input, cut }, commit, basis);

test("returns the complete routing projection at the requested cut and releases its socket", () =>
  withRoot((root) =>
    Effect.gen(function* () {
      const socket = join(root, "scan.sock");
      writeFileSync(join(root, "unrelated"), "preserve me", { flag: "wx" });
      const checked: Array<WakeScanInput["cut"]> = [];
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* serve(
            root,
            fixture({
              sourceCommitAt: (cut) =>
                Effect.sync(() => {
                  checked.push(cut);
                  return committed;
                }),
              mailboxEvidenceAt: (from, cut) =>
                Effect.sync(() => {
                  expect({ from, cut }).toEqual({ from: input.from, cut: input.cut });
                  return evidence;
                }),
            })
          );
          expect(lstatSync(socket).isSocket()).toBe(true);
          expect(yield* scan(yield* requester(root))).toEqual({
            routes: [
              {
                end: direct.end,
                message: {
                  id: direct.message.id,
                  ts,
                  to: [input.address],
                  pierce: [input.address],
                },
              },
              { end: topic.end, message: { id: topic.message.id, ts, to: ["#reviews"] } },
            ],
            upper: unrelated.subject,
          });
        })
      );
      expect(checked).toEqual([input.cut, input.cut]);
      expect(existsSync(socket)).toBe(false);
      expect(readdirSync(root).sort()).toEqual(["key", "unrelated"]);
    })
  ));

test("refuses a different installation, expected peer, or incarnation before scanning", () =>
  withRoot((root) =>
    Effect.gen(function* () {
      let reads = 0;
      let calls = 0;
      const ledger = fixture({
        mailboxEvidenceAt: () =>
          Effect.sync(() => {
            reads++;
            return evidence;
          }),
      });
      const handle = bindWakeEvidence(ledger);
      yield* listenForEvidence(
        unrestricted,
        binding,
        { root, role: "serve", peer: requesting },
        dispatch((range, commit) => {
          calls++;
          expect(range).toEqual({ ...input, cut: range.cut });
          return handle(range, commit);
        })
      );
      const wrongRequester = yield* requester(root, other);
      const wrongServer = yield* requester(root, requesting, other);
      const original = yield* requester(root);
      expect((yield* Effect.flip(scan(wrongRequester)))._tag).toBe("LedgerError");
      expect((yield* Effect.flip(scan(wrongServer)))._tag).toBe("LedgerError");
      expect(calls).toBe(0);
      expect(
        (yield* Effect.flip(scan(original, { ...input.cut, incarnation: "bother" })))._tag
      ).toBe("LedgerError");
      expect(reads).toBe(0);
      expect((yield* scan(original)).routes).toHaveLength(2);
      expect(calls).toBe(2);
      expect(reads).toBe(1);
    })
  ));

test("leaves a pre-existing socket path alone when acquisition is refused", () =>
  withRoot((root) =>
    Effect.gen(function* () {
      const path = join(root, "scan.sock");
      writeFileSync(path, "another owner's file", { flag: "wx" });
      expect((yield* Effect.flip(serve(root, fixture())))._tag).toBe("LedgerError");
      expect(readFileSync(path, "utf8")).toBe("another owner's file");
    })
  ));

test("refuses a commit mismatch both before and after reconciling the range", () =>
  withRoot((root) =>
    Effect.gen(function* () {
      let reads = 0;
      yield* serve(
        root,
        fixture({
          sourceCommitAt: () => Effect.sync(() => (reads === 0 ? committed : changed)),
          mailboxEvidenceAt: () =>
            Effect.sync(() => {
              reads++;
              return evidence;
            }),
        })
      );
      const client = yield* requester(root);
      expect((yield* Effect.flip(scan(client, input.cut, changed)))._tag).toBe("LedgerError");
      expect(reads).toBe(0);
      expect((yield* Effect.flip(scan(client)))._tag).toBe("LedgerError");
      expect(reads).toBe(1);
      expect((yield* scan(client, input.cut, changed)).routes).toHaveLength(2);
      expect(reads).toBe(2);
    })
  ));

test("withholds the earlier valid routes when a later candidate has no carrier", () =>
  withRoot((root) =>
    Effect.gen(function* () {
      let reads = 0;
      yield* serve(
        root,
        fixture({
          mailboxEvidenceAt: () =>
            Effect.sync(() => {
              reads++;
              return { ...evidence, raw: { ...slice, entries: [direct, unrelated] } };
            }),
        })
      );
      const result = yield* Effect.flip(scan(yield* requester(root)));
      expect(result._tag).toBe("LedgerError");
      expect(reads).toBe(1);
    })
  ));

test("cancels the provider scan when the requesting fiber disconnects", () =>
  withRoot((root) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      let reads = 0;
      yield* serve(
        root,
        fixture({
          mailboxEvidenceAt: () =>
            Effect.suspend(() => {
              reads++;
              return reads === 1
                ? Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() => Deferred.succeed(stopped, undefined))
                  )
                : Effect.succeed(evidence);
            }),
        })
      );
      const client = yield* requester(root);
      const scanning = yield* Effect.forkChild(scan(client));
      yield* Deferred.await(started);
      expect(reads).toBe(1);
      expect(yield* Deferred.isDone(stopped)).toBe(false);
      yield* Fiber.interrupt(scanning);
      expect(Exit.hasInterrupts(yield* Fiber.await(scanning))).toBe(true);
      yield* Deferred.await(stopped);
      expect((yield* scan(client)).routes).toHaveLength(2);
      expect(reads).toBe(2);
    })
  ));

test("overlapping scans from one writer take turns and an interrupted waiter never reaches the provider", () =>
  withRoot((root) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const starts: number[] = [];
      yield* serve(
        root,
        fixture({
          mailboxEvidenceAt: (from) =>
            Effect.gen(function* () {
              starts.push(from);
              if (from === input.from) {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
              }
              return evidence;
            }),
        })
      );
      const client = yield* requester(root);
      const run = client.remoteWakeScan ?? unsupported;
      const first = yield* Effect.forkChild(scan(client));
      yield* Deferred.await(started);
      const cancelled = yield* Effect.forkChild(run({ ...input, from: 12 }, committed, basis), {
        startImmediately: true,
      });
      const next = yield* Effect.forkChild(
        run({ ...input, from: 13, address: "codex/unrelated", topics: [] }, committed, basis),
        { startImmediately: true }
      );
      // An independent requester cannot displace the in-flight scan.
      expect((yield* Effect.flip(scan(yield* requester(root))))._tag).toBe("LedgerError");
      yield* Fiber.interrupt(cancelled);
      expect(Exit.hasInterrupts(yield* Fiber.await(cancelled))).toBe(true);
      expect(starts).toEqual([11]);
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(first)).routes.map((r) => r.message.id)).toEqual([
        direct.message.id,
        topic.message.id,
      ]);
      expect((yield* Fiber.join(next)).routes.map((r) => r.message.id)).toEqual([
        unrelated.message.id,
      ]);
      expect(starts).toEqual([11, 13]);
    })
  ));

test("closing the provider scope waits for an active scan to stop", () =>
  withRoot((root) =>
    Effect.gen(function* () {
      const owner = yield* Scope.fork(yield* Scope.Scope);
      const started = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      yield* serve(
        root,
        fixture({
          mailboxEvidenceAt: () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(stopped, undefined))
            ),
        })
      ).pipe(Scope.provide(owner));
      const client = yield* requester(root);
      const scanning = yield* Effect.forkChild(scan(client));
      yield* Deferred.await(started);
      yield* Scope.close(owner, Exit.void);
      expect(yield* Deferred.isDone(stopped)).toBe(true);
      expect((yield* Effect.flip(Fiber.join(scanning)))._tag).toBe("LedgerError");
      expect(existsSync(join(root, "scan.sock"))).toBe(false);
    })
  ));

test("an authenticated empty answer cannot be replayed against a fresh scan", () =>
  withRoot((root) =>
    Effect.gen(function* () {
      yield* serve(root, fixture());
      const local = join(root, "requester");
      mkdirSync(local, { mode: 0o700 });
      writeFileSync(join(local, "key"), readFileSync(join(root, "key")), { mode: 0o600 });
      const unix = join(local, "scan.sock");
      let previous: Response | undefined;
      const requests: string[] = [];
      const replies: string[] = [];
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            unix,
            async fetch(req) {
              const body = await req.text();
              requests.push(body);
              if (previous) {
                const replay = previous;
                previous = undefined;
                return replay;
              }
              const response = await fetch(req.url, {
                unix: join(root, "scan.sock"),
                method: "POST",
                headers: req.headers,
                body,
              });
              const reply = await response.text();
              replies.push(reply);
              previous = new Response(reply, { headers: response.headers });
              return new Response(reply, { headers: response.headers });
            },
          })
        ),
        (relay) => Effect.promise(() => relay.stop(true))
      );
      chmodSync(unix, 0o600);
      const client = yield* requester(local);
      if (!client.remoteWakeScan) throw new Error("Missing wake scan");
      const range = { ...input, address: "codex/other", topics: [] };
      const empty = yield* client.remoteWakeScan(range, committed, basis);
      expect(empty.routes).toEqual([]);
      expect((yield* Effect.flip(client.remoteWakeScan(range, committed, basis)))._tag).toBe(
        "LedgerError"
      );
      const result = yield* scan(client);
      expect(result.routes).toHaveLength(2);
      expect(requests).toHaveLength(3);
      expect(requests.join("")).not.toContain(basis);
      expect(replies.map((reply) => JSON.parse(reply))).toEqual([empty, result]);
    })
  ));
