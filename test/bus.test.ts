import { afterAll, beforeAll, describe, expect, onTestFinished, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Joined, Left, OwnedAddresses, Published } from "@agent-bus/protocol/commands";
import { LedgerError } from "@agent-bus/protocol/errors";
import { Message, MessageJson, Origin, Presence } from "@agent-bus/protocol/messages";
import { Messages } from "@agent-bus/protocol/participant";
import { Peers } from "@agent-bus/protocol/query";
import { Ledger, QueryGateway } from "@agent-bus/store/contract";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import {
  Clock,
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  Schema,
  Scope,
} from "effect";
import { McpClient, McpProtocol } from "effect/ai";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { claudeWake, formatWake } from "../apps/agent-bus/src/claude.ts";
import {
  type Borrowed,
  CodexError,
  CodexRouteCurrent,
  type Daemon,
  type DaemonIssue,
  type HomeActivity,
  helperDeferred,
  type OrdinaryStore,
  type Queue,
  type Queued,
  type SwitchStore,
} from "../resources/native/contract.ts";
import { makeAdmission, releaseHome } from "../resources/native/providers/codex/admission.ts";
import {
  appServerQueue,
  daemonBorrower,
  recoverQueue,
  startDaemon,
} from "../resources/native/providers/codex/connections.ts";
import {
  MAX_PAGES,
  ROLLOUT_CHUNK,
  ROLLOUT_SCAN_CHUNK,
} from "../resources/native/providers/codex/limits.ts";
import {
  latestSettings,
  readCompatibility,
  resumeCompatibility,
  type Settings,
  type Stored,
} from "../resources/native/providers/codex/rollout.ts";
import { BusCallError, type HookCalls } from "../resources/upstream/contract.ts";
import * as Client from "../resources/upstream/providers/loopback/transport.ts";
import { makeRecipientHints } from "../services/bus/src/service/model/policy/recipient-hints.ts";
import { makeMailboxReader } from "../services/bus/src/service/modules/mailbox/model/policy/index.ts";
import {
  type CodexAssignment,
  type CodexHome,
  type CodexInventory,
  commitMarks,
  formatNudge,
  type Holds,
  type Mark,
  type Moved,
  restoreMarks,
  deliverOnce as sweepHomes,
} from "../services/bus/src/service/modules/wake/model/policy/index.ts";
import { residentSwitch } from "../services/bus/src/service/modules/wake/model/policy/switch.ts";
import {
  runtimeOf,
  sessionFor,
} from "../services/participant/src/service/modules/commands/model/policy/index.ts";
import { BusFixture, type JoinInput, layerBus } from "./bus-fixture.ts";
import { helperDescriptor } from "./codex-home-writer.ts";
import { daemonFixture, deliverOnce } from "./delivery.ts";
import { layerFluree } from "./fluree-fixture.ts";
import { freshLedger } from "./fluree-server.ts";
import { layerJsonl } from "./jsonl-ledger.ts";
import { legacyTopicServer } from "./legacy-topic-server.ts";
import { mailboxPosition } from "./mailbox-position.ts";
import { takeMail } from "./mailbox-reader.ts";
import { alive, childrenOf, type Identity, ownership } from "./processes.ts";
import { unavailableQueries } from "./query-observations.ts";
import * as Serve from "./serve.ts";
import { spawnSupervised } from "./supervised.ts";
import { testDirectory } from "./temporary.ts";

const tempDir = () => testDirectory("agent-bus-test-");
const platform = Layer.mergeAll(BunFileSystem.layer, BunPath.layer, FetchHttpClient.layer);

const busOn = (ledger: Layer.Layer<Ledger | QueryGateway, unknown, never>) =>
  layerBus("test-installation").pipe(Layer.provideMerge(ledger));

const jsonl = () => {
  const dir = tempDir();
  const file = join(dir, "ledger.jsonl");
  return {
    file,
    layer: busOn(layerJsonl(file).pipe(Layer.provide(platform))).pipe(Layer.provide(platform)),
  };
};

const command = (args: ReadonlyArray<string>, stdin?: string) => {
  const result = Bun.spawnSync([...args], {
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
    stderr: "ignore",
  });
  if (!result.success) throw new Error(`${args.slice(0, 3).join(" ")} failed`);
  return result.stdout.toString().trim();
};

/** A new repo on `branch`, or detached at its one commit; its real path, as git reports it. */
const gitRepo = (branch: string, options: { readonly detached?: boolean } = {}) => {
  const dir = realpathSync(tempDir());
  const git = (...args: ReadonlyArray<string>) =>
    command([
      "git",
      "-C",
      dir,
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.invalid",
      ...args,
    ]);
  git("init", "-q", "-b", branch);
  if (options.detached) {
    git("-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "--allow-empty", "-m", "x");
    git("checkout", "-q", "--detach");
  }
  return dir;
};

const fluree = async () => {
  const config = await freshLedger();
  return {
    config,
    layer: busOn(layerFluree(config).pipe(Layer.provide(platform))).pipe(Layer.provide(platform)),
  };
};

const backends = [
  { name: "jsonl", make: jsonl },
  { name: "fluree", make: fluree },
] as const;

/** Each test address's session id. */
const sid = (address: string) => `session:${address}`;

const bodies = (messages: ReadonlyArray<{ readonly body: string }>) => messages.map((m) => m.body);

for (const backend of backends) {
  const run = async <A, E>(effect: Effect.Effect<A, E, BusFixture | Ledger>) =>
    Effect.runPromise(Effect.provide(effect, (await backend.make()).layer));

  describe(`delivery (${backend.name})`, () => {
    test("routes direct, topic and broadcast messages, never back to the sender", () =>
      run(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          yield* bus.join({
            address: "claude/a",
            runtime: "claude",
            session: sid("claude/a"),
            cwd: process.cwd(),
          });
          yield* bus.join({
            address: "codex/b",
            runtime: "codex",
            session: sid("codex/b"),
            cwd: process.cwd(),
            topics: ["reviews"],
          });
          yield* bus.publish({
            from: "claude/a",
            session: sid("claude/a"),
            to: ["codex/b"],
            body: "direct",
          });
          yield* bus.publish({
            from: "claude/a",
            session: sid("claude/a"),
            to: ["#reviews"],
            body: "topic",
          });
          yield* bus.publish({
            from: "claude/a",
            session: sid("claude/a"),
            to: ["#other"],
            body: "other topic",
          });
          yield* bus.publish({
            from: "claude/a",
            session: sid("claude/a"),
            to: ["*"],
            body: "everyone",
          });

          expect(bodies(yield* takeMail(bus, "codex/b", sid("codex/b")))).toEqual([
            "direct",
            "topic",
            "everyone",
          ]);
          expect(yield* takeMail(bus, "claude/a", sid("claude/a"))).toEqual([]);
        })
      ));

    test("joins store and echo canonical topics, routing each message once and preserving case", () =>
      run(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          const ledger = yield* Ledger;
          const joining = {
            address: "claude/subscriber",
            runtime: "claude" as const,
            session: "subscriber",
            cwd: process.cwd(),
            topics: [" #reviews ", "reviews", "# Release ", "Release"],
          };
          const joined = yield* bus.join(joining);
          expect(joined.topics).toEqual(["reviews", "Release"]);
          expect(
            (yield* Effect.map(ledger.presenceAt(), (read) => read.entries)).at(-1)?.presence
              ?.topics
          ).toEqual(joined.topics);
          expect((yield* bus.peers)[0]?.presence.topics).toEqual(joined.topics);
          yield* bus.join({ ...joining, address: "claude/sender", session: "sender" });
          for (const [to, body] of [
            [["#reviews"], "topic"],
            [["#Release"], "case kept"],
            [["#release"], "different case"],
            [["reviews"], "bare recipient is an address"],
            [["#reviews", joining.address], "topic and address once"],
          ] as const) {
            yield* bus.publish({ from: "claude/sender", session: "sender", to, body });
          }
          expect(bodies(yield* takeMail(bus, joining.address, joining.session))).toEqual([
            "topic",
            "case kept",
            "topic and address once",
          ]);
          expect(yield* takeMail(bus, "claude/sender", "sender")).toEqual([]);
        })
      ));

    test("malformed topic replacements change nothing, while an explicit empty list clears", () =>
      run(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          const ledger = yield* Ledger;
          const joining = {
            address: "claude/subscriber",
            runtime: "claude" as const,
            session: "subscriber",
            cwd: process.cwd(),
          };
          yield* bus.join({ ...joining, topics: ["reviews"] });
          yield* bus.join({ ...joining, address: "claude/sender", session: "sender" });
          yield* bus.publish({
            from: "claude/sender",
            session: "sender",
            to: ["#reviews"],
            body: "still unread",
          });
          const before = yield* mailboxPosition(joining.address);
          const end = yield* ledger.end;
          for (const topics of [[""], [" # "], ["##reviews"], ["valid", " "]]) {
            const error = yield* Effect.flip(bus.join({ ...joining, topics }));
            expect(error._tag).toBe("InvalidTopics");
            expect(yield* mailboxPosition(joining.address)).toEqual(before);
            expect(yield* ledger.end).toBe(end);
            expect((yield* bus.peers)[0]?.presence.topics).toEqual(["reviews"]);
          }
          expect(bodies(yield* takeMail(bus, joining.address, joining.session))).toEqual([
            "still unread",
          ]);
          const read = yield* mailboxPosition(joining.address);
          const cleared = yield* bus.join({ ...joining, topics: [] });
          expect(cleared.topics).toEqual([]);
          expect(yield* mailboxPosition(joining.address)).toEqual(read);
          yield* bus.publish({
            from: "claude/sender",
            session: "sender",
            to: ["#reviews"],
            body: "no longer subscribed",
          });
          expect(yield* takeMail(bus, joining.address, joining.session)).toEqual([]);
        })
      ));

    test("associations follow the latest presence across rejoin, replay, leave and takeover", () =>
      run(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          const ledger = yield* Ledger;
          const joining = {
            address: "codex/associated",
            runtime: "codex" as const,
            session: "owner-a",
            cwd: process.cwd(),
          };
          const expected = [
            { directory: "alpha", concerns: ["build", "docs"] },
            { directory: "beta", concerns: [] },
          ];
          const initial = yield* bus.join({
            ...joining,
            associations: [
              { directory: "beta", concerns: [] },
              { directory: "alpha", concerns: ["docs", "build", "docs"] },
              { directory: "alpha", concerns: ["build"] },
            ],
          });
          expect(initial.associations).toEqual(expected);
          expect(
            (yield* Effect.map(ledger.presenceAt(), (read) => read.entries)).at(-1)?.presence
              ?.associations
          ).toEqual(expected);
          expect((yield* bus.join(joining)).associations).toEqual(expected);
          expect((yield* bus.join({ ...joining, replay: true })).associations).toEqual(expected);
          const beforeInvalid = yield* mailboxPosition(joining.address);
          const beforeEnd = yield* ledger.end;
          const invalid = yield* Effect.flip(
            bus.join({ ...joining, associations: [{ directory: "bad id", concerns: [] }] })
          );
          expect(invalid._tag).toBe("InvalidAssociations");
          expect(yield* ledger.end).toBe(beforeEnd);
          expect(yield* mailboxPosition(joining.address)).toEqual(beforeInvalid);
          expect((yield* bus.join({ ...joining, associations: [] })).associations).toEqual([]);
          yield* bus.join({ ...joining, associations: expected });
          yield* bus.leave(joining.address, joining.session);
          expect(
            (yield* Effect.map(ledger.presenceAt(), (read) => read.entries)).at(-1)?.presence
              ?.associations
          ).toEqual(expected);
          expect((yield* bus.join(joining)).associations).toEqual([]);
          yield* bus.join({ ...joining, associations: expected });
          const holder = (yield* Effect.map(ledger.presenceAt(), (read) => read.entries)).at(
            -1
          )?.id;
          expect(holder).toBeDefined();
          const takeover = yield* bus.join({ ...joining, session: "owner-b", takeover: holder });
          expect(takeover.associations).toEqual([]);
          expect((yield* bus.peers)[0]?.presence.associations).toEqual([]);
          const refused = yield* Effect.flip(bus.join(joining));
          expect(refused._tag).toBe("NotOwner");
          const explicit = yield* bus.join({
            ...joining,
            session: "owner-b",
            associations: [{ directory: "unknown", concerns: ["missing"] }],
          });
          expect(explicit.associations).toEqual([{ directory: "unknown", concerns: ["missing"] }]);
          const legacy = new Message({
            id: Bun.randomUUIDv7(),
            ts: new Date().toISOString(),
            from: joining.address,
            to: ["*"],
            kind: "presence",
            body: "legacy join",
            presence: new Presence({
              runtime: "codex",
              session: "owner-b",
              status: "joined",
              topics: [],
            }),
          });
          yield* ledger.append(legacy);
          expect((yield* bus.join({ ...joining, session: "owner-b" })).associations).toEqual([]);
        })
      ));

    test("address byte bound applies only when effective associations are nonempty", () =>
      run(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          const ledger = yield* Ledger;
          const joining = {
            address: `other/${"a".repeat(507)}`,
            runtime: "other" as const,
            session: "large-address",
            cwd: process.cwd(),
          };
          const before = yield* ledger.end;
          const error = yield* Effect.flip(
            bus.join({ ...joining, associations: [{ directory: "project", concerns: [] }] })
          );
          expect(error._tag).toBe("InvalidAssociations");
          expect(yield* ledger.end).toBe(before);
          const ordinary = { ...joining, address: "other/plain" };
          expect((yield* bus.join(ordinary)).associations).toEqual([]);
          const priorCursor = yield* mailboxPosition(ordinary.address);
          expect((yield* bus.join({ ...ordinary, associations: [] })).associations).toEqual([]);
          expect(yield* mailboxPosition(ordinary.address)).toEqual(priorCursor);
        })
      ));

    test("an oversized join echo refuses requested orientation before changing state", () =>
      run(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          const ledger = yield* Ledger;
          const topics = ["x".repeat(66_000)];
          const legacy = {
            address: "other/large-topics",
            runtime: "other" as const,
            session: "owner",
            cwd: process.cwd(),
            topics,
          };
          expect((yield* bus.join(legacy)).topics).toEqual(topics);
          const before = {
            head: yield* ledger.end,
            cursor: yield* mailboxPosition(legacy.address),
          };
          const refusal = yield* Effect.flip(bus.join({ ...legacy, orient: true }));
          expect(refusal._tag).toBe("InvalidQuery");
          expect(yield* ledger.end).toBe(before.head);
          expect(yield* mailboxPosition(legacy.address)).toEqual(before.cursor);
        })
      ));

    test("legacy prefixed subscriptions route before rejoin; rejoin canonicalizes without moving the cursor", () =>
      run(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          const ledger = yield* Ledger;
          const joining = {
            address: "claude/subscriber",
            runtime: "claude" as const,
            session: "subscriber",
            cwd: process.cwd(),
          };
          yield* bus.join(joining);
          yield* bus.join({ ...joining, address: "claude/sender", session: "sender" });
          const legacy = new Message({
            id: Bun.randomUUIDv7(),
            ts: new Date().toISOString(),
            from: joining.address,
            to: ["*"],
            kind: "presence",
            body: "legacy join",
            presence: new Presence({
              runtime: joining.runtime,
              session: joining.session,
              installation: "test-installation",
              status: "joined",
              topics: ["#reviews", "reviews", "##legacy"],
            }),
          });
          yield* ledger.append(legacy);
          yield* bus.publish({
            from: "claude/sender",
            session: "sender",
            to: ["#reviews"],
            body: "pending topic mail",
          });
          const before = yield* mailboxPosition(joining.address);
          expect(
            yield* bus.deliver(joining.address, ({ messages }) => Effect.succeed(bodies(messages)))
          ).toEqual(["pending topic mail"]);
          expect(yield* mailboxPosition(joining.address)).toEqual(before);
          const rejoined = yield* bus.join(joining);
          expect(rejoined.topics).toEqual(["reviews", "##legacy"]);
          expect(Option.some(rejoined.cursor)).toEqual(before);
          expect(yield* mailboxPosition(joining.address)).toEqual(before);
          const presences = yield* Effect.map(ledger.presenceAt(), (read) => read.entries);
          expect(presences.at(-1)?.presence?.topics).toEqual(["reviews", "##legacy"]);
          expect(presences.at(-1)?.presence?.rejoinOf).toBe(legacy.id);
          expect(presences.find(({ id }) => id === legacy.id)?.presence?.topics).toEqual([
            "#reviews",
            "reviews",
            "##legacy",
          ]);
          expect(bodies(yield* takeMail(bus, joining.address, joining.session))).toEqual([
            "pending topic mail",
          ]);
        })
      ));

    test("replyTo links messages without routing to their sender, audience or body mentions", () =>
      run(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          for (const address of ["author", "reader", "observer"]) {
            yield* bus.join({
              address,
              runtime: "other",
              session: address,
              cwd: process.cwd(),
            });
          }
          const original = (yield* bus.publish({
            from: "author",
            session: "author",
            to: ["*"],
            body: "question for everyone",
          })).message;
          for (const address of ["reader", "observer"]) yield* takeMail(bus, address, address);
          const reply = (yield* bus.publish({
            from: "reader",
            session: "reader",
            to: ["observer"],
            replyTo: original.id,
            body: "@author is mentioned, but this answer is for observer",
          })).message;
          expect(reply.replyTo).toBe(original.id);
          expect(yield* takeMail(bus, "author", "author")).toEqual([]);
          expect((yield* takeMail(bus, "observer", "observer")).map(({ id }) => id)).toEqual([
            reply.id,
          ]);
        })
      ));

    test("take marks messages read; a limit leaves the rest unread", () =>
      run(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          yield* bus.join({
            address: "claude/a",
            runtime: "claude",
            session: sid("claude/a"),
            cwd: process.cwd(),
          });
          yield* bus.join({
            address: "codex/b",
            runtime: "codex",
            session: sid("codex/b"),
            cwd: process.cwd(),
          });
          for (const body of ["one", "two", "three"]) {
            yield* bus.publish({
              from: "claude/a",
              session: sid("claude/a"),
              to: ["codex/b"],
              body,
            });
          }
          expect(bodies(yield* takeMail(bus, "codex/b", sid("codex/b"), 2))).toEqual([
            "one",
            "two",
          ]);
          expect(bodies(yield* takeMail(bus, "codex/b", sid("codex/b")))).toEqual(["three"]);
          expect(yield* takeMail(bus, "codex/b", sid("codex/b"))).toEqual([]);
        })
      ));

    test("new subscribers start at the present; replay and rejoin keep history", () =>
      run(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          yield* bus.join({
            address: "claude/a",
            runtime: "claude",
            session: sid("claude/a"),
            cwd: process.cwd(),
          });
          yield* bus.publish({
            from: "claude/a",
            session: sid("claude/a"),
            to: ["*"],
            body: "before",
          });
          yield* bus.join({
            address: "codex/late",
            runtime: "codex",
            session: sid("codex/late"),
            cwd: process.cwd(),
          });
          yield* bus.join({
            address: "codex/replay",
            runtime: "codex",
            session: sid("codex/replay"),
            cwd: process.cwd(),
            replay: true,
          });
          expect(yield* takeMail(bus, "codex/late", sid("codex/late"))).toEqual([]);
          expect(bodies(yield* takeMail(bus, "codex/replay", sid("codex/replay")))).toEqual([
            "before",
          ]);

          yield* bus.publish({
            from: "claude/a",
            session: sid("claude/a"),
            to: ["codex/late"],
            body: "while away",
          });
          yield* bus.join({
            address: "codex/late",
            runtime: "codex",
            session: sid("codex/late"),
            cwd: process.cwd(),
          });
          expect(bodies(yield* takeMail(bus, "codex/late", sid("codex/late")))).toEqual([
            "while away",
          ]);
        })
      ));

    test("reading requires joining, and leaving removes a peer", () =>
      run(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          const missing = yield* Effect.flip(takeMail(bus, "nobody", sid("nobody")));
          expect(missing._tag).toBe("NotJoined");

          yield* bus.join({
            address: "codex/b",
            runtime: "codex",
            session: sid("codex/b"),
            cwd: process.cwd(),
            note: "testing",
          });
          expect((yield* bus.peers).map((peer) => peer.address)).toEqual(["codex/b"]);
          yield* bus.leave("codex/b", sid("codex/b"));
          expect(yield* bus.peers).toEqual([]);
        })
      ));

    test("wait returns as soon as a message arrives, and times out empty", () =>
      run(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          yield* bus.join({
            address: "codex/b",
            runtime: "codex",
            session: sid("codex/b"),
            cwd: process.cwd(),
          });
          yield* bus.join({
            address: "claude/a",
            runtime: "claude",
            session: sid("claude/a"),
            cwd: process.cwd(),
          });
          const waiting = yield* Effect.forkChild(
            Effect.map(
              makeMailboxReader(bus.mailbox).wait({
                address: "claude/a",
                session: sid("claude/a"),
                timeoutSeconds: 10,
              }),
              ({ messages }) => messages
            )
          );
          yield* Effect.sleep("200 millis");
          yield* bus.publish({
            from: "codex/b",
            session: sid("codex/b"),
            to: ["claude/a"],
            body: "ping",
          });
          expect(bodies(yield* Fiber.join(waiting))).toEqual(["ping"]);
          expect(
            yield* Effect.map(
              makeMailboxReader(bus.mailbox).wait({
                address: "claude/a",
                session: sid("claude/a"),
                timeoutSeconds: 0.3,
              }),
              ({ messages }) => messages
            )
          ).toEqual([]);
        })
      ));
  });

  test(`records where each sender joined from (${backend.name})`, () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        // Repos of the test's own, so the result doesn't depend on how this checkout is checked out.
        const repo = gitRepo("fixture/origin");
        const detached = gitRepo("fixture/detached", { detached: true });
        const gone = tempDir();
        yield* bus.join({
          address: "claude/a",
          runtime: "claude",
          session: sid("claude/a"),
          cwd: repo,
        });
        yield* bus.join({
          address: "claude/detached",
          runtime: "claude",
          session: sid("claude/detached"),
          cwd: detached,
        });
        yield* bus.join({
          address: "claude/gone",
          runtime: "claude",
          session: sid("claude/gone"),
          cwd: gone,
        });
        rmSync(gone, { recursive: true });
        // A sender can change branches between joining and publishing.
        command(["git", "-C", repo, "symbolic-ref", "HEAD", "refs/heads/fixture/current"]);

        const message = (yield* bus.publish({
          from: "claude/a",
          session: sid("claude/a"),
          to: ["*"],
          body: "x",
        })).message;
        expect(message.origin).toEqual(
          new Origin({ host: hostname(), cwd: repo, repo, branch: "fixture/current" })
        );
        const ledger = yield* Ledger;
        const stored = (yield* ledger.read(0)).entries.at(-1)?.message;
        expect(stored?.origin).toEqual(message.origin);

        // A detached checkout records its repo but no branch.
        const fromDetached = (yield* bus.publish({
          from: "claude/detached",
          session: sid("claude/detached"),
          to: ["*"],
          body: "w",
        })).message;
        expect(fromDetached.origin).toEqual(
          new Origin({ host: hostname(), cwd: detached, repo: detached })
        );

        // A directory that has since disappeared records only the machine and the path.
        const fromGone = (yield* bus.publish({
          from: "claude/gone",
          session: sid("claude/gone"),
          to: ["*"],
          body: "y",
        })).message;
        expect(fromGone.origin).toEqual(new Origin({ host: hostname(), cwd: gone }));
        // A sender that never joined can't send at all.
        const anonymous = yield* Effect.flip(
          bus.publish({ from: "claude/never", session: sid("claude/never"), to: ["*"], body: "z" })
        );
        expect(anonymous._tag).toBe("NotJoined");
      })
    ));
}

describe("fluree ledger", () => {
  test("a second process sees appends and is woken by the event stream", async () => {
    const first = await fluree();
    const second = busOn(layerFluree(first.config).pipe(Layer.provide(platform))).pipe(
      Layer.provide(platform)
    );
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          yield* bus.join({
            address: "codex/b",
            runtime: "codex",
            session: sid("codex/b"),
            cwd: process.cwd(),
          });
        }),
        second
      )
    );
    const waiting = Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          return yield* Effect.map(
            makeMailboxReader(bus.mailbox).wait({
              address: "codex/b",
              session: sid("codex/b"),
              timeoutSeconds: 10,
            }),
            ({ messages }) => messages
          );
        }),
        second
      )
    );
    await Bun.sleep(500);
    const started = Date.now();
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          yield* bus.join({
            address: "claude/a",
            runtime: "claude",
            session: sid("claude/a"),
            cwd: process.cwd(),
          });
          yield* bus.publish({
            from: "claude/a",
            session: sid("claude/a"),
            to: ["codex/b"],
            body: "across processes",
          });
        }),
        first.layer
      )
    );
    expect(bodies(await waiting)).toEqual(["across processes"]);
    // Sooner than a failed stream's reconnect (5 s) or the poll (15 s) could deliver it.
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test(
    "reads span several windows of commits",
    async () =>
      Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const bus = yield* BusFixture;
            yield* bus.join({
              address: "claude/a",
              runtime: "claude",
              session: sid("claude/a"),
              // Use the missing-directory fallback so 520 publishes don't run Git in this checkout.
              cwd: join(tempDir(), "absent"),
            });
            yield* bus.join({
              address: "codex/b",
              runtime: "codex",
              session: sid("codex/b"),
              cwd: process.cwd(),
            });
            const sent = Array.from({ length: 520 }, (_, i) => `m${i}`);
            yield* Effect.forEach(
              sent,
              (body) =>
                bus.publish({ from: "claude/a", session: sid("claude/a"), to: ["codex/b"], body }),
              { concurrency: 16 }
            );
            const received = bodies(yield* takeMail(bus, "codex/b", sid("codex/b")));
            expect([...received].sort()).toEqual([...sent].sort());
          }),
          (await fluree()).layer
        )
      ),
    60_000
  );

  test("names the ledger instance by its first commit", async () =>
    Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const ledger = yield* Ledger;
          expect(ledger.instance).toStartWith("bag");
        }),
        (await fluree()).layer
      )
    ));

  test("a cursor ahead of the ledger fails loudly", async () =>
    Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const ledger = yield* Ledger;
          const head = yield* ledger.end;
          const error = yield* Effect.flip(ledger.read(head + 5));
          expect(error.message).toContain("ahead of");
          // A plain rejoin keeps the cursor; only a replay resets it.
          expect(error.message).toContain("a rejoin with replay restarts it at 0");
        }),
        (await fluree()).layer
      )
    ));
});

test("stored renewals and confirmed replies retain their exact message fields", () => {
  // Keep these fixtures independent of the encoder so field loss and byte changes are visible.
  const stored = [
    {
      id: "0190d546-8480-7000-8000-000000000011",
      ts: "2026-01-01T00:00:00.000Z",
      from: "fixture/a",
      to: ["*"],
      kind: "presence",
      body: "fixture/a joined",
      origin: {
        host: "example",
        cwd: "/fixture",
        repo: "project",
        branch: "main",
      },
      presence: {
        runtime: "codex",
        status: "joined",
        topics: ["alpha"],
        session: "original",
        installation: "test-site",
        rejoinOf: "0190d546-8480-7000-8000-000000000010",
        codexThreadId: "original",
        associations: [
          {
            directory: "project",
            concerns: ["alerts"],
          },
        ],
      },
    },
    {
      id: "0190d546-8480-7000-8000-000000000012",
      ts: "2026-01-01T00:00:00.000Z",
      from: "fixture/a",
      to: ["#alpha"],
      kind: "message",
      subject: "status",
      body: "café",
      replyTo: "0190d546-8480-7000-8000-000000000011",
      pierce: ["fixture/b"],
    },
  ];
  const decode = Schema.decodeUnknownSync(MessageJson);
  const encode = Schema.encodeSync(MessageJson);
  for (const entry of stored) {
    const json = JSON.stringify(entry);
    expect(encode(decode(json))).toBe(json);
  }
});

describe("codex delivery routing", () => {
  test("presences from earlier versions, which recorded where a thread ran, still decode", async () => {
    const earlier = JSON.stringify({
      id: "m-1",
      ts: new Date().toISOString(),
      from: "codex/a",
      to: ["*"],
      kind: "presence",
      body: "codex/a joined",
      presence: {
        runtime: "codex",
        status: "joined",
        topics: [],
        codexThreadId: "t-1",
        codexHost: "daemon",
      },
    });
    const decoded = await Effect.runPromise(Schema.decodeUnknownEffect(MessageJson)(earlier));
    expect(decoded.presence?.codexThreadId).toBe("t-1");
    // So does an earlier server's join result.
    const joined = await Effect.runPromise(
      Schema.decodeUnknownEffect(Joined)({ address: "codex/a", cursor: 3, codexHost: "other" })
    );
    expect(joined).toEqual({ address: "codex/a", cursor: 3 });
  });
});

/** A settings snapshot record, as Codex writes one at each thread start and resume. */
const snapshot = (
  threadId: string | undefined,
  approval: unknown,
  options: { profile?: unknown; profileId?: string; mode?: string } = {}
) => ({
  type: "event_msg",
  payload: {
    type: "thread_settings_applied",
    thread_id: threadId,
    thread_settings: {
      approval_policy: approval,
      permission_profile: options.profile ?? { type: "disabled" },
      active_permission_profile: options.profileId === undefined ? null : { id: options.profileId },
      collaboration_mode: { mode: options.mode ?? "default", settings: {} },
    },
  },
});

/** A rollout file of these lines. */
const rolloutOf = (lines: ReadonlyArray<unknown>) => {
  const file = join(tempDir(), "rollout.jsonl");
  writeFileSync(
    file,
    `${lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n")}\n`
  );
  return file;
};

describe("codex delivery", () => {
  /** Each thread's rollout: the owner's default, full access with approval never. */
  const fullAccess = (threadId: string) => ({
    path: rolloutOf([
      { type: "session_meta", payload: { id: threadId } },
      snapshot(threadId, "never", { profileId: ":danger-full-access" }),
      { type: "event_msg", payload: { type: "task_complete" } },
    ]),
    historyMode: "legacy",
  });

  /**
   * Codex thread queues: each thread's waiting items, in order. `queue` makes
   * every request fail, makes an add land and then report a failure, as a
   * timed-out request might, or refuses adds as a subagent's queue does.
   * `opened` counts the app-servers started; `rollout` is where each thread's
   * session file is.
   */
  const fakeQueue = () => {
    const items = new Map<string, Array<Queued>>();
    const queueState = {
      queue: "accept" as
        | "accept"
        | "fail"
        | "lands, then fails"
        | "subagent"
        | "hangs"
        | "archived",
      /** Removal alone fails, or reports no deletion. */
      remove: "accept" as "accept" | "fail" | "not deleted",
      clientUserMessageId: undefined as string | undefined,
      opened: 0,
      listing: false,
      removed: [] as Array<string>,
      rollout: fullAccess as (threadId: string) => Stored,
      /** `thread/read` alone fails. */
      readFails: false,
    };
    let added = 0;
    const queued = (threadId: string) => items.get(threadId) ?? [];
    /** The text of each waiting item, in order. */
    const waiting = (threadId: string) => queued(threadId).map(({ text }) => text);
    const fail = (method: string, message = "no answer within 2 seconds") =>
      Effect.fail(new CodexError({ method, message }));
    /** An item the owner queued, with ids of its own. */
    const put = (threadId: string, text: string) => {
      added += 1;
      const item = {
        id: `owner-${added}`,
        clientUserMessageId: `owner-c${added}`,
        plainText: true,
        text,
      };
      items.set(threadId, [...queued(threadId), item]);
      return item;
    };
    /** An item in place of the one with this id, whatever Codex might do to it. */
    const replace = (threadId: string, id: string | undefined, item: Queued) =>
      items.set(
        threadId,
        queued(threadId).map((each) => (each.id === id ? item : each))
      );
    /** The owner edits an item, which keeps its ids. */
    const edit = (threadId: string, id: string | undefined, text: string) =>
      items.set(
        threadId,
        queued(threadId).map((item) => (item.id === id ? { ...item, text } : item))
      );
    const queue: Queue = {
      list: (threadId) => {
        if (queueState.queue === "fail") return fail("thread/queue/list");
        if (queueState.queue === "archived")
          return fail("thread/queue/list", "session is archived");
        if (queueState.queue === "hangs") {
          return Effect.sync(() => {
            queueState.listing = true;
          }).pipe(Effect.andThen(Effect.never));
        }
        return Effect.succeed(queued(threadId));
      },
      add: (threadId, text, onUnanswered) => {
        if (queueState.queue === "fail") return fail("thread/queue/add");
        if (queueState.queue === "subagent") {
          return fail(
            "thread/queue/add",
            "direct app-server input is not allowed for unloaded spawned sub-agents"
          );
        }
        added += 1;
        const item = {
          id: `q${added}`,
          clientUserMessageId: queueState.clientUserMessageId ?? `c${added}`,
          plainText: true,
          text,
        };
        items.set(threadId, [...queued(threadId), item]);
        if (queueState.queue === "lands, then fails") {
          onUnanswered?.(item.clientUserMessageId);
          return fail("thread/queue/add");
        }
        return Effect.succeed(item);
      },
      remove: (threadId, id) => {
        if (queueState.queue === "fail" || queueState.remove === "fail") {
          return fail("thread/queue/delete");
        }
        const before = queued(threadId);
        items.set(
          threadId,
          before.filter((item) => item.id !== id)
        );
        // An item can disappear before the delete is applied.
        if (queueState.remove === "not deleted") return Effect.succeed(false);
        queueState.removed.push(id);
        return Effect.succeed(before.some((item) => item.id === id));
      },
      rollout: (threadId) =>
        queueState.readFails
          ? fail("thread/read")
          : Effect.succeed({ inspect: readCompatibility(threadId, queueState.rollout(threadId)) }),
    };
    const openQueue = Effect.sync(() => {
      queueState.opened += 1;
      return queue;
    });
    const started: Array<Queued> = [];
    const dropNext = (threadId: string) => items.set(threadId, queued(threadId).slice(1));
    /** Whichever app-server has the thread loaded runs its next waiting item. */
    const runNext = (threadId: string) => {
      const item = queued(threadId)[0];
      if (item !== undefined) started.push(item);
      dropNext(threadId);
    };
    return {
      openQueue,
      waiting,
      queued,
      put,
      edit,
      replace,
      runNext,
      dropNext,
      started,
      queueState,
    };
  };

  /**
   * The daemon: each borrow is recorded and answered as `answer` says. A
   * `gate` holds borrows until it is opened.
   */
  const fakeDaemon = () => {
    const daemonState = {
      answer: "loaded" as Borrowed | "fails" | "times out",
      blocked: undefined as "pending" | "full" | undefined,
      borrows: [] as Array<string>,
      gate: undefined as Deferred.Deferred<void> | undefined,
    };
    const daemon: Daemon = {
      blocked: () => daemonState.blocked,
      borrow: (threadId) =>
        Effect.gen(function* () {
          daemonState.borrows.push(threadId);
          if (daemonState.gate !== undefined) yield* Deferred.await(daemonState.gate);
          if (daemonState.answer === "times out") {
            return yield* new CodexError({ method: "borrow", message: "no answer within 25s" });
          }
          if (daemonState.answer === "fails") {
            return yield* new CodexError({
              method: "thread/resume",
              message: `no rollout found for thread id ${threadId}`,
            });
          }
          return daemonState.answer;
        }),
    };
    return { daemon, daemonState };
  };

  /** A Codex peer `codex/a` on thread t-1 with one message from `claude/b`, and a deliverer for it. */
  const setup = Effect.gen(function* () {
    const bus = yield* BusFixture;
    const queued = fakeQueue();
    const { daemon, daemonState } = fakeDaemon();
    const holds: Holds = new Map();
    const deliverer = (state: Holds) => deliverOnce(queued.openQueue, daemon, state);
    const join = bus.join({
      address: "codex/a",
      runtime: "codex",
      session: "t-1",
      cwd: process.cwd(),
      codexThreadId: "t-1",
    });
    yield* join;
    yield* bus.join({
      address: "claude/b",
      runtime: "claude",
      session: sid("claude/b"),
      cwd: process.cwd(),
    });
    const send = (body: string) =>
      bus.publish({ from: "claude/b", session: sid("claude/b"), to: ["codex/a"], body });
    yield* send("hi");
    return {
      bus,
      ...queued,
      daemon,
      daemonState,
      holds,
      deliver: deliverer(holds),
      /** A deliverer that has just started, as after a restart. */
      restarted: deliverer(new Map()),
      join,
      send,
    };
  });

  /** What the deliverer logged in the latest `run`, as "Level: message". */
  let logs: Array<string> = [];
  const backlogWarnings = () => logs.filter((line) => line.includes("still has unread mail"));
  const cleanupLogs = () =>
    logs.filter((line) => line.startsWith("Info: Codex nudge cleanup for codex/a:"));
  const capture = Logger.make(({ logLevel, message }) => {
    logs.push(`${logLevel}: ${Array.isArray(message) ? message.join(" ") : String(message)}`);
  });
  const run = <A, E>(effect: Effect.Effect<A, E, BusFixture | Ledger>) => {
    logs = [];
    return Effect.runPromise(
      Effect.provide(
        effect,
        Layer.mergeAll(jsonl().layer, TestClock.layer(), Logger.layer([capture]))
      )
    );
  };

  const slowSweep = Effect.gen(function* () {
    const { bus, openQueue, waiting, runNext, send, holds, join, queueState } = yield* setup;
    const control = {
      slow: false,
      rejoin: false,
      after: (_address: string): Effect.Effect<void> => Effect.void,
    };
    const { daemon, daemonState } = fakeDaemon();
    yield* takeMail(bus, "codex/a", "t-1");
    for (const name of ["b", "c", "d"])
      yield* bus.join({
        address: "codex/" + name,
        runtime: "codex",
        session: name,
        cwd: process.cwd(),
        codexThreadId: name,
      });
    const visits: string[] = [];
    const gate = yield* Deferred.make<void>();
    const blocked = yield* Deferred.make<void>();
    const observed: typeof bus = {
      ...bus,
      deliverWake: (address, post, options) =>
        Effect.gen(function* () {
          visits.push(address);
          if (control.slow) yield* TestClock.adjust("16 seconds");
          if (control.rejoin && visits.length === 1) yield* join.pipe(Effect.orDie);
          if (address === "codex/b") {
            yield* Deferred.succeed(blocked, undefined);
            yield* Deferred.await(gate);
            return yield* new LedgerError({ message: "history read failed" });
          }
          const result = yield* bus.deliverWake(address, post, options);
          yield* control.after(address);
          return result;
        }),
    };
    const unserved = new Set<string>();
    const repeats = new Set<string>();
    const sweep = (
      sample?: Ledger["Service"]["recentRecipients"],
      takeDirect: () => Iterable<string> = () => []
    ) =>
      sweepHomes(observed, () => ({ openQueue, daemon }), holds, sample, {
        takeDirect,
        unserved,
        repeats,
      });
    return {
      bus,
      send,
      visits,
      gate,
      blocked,
      sweep,
      waiting,
      runNext,
      daemonState,
      control,
      queueState,
    };
  });

  test.each([
    ["codex/a", "t-1", ["codex/a", "codex/b", "codex/a", "codex/c", "codex/d"]],
    ["codex/d", "d", ["codex/a", "codex/b", "codex/d", "codex/c", "codex/d"]],
  ] as const)(
    "a direct hint moves %s ahead before the first ledger sample",
    (address, thread, order) =>
      run(
        Effect.gen(function* () {
          const { bus, visits, gate, blocked, sweep, waiting, daemonState } = yield* slowSweep;
          const direct: string[] = [];
          let samples = 0;
          const fiber = yield* Effect.forkChild(
            sweep(
              Effect.sync(() => {
                samples++;
                return [];
              }),
              () => direct.splice(0)
            )
          );
          yield* Deferred.await(blocked);
          yield* bus.publish({
            from: "claude/b",
            session: sid("claude/b"),
            to: [address],
            body: "early",
          });
          direct.push("codex/remote", address, address);
          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.join(fiber);
          expect(visits).toEqual([...order]);
          expect(samples).toBe(0);
          expect(waiting(thread)).toEqual([formatNudge(address)]);
          expect(daemonState.borrows).toEqual([thread]);
        })
      )
  );

  test("a direct revisit after a read skips the queue even without a ledger sampler", () =>
    run(
      Effect.gen(function* () {
        const { bus, send, visits, gate, blocked, sweep, queueState, daemonState } =
          yield* slowSweep;
        const direct: string[] = [];
        const fiber = yield* Effect.forkChild(sweep(undefined, () => direct.splice(0)));
        yield* Deferred.await(blocked);
        yield* send("handled");
        direct.push("codex/a");
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["handled"]);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(fiber);
        expect(visits).toEqual(["codex/a", "codex/b", "codex/a", "codex/c", "codex/d"]);
        expect(queueState.opened).toBe(0);
        expect(daemonState.borrows).toEqual([]);
      })
    ));

  test("a direct revisit arriving during a ledger sample precedes its unvisited target", () =>
    run(
      Effect.gen(function* () {
        const { visits, blocked, gate, sweep } = yield* slowSweep;
        const direct = makeRecipientHints();
        const fiber = yield* Effect.forkChild(
          sweep(
            Effect.sync(() => {
              direct.note("codex/a", 41);
              return direct.sampled(41, [
                ["codex/a", 41],
                ["codex/d", 40],
              ]);
            }),
            direct.take
          )
        );
        yield* Deferred.await(blocked);
        yield* TestClock.adjust("15 seconds");
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(fiber);
        expect(visits).toEqual(["codex/a", "codex/b", "codex/a", "codex/c", "codex/d"]);
      })
    ));

  test("one direct first visit per pass can precede a sampled peer in pending order", () =>
    run(
      Effect.gen(function* () {
        const { bus, control, gate, sweep, visits } = yield* slowSweep;
        for (const name of ["e", "f", "g", "h", "i"])
          yield* bus.join({
            address: "codex/" + name,
            runtime: "codex",
            session: name,
            cwd: process.cwd(),
            codexThreadId: name,
          });
        yield* Deferred.succeed(gate, undefined);
        const direct = makeRecipientHints();
        let sampled = false;
        const sample = Effect.sync(() => {
          if (sampled) return [];
          sampled = true;
          // F already leads the sample. Its direct offer must leave the choice available.
          direct.note("codex/f", 41);
          return ["codex/f", "codex/g", "codex/h", "codex/i"];
        });
        control.after = (address) => {
          if (visits.length === 1) return TestClock.adjust("15 seconds");
          if (address === "codex/h" && visits.length === 6) return TestClock.adjust("15 seconds");
          if (address === "codex/f" && visits.length === 2) {
            direct.note("codex/a", 42);
            direct.note("codex/i", 43);
            direct.note("codex/h", 44);
          }
          return Effect.void;
        };
        yield* sweep(sample, direct.take);
        // A revisits first. H was pending before I. G still precedes I after H passes it.
        expect(visits).toEqual(
          ["a", "f", "b", "a", "c", "h", "d", "g", "e", "i", "f", "h", "i"].map(
            (name) => "codex/" + name
          )
        );
      })
    ));

  test("an early local visit keeps its ordinary slot for later unsampled mail", () =>
    run(
      Effect.gen(function* () {
        const { bus, visits, gate, blocked, sweep, waiting, runNext } = yield* slowSweep;
        const sendD = (body: string) =>
          bus.publish({ from: "claude/b", session: sid("claude/b"), to: ["codex/d"], body });
        yield* sendD("local");
        const direct = ["codex/d"];
        const fiber = yield* Effect.forkChild(sweep(undefined, () => direct.splice(0)));
        yield* Deferred.await(blocked);
        expect(visits).toEqual(["codex/a", "codex/d", "codex/b"]);
        expect(waiting("d")).toHaveLength(1);
        runNext("d");
        expect(bodies(yield* takeMail(bus, "codex/d", "d"))).toEqual(["local"]);
        yield* sendD("remote");
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(fiber);
        expect(visits).toEqual(["codex/a", "codex/d", "codex/b", "codex/c", "codex/d"]);
        expect(waiting("d")).toEqual([formatNudge("codex/d")]);
        expect(bodies(yield* takeMail(bus, "codex/d", "d"))).toEqual(["remote"]);
      })
    ));

  test("one missed revisit gets a fresh chance on the next pass only", () =>
    run(
      Effect.gen(function* () {
        const { bus, control, visits, gate, sweep, waiting } = yield* slowSweep;
        control.slow = true;
        yield* Deferred.succeed(gate, undefined);
        let samples = 0;
        yield* sweep(
          Effect.gen(function* () {
            if (++samples !== 3) return [];
            yield* bus
              .publish({
                from: "claude/b",
                session: sid("claude/b"),
                to: ["codex/c"],
                body: "new mail",
              })
              .pipe(Effect.orDie);
            return ["codex/b", "codex/c", "codex/d"];
          })
        );
        // B's visit fails, D gets its ordinary slot. Only C missed a visit.
        expect(visits.splice(0)).toEqual(["codex/a", "codex/b", "codex/c", "codex/b", "codex/d"]);
        expect(waiting("c")).toEqual([]);

        control.slow = false;
        yield* sweep();
        expect(visits.splice(0)).toEqual(["codex/a", "codex/c", "codex/b", "codex/c", "codex/d"]);
        expect(waiting("c")).toEqual([formatNudge("codex/c")]);
        expect(bodies(yield* takeMail(bus, "codex/c", "c"))).toEqual(["new mail"]);
        yield* sweep();
        expect(visits).toEqual(["codex/a", "codex/b", "codex/c", "codex/d"]);
      })
    ));

  test.each(["read", "waiting", "intervening"] as const)(
    "a second direct send after a promoted visit gets one chance next pass (%s)",
    (scenario) =>
      run(
        Effect.gen(function* () {
          const { bus, control, visits, gate, sweep, waiting, runNext } = yield* slowSweep;
          yield* Deferred.succeed(gate, undefined);
          const direct = makeRecipientHints();
          const c = "codex/c";
          const d = "codex/d";
          const send = (body: string, commit: number) =>
            bus.publish({ from: "claude/b", session: sid("claude/b"), to: [c], body }).pipe(
              Effect.tap(() => Effect.sync(() => direct.note(c, commit))),
              Effect.orDie
            );
          const early = scenario === "intervening";
          const pending = scenario === "waiting";
          let samples = 0;
          const sample = Effect.sync(() => {
            samples++;
            const recipients = direct.sampled(42, [
              [c, 42],
              [c, 40],
            ]);
            expect(recipients).toEqual([]);
            return recipients;
          });
          // Publish after the visit releases the address lock. C has already used
          // its ordinary slot unless the first hint arrived just after A.
          control.after = () =>
            Effect.gen(function* () {
              if (visits.length === (early ? 1 : 3)) yield* send("one", 40);
              if (visits.length !== (early ? 2 : 4)) return;
              expect(waiting("c")).toEqual([formatNudge(c)]);
              if (!pending) {
                runNext("c");
                expect(bodies(yield* takeMail(bus, c, "c").pipe(Effect.orDie))).toEqual(["one"]);
              }
              yield* send("two", 42);
            });
          yield* sweep(sample, direct.take);
          expect(visits.splice(0)).toEqual(
            early ? ["codex/a", c, "codex/b", c, d] : ["codex/a", "codex/b", c, c, d]
          );
          expect(samples).toBe(0);
          expect(waiting("c")).toEqual(early || pending ? [formatNudge(c)] : []);

          control.after = (address) => {
            if (address === "codex/a") return TestClock.adjust("16 seconds");
            if (visits.length === 2 && address === c)
              expect(waiting("c")).toEqual([formatNudge(c)]);
            return Effect.void;
          };
          yield* sweep(sample, direct.take);
          expect(samples).toBe(1);
          expect(visits.splice(0)).toEqual(
            early ? ["codex/a", "codex/b", c, d] : ["codex/a", c, "codex/b", c, d]
          );
          expect(waiting("c")).toEqual([formatNudge(c)]);
          expect(bodies(yield* takeMail(bus, c, "c"))).toEqual(pending ? ["one", "two"] : ["two"]);
          control.after = () => Effect.void;
          yield* sweep(sample, direct.take);
          expect(visits).toEqual(["codex/a", "codex/b", c, d]);
        })
      )
  );

  test("a missed ready revisit precedes fresh hints and a coalesced repeat follows both", () =>
    run(
      Effect.gen(function* () {
        const { bus, visits, gate, sweep } = yield* slowSweep;
        yield* Deferred.succeed(gate, undefined);
        for (const name of ["e", "f"])
          yield* bus.join({
            address: "codex/" + name,
            runtime: "codex",
            session: name,
            cwd: process.cwd(),
            codexThreadId: name,
          });
        const [a, b, c, d, e, f] = [
          "codex/a",
          "codex/b",
          "codex/c",
          "codex/d",
          "codex/e",
          "codex/f",
        ] as const;
        // E takes the last gap. D is ready but misses a visit. E has a repeat.
        yield* sweep(undefined, () =>
          visits.length === 5 ? [e] : visits.length === 6 ? [e, d] : []
        );
        expect(visits.splice(0)).toEqual([a, b, c, d, e, e, f]);
        const fresh = [f];
        yield* sweep(undefined, () => fresh.splice(0));
        expect(visits).toEqual([a, d, b, f, c, e, d, e, f]);
      })
    ));

  test("a newer sampled revisit can run before the protected ordinary slot", () =>
    run(
      Effect.gen(function* () {
        const { visits, gate, blocked, sweep } = yield* slowSweep;
        const direct = makeRecipientHints();
        direct.note("codex/d", 40);
        const fiber = yield* Effect.forkChild(
          sweep(
            Effect.sync(() =>
              direct.sampled(41, [
                ["codex/d", 41],
                ["codex/d", 40],
              ])
            ),
            direct.take
          )
        );
        yield* Deferred.await(blocked);
        yield* TestClock.adjust("15 seconds");
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(fiber);
        expect(visits).toEqual(["codex/a", "codex/d", "codex/b", "codex/d", "codex/c", "codex/d"]);
      })
    ));

  test("a hot address gets only one local extra during a short pass", () =>
    run(
      Effect.gen(function* () {
        const { visits, gate, sweep } = yield* slowSweep;
        yield* Deferred.succeed(gate, undefined);
        yield* sweep(Effect.succeed([]), () => ["codex/a"]);
        expect(visits).toEqual(["codex/a", "codex/a", "codex/b", "codex/c", "codex/d"]);
      })
    ));

  test("a pending local repeat gets one new chance after a failed sample", () =>
    run(
      Effect.gen(function* () {
        const { visits, gate, blocked, sweep } = yield* slowSweep;
        const fiber = yield* Effect.forkChild(
          sweep(Effect.fail(new LedgerError({ message: "sample unavailable" })), () =>
            visits.length === 1 || visits.length === 2 ? ["codex/a"] : []
          )
        );
        yield* Deferred.await(blocked);
        yield* TestClock.adjust("15 seconds");
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(fiber);
        expect(visits).toEqual(["codex/a", "codex/a", "codex/b", "codex/a", "codex/c", "codex/d"]);
      })
    ));

  test("continuous direct and sampled hints share at most one promotion between ordinary visits", () =>
    run(
      Effect.gen(function* () {
        const { control, visits, gate, sweep, send, waiting, daemonState } = yield* slowSweep;
        control.slow = true;
        yield* send("mail");
        yield* Deferred.succeed(gate, undefined);
        let samples = 0;
        yield* sweep(
          Effect.sync(() => {
            samples++;
            return ["codex/d"];
          }),
          () => (visits.length ? ["codex/a"] : [])
        );
        expect(samples).toBe(3);
        expect(visits).toEqual([
          "codex/a",
          "codex/a",
          "codex/b",
          "codex/a",
          "codex/c",
          "codex/a",
          "codex/d",
        ]);
        expect(waiting("t-1")).toHaveLength(1);
        expect(daemonState.borrows).toEqual(["t-1"]);
      })
    ));

  test("slow delivery revisits an earlier peer for a burst and still finishes the ordinary sweep", () =>
    run(
      Effect.gen(function* () {
        const { bus, send, visits, gate, blocked, sweep, waiting, daemonState } = yield* slowSweep;
        let samples = 0;
        const attempt = sweep(
          Effect.sync(() => {
            samples++;
            return ["codex/a", "codex/a", "codex/a", "codex/remote"];
          })
        );
        const fiber = yield* Effect.forkChild(attempt);
        yield* Deferred.await(blocked);
        for (const body of ["one", "two", "three"]) yield* send(body);
        yield* TestClock.adjust("15 seconds");
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(fiber);
        expect(visits).toEqual(["codex/a", "codex/b", "codex/a", "codex/c", "codex/d"]);
        expect(waiting("t-1")).toHaveLength(1);
        expect(daemonState.borrows).toEqual(["t-1"]);
        yield* attempt;
        expect(samples).toBe(1);
        expect((yield* takeMail(bus, "codex/a", "t-1")).map((x) => x.body)).toEqual([
          "one",
          "two",
          "three",
        ]);
      })
    ));

  test("slow delivery revisits hinted peers in order ahead of pending hints and still advances", () =>
    run(
      Effect.gen(function* () {
        const { bus, send, visits, gate, blocked, sweep, waiting, daemonState, control } =
          yield* slowSweep;
        yield* bus.join({
          address: "codex/e",
          runtime: "codex",
          session: "e",
          cwd: process.cwd(),
          codexThreadId: "e",
        });
        control.slow = true;
        const samples = [
          ["codex/c", "codex/d", "codex/e"],
          ["codex/c", "codex/a", "codex/c"],
        ];
        const fiber = yield* Effect.forkChild(sweep(Effect.sync(() => samples.shift() ?? [])));
        yield* Deferred.await(blocked);
        // C has already had its early visit. The two new hints for C must keep its place ahead of A.
        const sendC = (body: string) =>
          bus.publish({ from: "claude/b", session: sid("claude/b"), to: ["codex/c"], body });
        yield* sendC("first");
        yield* send("also waiting");
        yield* sendC("second");
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(fiber);
        expect(bodies(yield* takeMail(bus, "codex/c", "c"))).toEqual(["first", "second"]);
        expect({
          visits,
          borrows: daemonState.borrows,
          c: waiting("c"),
          a: waiting("t-1"),
        }).toEqual({
          visits: ["codex/a", "codex/c", "codex/b", "codex/c", "codex/d", "codex/a", "codex/e"],
          borrows: ["c", "t-1"],
          c: [formatNudge("codex/c")],
          a: [formatNudge("codex/a")],
        });
      })
    ));

  test("a stale address hint cannot post after the owner reads", () =>
    run(
      Effect.gen(function* () {
        const { bus, send, visits, gate, blocked, sweep, waiting, daemonState } = yield* slowSweep;
        let samples = 0;
        const attempt = sweep(
          Effect.gen(function* () {
            samples++;
            if (samples === 1) yield* takeMail(bus, "codex/a", "t-1").pipe(Effect.orDie);
            yield* TestClock.adjust("1 second");
            return ["codex/a", "codex/d"];
          })
        );
        const fiber = yield* Effect.forkChild(attempt);
        yield* Deferred.await(blocked);
        yield* send("already handled");
        yield* TestClock.adjust("15 seconds");
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(fiber);
        expect(visits).toEqual(["codex/a", "codex/b", "codex/a", "codex/c", "codex/d"]);
        expect(samples).toBe(1);
        expect(waiting("t-1")).toEqual([]);
        expect(daemonState.borrows).toEqual([]);
      })
    ));

  test("repeated hints for unchanged mail do not starve ordinary visits or duplicate a waiting nudge", () =>
    run(
      Effect.gen(function* () {
        const { control, visits, gate, sweep, send, waiting, daemonState } = yield* slowSweep;
        control.slow = true;
        yield* send("mail");
        yield* Deferred.succeed(gate, undefined);
        yield* sweep(Effect.succeed(["codex/a"]));
        expect(visits).toEqual([
          "codex/a",
          "codex/a",
          "codex/b",
          "codex/a",
          "codex/c",
          "codex/a",
          "codex/d",
        ]);
        expect(waiting("t-1")).toHaveLength(1);
        expect(daemonState.borrows).toEqual(["t-1"]);
      })
    ));

  test("a same-pass revisit honors a refusal for the join that replaced discovery", () =>
    run(
      Effect.gen(function* () {
        const { control, visits, gate, sweep, send, queueState } = yield* slowSweep;
        control.slow = true;
        control.rejoin = true;
        queueState.queue = "subagent";
        yield* send("mail");
        yield* Deferred.succeed(gate, undefined);
        yield* sweep(Effect.succeed(["codex/a"]));
        expect(visits.filter((address) => address === "codex/a").length).toBeGreaterThan(1);
        expect(queueState.opened).toBe(1);
      })
    ));

  test("a stalled recipient hint costs one bounded attempt and does not skip peers", () =>
    run(
      Effect.gen(function* () {
        const { visits, gate, blocked, sweep } = yield* slowSweep;
        let samples = 0;
        const fiber = yield* Effect.forkChild(
          sweep(
            Effect.suspend(() => {
              samples++;
              return Effect.never;
            })
          )
        );
        yield* Deferred.await(blocked);
        yield* TestClock.adjust("15 seconds");
        yield* Deferred.succeed(gate, undefined);
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(fiber);
        expect(visits).toEqual(["codex/a", "codex/b", "codex/c", "codex/d"]);
        expect(samples).toBe(1);
      })
    ));

  test("a Codex thread is nudged with none of its mail, and its messages stay unread", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, deliver } = yield* setup;
        yield* bus.publish({
          from: "claude/b",
          session: sid("claude/b"),
          to: ["codex/a"],
          subject: "private subject",
          body: "private body",
        });
        yield* deliver;
        expect(waiting("t-1")).toEqual([formatNudge("codex/a")]);
        const text = waiting("t-1")[0] ?? "";
        expect(text).toStartWith('[agent-bus] New messages for "codex/a".');
        for (const leaked of ["private", "claude/b"]) expect(text).not.toContain(leaked);
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["hi", "private body"]);
      })
    ));

  test("more mail while a nudge waits adds nothing, and starts no app-server once covered", () =>
    run(
      Effect.gen(function* () {
        const { waiting, queueState, deliver, send } = yield* setup;
        yield* deliver;
        yield* send("two");
        yield* deliver;
        expect(queueState.opened).toBe(2);
        yield* deliver;
        expect(queueState.opened).toBe(2);
        expect(waiting("t-1").length).toBe(1);
      })
    ));

  test("once the nudge has run, only mail it didn't cover, or a partial read, is nudged again", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, runNext, deliver, send } = yield* setup;
        yield* deliver;
        runNext("t-1");
        // The thread didn't read: nothing new, so no nudge.
        yield* deliver;
        expect(waiting("t-1")).toEqual([]);
        // New mail arrives: one nudge.
        yield* send("two");
        yield* deliver;
        expect(waiting("t-1").length).toBe(1);

        // The thread reads part of it: the rest is nudged.
        runNext("t-1");
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1", 1))).toEqual(["hi"]);
        yield* deliver;
        expect(waiting("t-1").length).toBe(1);
        // It reads everything: nothing more.
        runNext("t-1");
        yield* takeMail(bus, "codex/a", "t-1");
        yield* deliver;
        expect(waiting("t-1")).toEqual([]);
      })
    ));

  test("mail read another way while a nudge waits, then new mail, adds nothing", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, deliver, send } = yield* setup;
        yield* deliver;
        for (const body of ["two", "three"]) {
          // The owner reads mid-turn; the nudge still waits.
          yield* takeMail(bus, "codex/a", "t-1");
          yield* send(body);
          yield* deliver;
        }
        expect(waiting("t-1").length).toBe(1);
      })
    ));

  test("a woken thread that rejoins before reading isn't nudged again; a replay, a leave or a takeover starts over", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, runNext, holds, deliver, send, join: rejoin } = yield* setup;
        const joinA = (extra: Partial<JoinInput> = {}) =>
          bus.join({
            address: "codex/a",
            runtime: "codex",
            session: "t-1",
            cwd: process.cwd(),
            codexThreadId: "t-1",
            ...extra,
          });
        yield* deliver;
        const covered = holds.get("codex/a")?.covered;
        // The nudge runs, and its turn rejoins before reading: the same mail, so no second nudge.
        runNext("t-1");
        yield* rejoin;
        yield* deliver;
        expect(waiting("t-1")).toEqual([]);
        expect(holds.get("codex/a")?.covered).toEqual(covered);
        // Twice over, between cycles.
        yield* rejoin;
        yield* rejoin;
        yield* deliver;
        expect(waiting("t-1")).toEqual([]);

        // A replay asks for its mail again: woken afresh, though the unread mail is the same.
        yield* joinA({ replay: true });
        yield* deliver;
        expect(waiting("t-1").length).toBe(1);
        runNext("t-1");
        // So is a join after a leave, even when both land between cycles.
        yield* bus.leave("codex/a", "t-1");
        yield* rejoin;
        yield* deliver;
        expect(waiting("t-1").length).toBe(1);
        runNext("t-1");
        // And either, followed by ordinary rejoins before the next cycle.
        yield* joinA({ replay: true });
        yield* rejoin;
        yield* deliver;
        expect(waiting("t-1").length).toBe(1);
        runNext("t-1");
        yield* bus.leave("codex/a", "t-1");
        yield* rejoin;
        yield* rejoin;
        yield* deliver;
        expect(waiting("t-1").length).toBe(1);
        runNext("t-1");
        // And new mail after a rejoin is woken as before.
        yield* rejoin;
        yield* send("two");
        yield* deliver;
        expect(waiting("t-1").length).toBe(1);

        // A takeover by another thread starts over for it.
        const holder = (yield* bus.peers).find((peer) => peer.address === "codex/a");
        yield* bus.join({
          address: "codex/a",
          runtime: "codex",
          session: "t-2",
          cwd: process.cwd(),
          codexThreadId: "t-2",
          takeover: holder?.joinId,
        });
        yield* deliver;
        expect(waiting("t-2").length).toBe(1);
      })
    ));

  test("a rejoin keeps the reconcile schedule", () =>
    run(
      Effect.gen(function* () {
        const { waiting, runNext, holds, deliver, join: rejoin } = yield* setup;
        yield* deliver;
        runNext("t-1");
        yield* TestClock.adjust("5 minutes");
        yield* deliver;
        expect(holds.get("codex/a")?.covered?.reconciles).toBe(1);
        runNext("t-1");
        yield* rejoin;
        // Not due again for 15 minutes from the reconcile, rejoin or not.
        yield* TestClock.adjust("5 minutes");
        yield* deliver;
        expect(waiting("t-1")).toEqual([]);
        yield* TestClock.adjust("10 minutes");
        yield* deliver;
        expect(waiting("t-1").length).toBe(1);
        expect(holds.get("codex/a")?.covered?.reconciles).toBe(2);
      })
    ));

  test("once the mail is read, our waiting nudge is removed, and nothing of the owner's", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, put, queueState, holds, deliver } = yield* setup;
        yield* deliver;
        // The owner's own input, one quoting our header, and one that is our text word for word.
        put("t-1", "my own input");
        put("t-1", `${formatNudge("codex/a").split(".")[0]}. please`);
        put("t-1", formatNudge("codex/a"));
        yield* takeMail(bus, "codex/a", "t-1");
        yield* deliver;
        expect(queueState.removed).toEqual(["q1"]);
        expect(cleanupLogs()).toEqual([
          "Info: Codex nudge cleanup for codex/a: Codex reported deletion (no unread mail at this check)",
        ]);
        expect(waiting("t-1")).toEqual([
          "my own input",
          `${formatNudge("codex/a").split(".")[0]}. please`,
          formatNudge("codex/a"),
        ]);
        expect(holds.get("codex/a")?.posted).toBeUndefined();
        // Removal is tried once: later cycles start no app-server for it.
        const opened = queueState.opened;
        yield* deliver;
        expect(queueState.opened).toBe(opened);
      })
    ));

  test("a copy of our nudge that the owner queued is never removed", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, put, runNext, queueState, holds, deliver, send } = yield* setup;
        yield* deliver;
        runNext("t-1");
        // The owner pastes our text word for word; new mail finds it waiting and adds nothing.
        put("t-1", formatNudge("codex/a"));
        yield* send("two");
        yield* deliver;
        expect(waiting("t-1")).toEqual([formatNudge("codex/a")]);
        yield* takeMail(bus, "codex/a", "t-1");
        yield* deliver;
        expect(queueState.removed).toEqual([]);
        expect(waiting("t-1")).toEqual([formatNudge("codex/a")]);
        expect(holds.get("codex/a")?.posted).toBeUndefined();
      })
    ));

  test("removal needs both of our ids and our text: an item matching only some of them is left", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, put, queued, replace, runNext, queueState, deliver, send } =
          yield* setup;
        // Our id, our text, another client id.
        yield* deliver;
        const ours = queued("t-1")[0];
        replace("t-1", ours?.id, {
          id: ours?.id,
          clientUserMessageId: "other",
          plainText: true,
          text: ours?.text ?? "",
        });
        yield* takeMail(bus, "codex/a", "t-1");
        yield* deliver;
        expect(queueState.removed).toEqual([]);
        runNext("t-1");
        // Ours has run; the owner queues our text word for word, with ids of its own.
        yield* send("two");
        yield* deliver;
        runNext("t-1");
        put("t-1", formatNudge("codex/a"));
        yield* takeMail(bus, "codex/a", "t-1");
        yield* deliver;
        expect(queueState.removed).toEqual([]);
        expect(waiting("t-1")).toEqual([formatNudge("codex/a")]);
      })
    ));

  test.each(["owner deleted", "writer started"] as const)(
    "queue absence after %s does not show whether the nudge ran",
    (event) =>
      run(
        Effect.gen(function* () {
          const { bus, waiting, runNext, dropNext, started, queueState, holds, deliver } =
            yield* setup;
          yield* deliver;
          if (event === "owner deleted") dropNext("t-1");
          else runNext("t-1");
          expect(started.map(({ id }) => id)).toEqual(event === "writer started" ? ["q1"] : []);
          yield* takeMail(bus, "codex/a", "t-1");
          yield* deliver;
          expect(waiting("t-1")).toEqual([]);
          expect(queueState.removed).toEqual([]);
          expect(holds.get("codex/a")?.posted).toBeUndefined();
          expect(cleanupLogs()).toEqual([
            "Info: Codex nudge cleanup for codex/a: recorded nudge not listed (no unread mail at this check)",
          ]);
        })
      )
  );

  test("an edited nudge is left, and the record is cleared", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, edit, queued, queueState, holds, deliver } = yield* setup;
        yield* deliver;
        // The owner edits our nudge, which keeps its ids: it is theirs now.
        edit("t-1", queued("t-1")[0]?.id, "my edit");
        yield* takeMail(bus, "codex/a", "t-1");
        yield* deliver;
        expect(queueState.removed).toEqual([]);
        expect(waiting("t-1")).toEqual(["my edit"]);
        expect(holds.get("codex/a")?.posted).toBeUndefined();
        expect(cleanupLogs()).toEqual([
          "Info: Codex nudge cleanup for codex/a: listed item no longer matched; left unchanged (no unread mail at this check)",
        ]);
      })
    ));

  test.each(["unchanged", "owner edit", "replacement", "takeover"] as const)(
    "pre-spawn deferral preserves exact cleanup until the next idle visit (%s)",
    (change) =>
      run(
        Effect.gen(function* () {
          const { bus, daemon, holds, queued, edit, replace, queueState, deliver } = yield* setup;
          yield* deliver;
          const posted = holds.get("codex/a")?.posted;
          const [item] = queued("t-1");
          if (!item || !posted) throw new Error("Expected an acknowledged post");
          yield* takeMail(bus, "codex/a", "t-1");
          let attempts = 0;
          yield* deliverOnce(
            Effect.suspend(() => {
              attempts++;
              return Effect.fail(helperDeferred);
            }),
            daemon,
            holds
          );
          expect(attempts).toBe(1);
          expect(holds.get("codex/a")?.posted).toBe(posted);
          expect(queueState.removed).toEqual([]);
          if (change === "owner edit") edit("t-1", item.id, "mine");
          if (change === "replacement") replace("t-1", item.id, { ...item, id: "other" });
          if (change === "takeover") {
            const holder = (yield* bus.peers).find((peer) => peer.address === "codex/a");
            yield* bus.join({
              address: "codex/a",
              runtime: "codex",
              session: "t-2",
              cwd: process.cwd(),
              codexThreadId: "t-2",
              takeover: holder?.joinId,
            });
          }
          yield* deliver;
          expect(queueState.removed).toEqual(change === "unchanged" ? [posted.id] : []);
          expect(holds.get("codex/a")?.posted).toBeUndefined();
          expect(queued("t-1")).toHaveLength(change === "unchanged" ? 0 : 1);
        })
      )
  );

  test("a removal that fails, or finds the item taken, clears the record without back-off", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, runNext, queueState, holds, deliver, send } = yield* setup;
        for (const failure of ["not deleted", "fail", "list fails"] as const) {
          yield* deliver;
          expect(holds.get("codex/a")?.posted).toBeDefined();
          yield* takeMail(bus, "codex/a", "t-1");
          if (failure === "list fails") queueState.queue = "fail";
          else queueState.remove = failure;
          yield* deliver;
          expect(holds.get("codex/a")?.posted).toBeUndefined();
          expect(holds.get("codex/a")?.failures).toBe(0);
          queueState.queue = "accept";
          queueState.remove = "accept";
          // A nudge the removal missed runs once, as an empty turn; the next mail is woken at once.
          if (waiting("t-1").length > 0) runNext("t-1");
          yield* send(failure);
        }
        expect(cleanupLogs()).toEqual([
          "Info: Codex nudge cleanup for codex/a: Codex did not confirm deletion (no unread mail at this check)",
          "Info: Codex nudge cleanup for codex/a: thread/queue/delete failed (no unread mail at this check)",
          "Info: Codex nudge cleanup for codex/a: thread/queue/list failed (no unread mail at this check)",
        ]);
      })
    ));

  test("a waiting nudge stays while any of the mail it covers is unread, and new mail after a removal is woken", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, queueState, deliver, send } = yield* setup;
        yield* send("two");
        yield* deliver;
        // A partial read leaves the nudge for the rest.
        yield* takeMail(bus, "codex/a", "t-1", 1);
        yield* deliver;
        expect(queueState.removed).toEqual([]);
        expect(waiting("t-1").length).toBe(1);
        yield* takeMail(bus, "codex/a", "t-1");
        yield* deliver;
        expect(waiting("t-1")).toEqual([]);
        yield* send("three");
        yield* deliver;
        expect(waiting("t-1").length).toBe(1);
      })
    ));

  test("a nudge whose borrow or rollout read failed is still known, and removed once the mail is read, back-off or not", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, daemonState, queueState, holds, deliver, send } = yield* setup;
        daemonState.answer = "fails";
        yield* deliver;
        expect(holds.get("codex/a")?.failures).toBe(1);
        expect(holds.get("codex/a")?.posted).toBeDefined();
        // Read mid-turn, inside the back-off: removed at once, and nothing posted meanwhile.
        yield* takeMail(bus, "codex/a", "t-1");
        yield* deliver;
        expect(waiting("t-1")).toEqual([]);
        yield* send("two");
        yield* deliver;
        expect(waiting("t-1")).toEqual([]);
        yield* TestClock.adjust("30 seconds");
        daemonState.answer = "loaded";
        queueState.readFails = true;
        yield* deliver;
        expect(waiting("t-1").length).toBe(1);
        // A second failure in a row: the back-off doubles.
        expect(holds.get("codex/a")?.failures).toBe(2);
        expect(holds.get("codex/a")?.posted).toBeDefined();
        yield* takeMail(bus, "codex/a", "t-1");
        yield* deliver;
        expect(waiting("t-1")).toEqual([]);
        // Removal outcomes are not warnings.
        expect(logs.filter((line) => line.startsWith("Warn") && line.includes("remove"))).toEqual(
          []
        );
      })
    ));

  test("a rejoin after the cycle read its peers starts the back-off over for the new join", () =>
    run(
      Effect.gen(function* () {
        const { bus, daemonState, holds, deliver, send } = yield* setup;
        // A second peer, which the cycle reaches after codex/a.
        const joinZero = bus.join({
          address: "codex/0",
          runtime: "codex",
          session: "t-0",
          cwd: process.cwd(),
          codexThreadId: "t-0",
        });
        const mailZero = (body: string) =>
          bus.publish({ from: "claude/b", session: sid("claude/b"), to: ["codex/0"], body });
        yield* joinZero;
        yield* mailZero("x");
        daemonState.answer = "fails";
        yield* deliver;
        expect(holds.get("codex/0")?.failures).toBe(1);
        yield* TestClock.adjust("30 seconds");
        yield* send("two");
        yield* mailZero("y");
        daemonState.borrows = [];
        daemonState.gate = yield* Deferred.make<void>();
        const cycle = yield* Effect.forkChild(deliver);
        while (daemonState.borrows.length === 0) yield* Effect.promise(() => Bun.sleep(5));
        expect(daemonState.borrows).toEqual(["t-1"]);
        // codex/0 rejoins after the cycle read the peers, before its turn comes.
        yield* joinZero;
        yield* Deferred.succeed(daemonState.gate, undefined);
        yield* Fiber.join(cycle);
        daemonState.gate = undefined;
        expect(daemonState.borrows).toEqual(["t-1", "t-0"]);
        // The new join's first failure, not the old join's second.
        expect(holds.get("codex/0")?.failures).toBe(1);
      })
    ));

  test.each(["ordinary", "assigned"])(
    "a thread that rejoins during an %s borrow isn't nudged again",
    (mode) =>
      run(
        Effect.gen(function* () {
          const {
            bus,
            holds,
            send,
            waiting,
            runNext,
            openQueue,
            daemon,
            daemonState: state,
            deliver,
            join: rejoin,
          } = yield* setup;
          const native = { openQueue, daemon };
          const home: CodexHome = { kind: "default", native };
          const routes: CodexAssignment[] = [{ ...(yield* holding(bus)), home }];
          const homes = new Map([["t-1", home]]);
          const sweep =
            mode === "assigned"
              ? sweepHomes(bus, { inventory: () => ({ homes, assignments: routes }) }, holds)
              : deliver;
          state.gate = yield* Deferred.make<void>();
          const borrowing = yield* Effect.forkChild(sweep);
          while (state.borrows.length === 0) yield* Effect.promise(() => Bun.sleep(5));
          // The borrowed turn runs the nudge and rejoins before the borrow answers.
          runNext("t-1");
          yield* rejoin;
          yield* Deferred.succeed(state.gate, undefined);
          yield* Fiber.join(borrowing);
          state.gate = undefined;
          if (mode === "assigned") {
            yield* sweep; // Stale proof must not erase evidence of the completed post.
            routes[0] = { ...(yield* holding(bus)), home };
          }
          yield* sweep;
          expect(waiting("t-1")).toEqual([]);
          expect(state.borrows).toEqual(["t-1"]);
          yield* send("new mail");
          yield* sweep;
          expect(waiting("t-1")).toEqual([formatNudge("codex/a")]);
          expect(state.borrows).toEqual(["t-1", "t-1"]);
        })
      )
  );

  test("an add that lands but reports failure is retried without a second nudge", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, queueState, holds, deliver } = yield* setup;
        queueState.queue = "lands, then fails";
        yield* deliver;
        expect(waiting("t-1").length).toBe(1);
        expect(holds.get("codex/a")?.failures).toBe(1);
        expect(logs).toContain(
          "Warn: Codex wake step failed for codex/a: thread/queue/add: no answer within 2 seconds. Next attempt in 30s."
        );

        queueState.queue = "accept";
        yield* TestClock.adjust("30 seconds");
        yield* deliver;
        expect(waiting("t-1").length).toBe(1);
        expect(holds.get("codex/a")?.failures).toBe(0);
        expect(logs).toContain(
          "Info: Codex wake attempt for codex/a: matching nudge listed; daemon accepted thread/resume"
        );
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["hi"]);
      })
    ));

  test("an unanswered add taken before retry does not immediately post again", () =>
    run(
      Effect.gen(function* () {
        const {
          bus,
          waiting,
          runNext,
          started,
          queueState,
          daemonState,
          deliver,
          send,
          openQueue,
          holds,
        } = yield* setup;
        queueState.queue = "lands, then fails";
        // Neither opening the helper nor checking the listener spends the reminder interval.
        const opening = yield* Deferred.make<void>();
        const slow = Deferred.succeed(opening, undefined).pipe(
          Effect.andThen(Effect.sleep("1 second")),
          Effect.andThen(openQueue),
          Effect.map(
            (queue): Queue => ({
              ...queue,
              add: (id, text, lost, deadline) =>
                Effect.gen(function* () {
                  // The six-second budget began before opening, not at add.
                  expect(deadline).toBe(6_000_000_000n);
                  yield* Effect.sleep("1 second");
                  const sent = yield* Clock.currentTimeMillis;
                  return yield* queue.add(id, text, (client) => lost?.(client, sent));
                }),
            })
          )
        );
        const post = yield* Effect.forkChild(deliverOnce(slow, fakeDaemon().daemon, holds));
        yield* Deferred.await(opening);
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(post);
        runNext("t-1");
        expect(started).toHaveLength(1);
        queueState.queue = "accept";
        yield* TestClock.adjust("30 seconds");
        yield* deliver;
        expect(waiting("t-1")).toEqual([]);
        expect(daemonState.borrows).toEqual([]);
        yield* TestClock.adjust("269 seconds");
        yield* deliver;
        expect(waiting("t-1")).toEqual([]);
        yield* TestClock.adjust("1 second");
        yield* deliver;
        expect(waiting("t-1")).toHaveLength(1);
        runNext("t-1");
        yield* send("new mail");
        yield* deliver;
        expect(waiting("t-1")).toHaveLength(1);
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["hi", "new mail"]);
      })
    ));

  test("a delayed owner comparison leaves the shared daemon available to the next peer", () =>
    run(
      Effect.gen(function* () {
        const { bus, openQueue, holds, queued } = yield* setup;
        yield* bus.join({
          address: "codex/b",
          runtime: "codex",
          session: "t-2",
          codexThreadId: "t-2",
          cwd: process.cwd(),
        });
        yield* bus.publish({
          from: "claude/b",
          session: sid("claude/b"),
          to: ["codex/b"],
          body: "next",
        });
        const attempts: string[] = [];
        const comparing = yield* Deferred.make<void>();
        const sweep = deliverOnce(
          openQueue,
          {
            borrow: (id) =>
              Effect.gen(function* () {
                attempts.push(id);
                if (attempts.length === 1) {
                  yield* Deferred.succeed(comparing, undefined);
                  yield* Effect.sleep("2 seconds");
                  return yield* new CodexError({
                    method: "compare-owner",
                    message: "no answer within 2s",
                  });
                }
                return "loaded" as const;
              }),
          },
          holds
        );
        const first = yield* Effect.forkChild(sweep);
        yield* Deferred.await(comparing);
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(first);
        expect(attempts).toEqual(["t-1", "t-2"]);
        const before = [...queued("t-1")];
        expect(before).toHaveLength(1);
        expect(holds.get("codex/a")?.failures).toBe(1);
        yield* TestClock.adjust("14 seconds");
        yield* sweep;
        expect(attempts).toHaveLength(2);
        yield* TestClock.adjust("1 second");
        yield* sweep;
        expect(attempts).toEqual(["t-1", "t-2", "t-1"]);
        expect(queued("t-1")).toEqual(before);
      })
    ));

  const holding = (bus: BusFixture["Service"], address = "codex/a", session = "t-1") =>
    Effect.gen(function* () {
      const { binding } = yield* bus.observeWake({ address, session });
      const peer = (yield* bus.localPeers).find((p) => p.address === address);
      if (!peer) throw new Error("missing fixture holder");
      return { binding, joinId: peer.joinId };
    });

  // A refused destination must skip even the position lookup. Observe only this
  // sweep, leaving owner reads and changes of holding outside the measurement.
  const expectScans = (sweep: ReturnType<typeof sweepHomes>, ...addresses: string[]) =>
    Effect.gen(function* () {
      const ledger = yield* Ledger;
      const position = spyOn(ledger, "mailboxAt");
      const evidence = spyOn(ledger, "mailboxEvidenceAt");
      try {
        yield* sweep;
        expect(evidence).toHaveBeenCalledTimes(addresses.length);
        expect(position.mock.calls.map(([address]) => address).sort()).toEqual(addresses);
      } finally {
        position.mockRestore();
        evidence.mockRestore();
      }
    });

  const desktopFixture = Effect.gen(function* () {
    const { bus, join, holds, send } = yield* setup;
    const fixed = fakeQueue();
    const holder = {
      confirmed: true,
      checks: Array<string>(),
      listings: Array<"cleanup" | undefined>(),
    };
    fixed.queueState.rollout = () => {
      throw new Error("Desktop must stop before rollout");
    };
    const ordinary = { ...fakeQueue(), ...fakeDaemon() };
    let enabled = true;
    let withdrawOnList = false;
    const home: CodexHome = {
      kind: "desktop",
      native: {
        enrolled: true,
        admission: makeAdmission().admission,
        openQueue: Effect.map(fixed.openQueue, (queue) => ({
          ...queue,
          add: (...args: Parameters<Queue["add"]>) => {
            holder.checks.push(args[0]);
            return holder.confirmed
              ? queue.add(...args)
              : Effect.fail(new CodexError({ method: "desktop-holder", message: "unconfirmed" }));
          },
          list: (threadId: string, purpose?: "cleanup") =>
            queue.list(threadId).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  holder.listings.push(purpose);
                  if (withdrawOnList) enabled = false;
                })
              )
            ),
        })),
      },
    };
    const held = Bun.randomUUIDv7();
    const homes = new Map<string, CodexHome | "held">([
      ["t-1", home],
      [held, "held"],
    ]);
    const snapshot = (active: {
      binding: CodexAssignment["binding"];
      joinId: string;
    }): CodexInventory => ({
      homes,
      assignments: [{ ...active, home }],
      ordinary: {
        home: { kind: "default", native: ordinary },
        reservedAddresses: new Set(["codex/a", "codex/withdrawn"]),
      },
    });
    let view = snapshot(yield* holding(bus));
    const destinations = { inventory: () => (enabled ? view : undefined) };
    return {
      bus,
      holds,
      destinations,
      send,
      fixed,
      holder,
      ordinary,
      join,
      held,
      addPeer: (address: string, session: string) =>
        Effect.gen(function* () {
          yield* bus.join({
            address,
            session,
            runtime: "codex",
            cwd: process.cwd(),
            codexThreadId: session,
          });
          yield* bus.publish({
            from: "claude/b",
            session: sid("claude/b"),
            to: [address],
            body: "mail",
          });
        }),
      grant: () =>
        holding(bus).pipe(
          Effect.map((active) => {
            view = snapshot(active);
          })
        ),
      enable: (value: boolean) => {
        enabled = value;
      },
      withdraw: () => {
        withdrawOnList = true;
      },
      sweep: sweepHomes(bus, destinations, holds),
    };
  });

  test("fixed Desktop rechecks the holder after one poll and backs off repeated failures", () =>
    run(
      Effect.gen(function* () {
        const { fixed, holder, holds, ordinary, sweep } = yield* desktopFixture;
        holder.confirmed = false;
        yield* expectScans(sweep, "codex/a");
        yield* TestClock.adjust("14 seconds");
        yield* expectScans(sweep);
        expect(holder.checks).toEqual(["t-1"]);
        yield* TestClock.adjust("1 second");
        yield* expectScans(sweep, "codex/a");
        holder.confirmed = true;
        yield* TestClock.adjust("29 seconds");
        yield* expectScans(sweep);
        expect(holder.checks).toEqual(["t-1", "t-1"]);
        expect(fixed.waiting("t-1")).toEqual([]);
        expect(holds.get("codex/a")?.posted).toBeUndefined();
        expect(holds.get("codex/a")?.queued).toBeUndefined();
        expect(holds.get("codex/a")?.covered).toBeUndefined();
        yield* TestClock.adjust("1 second");
        yield* expectScans(sweep, "codex/a");
        yield* sweep;
        expect(holder.checks).toEqual(["t-1", "t-1", "t-1"]);
        expect(fixed.waiting("t-1")).toEqual([formatNudge("codex/a")]);
        expect(ordinary.queueState.opened).toBe(0);
        expect(ordinary.daemonState.borrows).toEqual([]);
      })
    ));

  test("fixed Desktop and ordinary fallback skip mailbox reads until the queue retry is due", () =>
    run(
      Effect.gen(function* () {
        const { addPeer, fixed, ordinary, sweep } = yield* desktopFixture;
        yield* addPeer("codex/b", "t-2");
        fixed.queueState.queue = "fail";
        ordinary.queueState.queue = "fail";
        yield* expectScans(sweep, "codex/a", "codex/b");
        fixed.queueState.queue = "accept";
        ordinary.queueState.queue = "accept";
        yield* TestClock.adjust("29 seconds");
        yield* expectScans(sweep);
        expect([fixed.queueState.opened, ordinary.queueState.opened]).toEqual([1, 1]);
        yield* TestClock.adjust("1 second");
        yield* expectScans(sweep, "codex/a", "codex/b");
        expect(fixed.waiting("t-1")).toEqual([formatNudge("codex/a")]);
        expect(ordinary.waiting("t-2")).toEqual([formatNudge("codex/b")]);
        expect(ordinary.daemonState.borrows).toEqual(["t-2"]);
      })
    ));

  test.each(["join", "provider"])(
    "a fixed Desktop refusal skips mailbox reads until a new %s is authorized",
    (change) =>
      run(
        Effect.gen(function* () {
          const { bus, fixed, sweep, join, grant, holds, destinations } = yield* desktopFixture;
          fixed.queueState.queue = "subagent";
          yield* expectScans(sweep, "codex/a");
          fixed.queueState.queue = "accept";
          yield* TestClock.adjust("1 hour");
          yield* expectScans(sweep);
          expect(fixed.queueState.opened).toBe(1);

          const discovered = yield* bus.localPeers;
          const replacement = fakeQueue();
          let current = destinations;
          if (change === "join") {
            yield* join;
            yield* grant();
          } else {
            const home: CodexHome = {
              kind: "desktop",
              native: {
                enrolled: true,
                admission: makeAdmission().admission,
                openQueue: replacement.openQueue,
              },
            };
            const homes = new Map([["t-1", home]]);
            const assignments = [{ ...(yield* holding(bus)), home }];
            current = { inventory: () => ({ homes, assignments }) };
          }
          const delayed = sweepHomes(
            { localPeers: Effect.succeed(discovered), deliverWake: bus.deliverWake },
            current,
            holds
          );
          yield* expectScans(delayed, "codex/a");
          expect((change === "join" ? fixed : replacement).waiting("t-1")).toEqual([
            formatNudge("codex/a"),
          ]);
          expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["hi"]);
        })
      )
  );

  test("fixed Desktop cleanup checks only the queue once after pickup", () =>
    run(
      Effect.gen(function* () {
        const { bus, fixed, sweep, holder } = yield* desktopFixture;
        yield* sweep;
        fixed.runNext("t-1");
        yield* takeMail(bus, "codex/a", "t-1");
        yield* sweep;
        yield* sweep;
        expect(holder.listings).toEqual([undefined, "cleanup"]);
        expect(fixed.queueState.removed).toEqual([]);
        expect(fixed.waiting("t-1")).toEqual([]);
      })
    ));

  test("fixed Desktop can clean up a posted nudge during back-off after a failed list", () =>
    run(
      Effect.gen(function* () {
        const { bus, fixed, sweep, holds } = yield* desktopFixture;
        yield* sweep;
        yield* TestClock.adjust("5 minutes");
        fixed.queueState.queue = "fail";
        yield* sweep;
        expect(holds.get("codex/a")?.failures).toBe(1);
        fixed.queueState.queue = "accept";
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["hi"]);
        yield* sweep;
        expect(fixed.queueState.removed).toEqual(["q1"]);
      })
    ));

  test("fixed Desktop reserves both identities across renewal and withdrawal while unrelated peers still wake", () =>
    run(
      Effect.gen(function* () {
        const { bus, join, fixed, ordinary, held, enable, grant, sweep, addPeer } =
          yield* desktopFixture;
        for (const [address, session] of [
          ["codex/alias", "t-1"],
          ["codex/withdrawn", "t-3"],
          ["codex/moved", held],
          ["codex/compact", held.replaceAll("-", "").toUpperCase()],
          ["codex/b", "t-2"],
        ] as const)
          yield* addPeer(address, session);
        enable(false);
        yield* expectScans(sweep);
        expect(ordinary.queueState.opened).toBe(0);
        expect(fixed.queueState.opened).toBe(0);
        yield* join;
        enable(true);
        yield* expectScans(sweep, "codex/b");
        expect(fixed.queueState.opened).toBe(0);
        expect(ordinary.daemonState.borrows).toEqual(["t-2"]);
        expect(ordinary.queueState.opened).toBe(1);
        yield* grant();
        yield* expectScans(sweep, "codex/a", "codex/b");
        expect(fixed.waiting("t-1")).toEqual([formatNudge("codex/a")]);
        expect(ordinary.daemonState.borrows).toEqual(["t-2"]);
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["hi"]);
        expect(bodies(yield* takeMail(bus, "codex/b", "t-2"))).toEqual(["mail"]);
        yield* sweep;
        expect(fixed.queueState.removed).toEqual(["q1"]);
        expect(ordinary.queueState.removed).toEqual(["q1"]);
      })
    ));

  const pendingDesktop = () => logs.filter((line) => line.includes("Desktop queue still lists"));

  test("fixed Desktop reports a listed acceptance once across new mail, partial reads and reminders", () =>
    run(
      Effect.gen(function* () {
        const { bus, fixed, holder, ordinary, send, sweep, join, grant } = yield* desktopFixture;
        fixed.queueState.clientUserMessageId = Bun.randomUUIDv7();
        yield* sweep;
        expect(pendingDesktop()).toEqual([]);
        yield* join;
        yield* grant();
        yield* send("two");
        yield* sweep;
        const notice = "Info: Desktop queue still lists the accepted nudge for codex/a";
        expect(pendingDesktop()).toEqual([notice]);
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1", 1))).toEqual(["hi"]);
        yield* sweep;
        yield* TestClock.adjust("5 minutes");
        yield* sweep;
        expect(fixed.waiting("t-1")).toEqual([formatNudge("codex/a")]);
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["two"]);
        yield* sweep;
        expect(pendingDesktop()).toEqual([notice]);
        expect(holder.listings).toEqual([undefined, undefined, undefined, undefined, "cleanup"]);
        expect(holder.checks).toEqual(["t-1"]);
        expect(fixed.queueState.removed).toEqual(["q1"]);
        expect(ordinary.queueState.opened).toBe(0);

        fixed.queueState.clientUserMessageId = Bun.randomUUIDv7();
        yield* send("three");
        yield* sweep;
        yield* TestClock.adjust("5 minutes");
        yield* sweep;
        expect(pendingDesktop()).toEqual([notice, notice]);
      })
    ));

  const desktopListings: Array<[string, (item: Queued, copy: Queued) => Queued[], number]> = [
    ["distinct copy first", (item, copy) => [copy, item], 1],
    ["owner copy only", (_, copy) => [copy], 0],
    ["duplicate", (item) => [item, item], 0],
    ["same queue ID", (item, copy) => [item, { ...copy, id: item.id, text: "other" }], 0],
    [
      "same client",
      (item, copy) => [
        item,
        { ...copy, clientUserMessageId: item.clientUserMessageId, text: "other" },
      ],
      0,
    ],
    [
      "crossed IDs",
      (item) => [item, { ...item, id: item.clientUserMessageId, clientUserMessageId: item.id }],
      0,
    ],
    ["changed client", (item) => [{ ...item, clientUserMessageId: Bun.randomUUIDv7() }], 0],
    ["changed queue ID", (item) => [{ ...item, id: "replacement" }], 0],
    ["edited", (item) => [{ ...item, text: item.text + " edited" }], 0],
    ["rich input", (item) => [{ ...item, plainText: false }], 0],
  ];
  test.each(desktopListings)("fixed Desktop checks the entire listing (%s)", (_, listing, count) =>
    run(
      Effect.gen(function* () {
        const { fixed, sweep, holder } = yield* desktopFixture;
        fixed.queueState.clientUserMessageId = Bun.randomUUIDv7();
        yield* sweep;
        const first = fixed.queued("t-1")[0];
        if (!first) throw new Error("missing accepted item");
        const before = listing(first, fixed.put("t-1", first.text));
        fixed.queued("t-1").splice(0, 2, ...before);
        yield* TestClock.adjust("5 minutes");
        yield* sweep;
        expect(pendingDesktop()).toHaveLength(count);
        expect(holder.listings).toHaveLength(2);
        expect(holder.checks).toEqual(["t-1"]);
        expect(fixed.queued("t-1")).toEqual(before);
      })
    )
  );

  test.each(["withdrawn", "provider", "replay", "restart", "unanswered"] as const)(
    "fixed Desktop requires its own acceptance under current authority (%s)",
    (change) =>
      run(
        Effect.gen(function* () {
          const { bus, fixed, sweep, holder, withdraw, grant, destinations, holds } =
            yield* desktopFixture;
          fixed.queueState.clientUserMessageId = Bun.randomUUIDv7();
          if (change === "unanswered") fixed.queueState.queue = "lands, then fails";
          yield* sweep;
          fixed.queueState.queue = "accept";
          let next = sweep;
          if (change === "withdrawn") withdraw();
          if (change === "restart") next = sweepHomes(bus, destinations, new Map());
          if (change === "replay") {
            yield* bus.join({
              address: "codex/a",
              runtime: "codex",
              session: "t-1",
              cwd: process.cwd(),
              codexThreadId: "t-1",
              replay: true,
            });
            yield* grant();
          }
          if (change === "provider") {
            const current = destinations.inventory()?.homes.get("t-1");
            if (!current || current === "held" || current.kind !== "desktop")
              throw new Error("missing Desktop");
            // Even a replacement sharing the admission and listing cannot claim the old add.
            const home = { ...current, native: { ...current.native } };
            const view = {
              homes: new Map([["t-1", home]]),
              assignments: [{ ...(yield* holding(bus)), home }],
            };
            next = sweepHomes(bus, { inventory: () => view }, holds);
          }
          yield* TestClock.adjust("5 minutes");
          yield* next;
          expect(holder.listings).toHaveLength(2);
          expect(holder.checks).toEqual(["t-1"]);
          expect(fixed.waiting("t-1")).toEqual([formatNudge("codex/a")]);
          expect(pendingDesktop()).toEqual([]);
        })
      )
  );

  test("fixed Desktop logs an input reference only for a fresh, distinct add", () =>
    run(
      Effect.gen(function* () {
        const { bus, fixed, ordinary, sweep } = yield* desktopFixture;
        const first = Bun.randomUUIDv7();
        const next = Bun.randomUUIDv7();
        const text = formatNudge("codex/a");
        const accepted = "Info: Desktop queue accepted a nudge for codex/a";
        const observations = () =>
          logs.filter((line) => line.startsWith(accepted) || line.includes("nudgeRef="));
        const reference = (client: string) =>
          createHash("sha256")
            .update(JSON.stringify(["agent-bus.codex.add.v1", "t-1", client, text]))
            .digest("hex");
        fixed.queueState.clientUserMessageId = first;
        yield* sweep;
        expect(fixed.waiting("t-1")).toEqual([text]);
        expect(observations()).toEqual([`${accepted} nudgeRef=${reference(first)}`]);
        yield* TestClock.adjust("5 minutes");
        yield* sweep;
        expect(fixed.queueState.opened).toBe(2);
        expect(fixed.waiting("t-1")).toEqual([text]);
        expect(observations()).toEqual([`${accepted} nudgeRef=${reference(first)}`]);

        expect(pendingDesktop()).toHaveLength(1);
        // The listing is empty. Only the cached receipt exposes the reused client ID.
        fixed.dropNext("t-1");
        yield* TestClock.adjust("15 minutes");
        yield* sweep;
        yield* TestClock.adjust("1 hour");
        yield* sweep;
        expect(pendingDesktop()).toHaveLength(1);
        fixed.dropNext("t-1");
        fixed.queueState.clientUserMessageId = next;
        yield* TestClock.adjust("1 hour");
        yield* sweep;
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["hi"]);
        yield* sweep;
        expect(fixed.queueState.removed).toEqual(["q3"]);
        expect(pendingDesktop()).toHaveLength(1);
        expect(ordinary.daemonState.borrows).toEqual([]);
        expect(observations()).toEqual([
          `${accepted} nudgeRef=${reference(first)}`,
          accepted,
          `${accepted} nudgeRef=${reference(next)}`,
        ]);
        for (const raw of ["t-1", first, next, "q1", "q2", "q3", text])
          expect(logs.join(" ")).not.toContain(raw);
      })
    ));

  test("fixed Desktop rechecks authority after listing before posting", () =>
    run(
      Effect.gen(function* () {
        const { fixed, ordinary, withdraw, sweep } = yield* desktopFixture;
        withdraw();
        yield* sweep;
        expect(fixed.waiting("t-1")).toEqual([]);
        expect(fixed.queueState.opened).toBe(1);
        expect(ordinary.queueState.opened).toBe(0);
      })
    ));

  test("fixed Desktop preserves a pending item when its route is revoked during cleanup", () =>
    run(
      Effect.gen(function* () {
        const { bus, fixed, ordinary, withdraw, sweep } = yield* desktopFixture;
        yield* sweep;
        yield* takeMail(bus, "codex/a", "t-1");
        withdraw();
        yield* sweep;
        expect(fixed.queueState.opened).toBe(2);
        expect(fixed.waiting("t-1")).toEqual([formatNudge("codex/a")]);
        expect(fixed.queueState.removed).toEqual([]);
        expect(ordinary.queueState.opened).toBe(0);
      })
    ));

  test("fixed Desktop cleanup leaves an edited nudge and an identical owner copy alone", () =>
    run(
      Effect.gen(function* () {
        const { bus, fixed, sweep } = yield* desktopFixture;
        yield* sweep;
        const ours = formatNudge("codex/a");
        fixed.edit("t-1", "q1", "owner edit");
        fixed.put("t-1", ours);
        yield* takeMail(bus, "codex/a", "t-1");
        yield* sweep;
        expect(fixed.queueState.opened).toBe(2);
        expect(fixed.queueState.removed).toEqual([]);
        expect(fixed.waiting("t-1")).toEqual(["owner edit", ours]);
      })
    ));

  test("one assigned sweep excludes absent, conflicting and stale homes while a default sibling runs", () =>
    run(
      Effect.gen(function* () {
        const { bus, join, holds } = yield* setup;
        const native = { ...fakeQueue(), ...fakeDaemon() };
        const calls: string[] = [];
        const first = yield* holding(bus);
        const managedHome: CodexHome = {
          kind: "managed",
          owner: {
            installation: first.binding.installation,
            instanceId: "desk",
            oldGenerationId: "g",
            ownerId: "a".repeat(64),
          },
          sender: {
            wake: (owner, binding, pending, current) =>
              Effect.sync(() => {
                expect(current()).toBe(true);
                expect(pending.messages).toHaveLength(1);
                calls.push(owner.instanceId + "/" + binding.address);
              }),
          },
        };
        const managed: CodexAssignment = { ...first, home: managedHome };
        const sibling = {
          address: "codex/b",
          session: "t-2",
          runtime: "codex" as const,
          cwd: process.cwd(),
        };
        yield* bus.join({ ...sibling, codexThreadId: sibling.session });
        yield* bus.publish({
          from: "claude/b",
          session: sid("claude/b"),
          to: [sibling.address],
          body: "sibling",
        });
        const ordinary: CodexAssignment = {
          ...(yield* holding(bus, sibling.address, sibling.session)),
          home: { kind: "default", native },
        };
        const alias = "codex/alias";
        yield* bus.join({ ...sibling, address: alias, session: "t-1", codexThreadId: "t-1" });
        yield* bus.publish({
          from: "claude/b",
          session: sid("claude/b"),
          to: [alias],
          body: "same thread",
        });
        const defaultHome: CodexHome = { kind: "default", native };
        const shared: CodexAssignment = { ...(yield* holding(bus, alias)), home: defaultHome };
        const homes = new Map<string, CodexHome | "held">([
          ["t-1", defaultHome],
          ["t-2", ordinary.home],
        ]);
        let routes = [ordinary, shared];
        let known = false;
        const inventory = (): CodexInventory | undefined =>
          known ? { homes, assignments: routes } : undefined;
        const sweep = sweepHomes(bus, { inventory }, holds);
        yield* sweep;
        expect(native.queueState.opened).toBe(0);
        known = true;
        routes = [managed, { ...first, home: defaultHome }, shared];
        yield* sweep;
        expect(native.queueState.opened).toBe(0);
        // Withdrawal must not silently route this session's other address to the default home.
        routes = [shared, ordinary];
        homes.set("t-1", "held");
        yield* expectScans(sweep, "codex/b");
        expect(native.waiting("t-2")).toEqual([formatNudge("codex/b")]);
        routes = [shared];
        yield* sweepHomes(bus, { inventory }, new Map());
        homes.delete("t-1");
        yield* sweep;
        expect(native.waiting("t-1")).toEqual([]);
        expect(native.daemonState.borrows).toEqual(["t-2"]);
        // Make idle cleanup possible, then remove that assignment. Even our own
        // still-pending entry is outside the next sweep's authority.
        expect(bodies(yield* takeMail(bus, sibling.address, sibling.session))).toEqual(["sibling"]);
        const replacement = { ...fakeQueue(), ...fakeDaemon() };
        const replaced: CodexHome = { kind: "default", native: replacement };
        homes.set("t-2", replaced);
        routes = [{ ...ordinary, home: replaced }];
        yield* sweep;
        expect(replacement.queueState.opened).toBe(0);
        homes.set("t-1", managedHome);
        routes = [{ ...managed, binding: { ...first.binding, incarnation: "different" } }];
        yield* expectScans(sweep);
        routes = [managed];
        const discovered = yield* bus.localPeers;
        yield* join;
        // Discovery predates the renewal. Both refusal and retry must use the
        // holder under the permit, even when the binding itself hasn't changed.
        const delayed = sweepHomes(
          { localPeers: Effect.succeed(discovered), deliverWake: bus.deliverWake },
          { inventory },
          holds
        );
        yield* expectScans(delayed);
        expect(calls).toEqual([]);
        const renewed = yield* holding(bus);
        expect(renewed.binding).toEqual(first.binding);
        expect(renewed.joinId).not.toBe(first.joinId);
        routes = [{ ...managed, ...renewed }];
        yield* expectScans(delayed, "codex/a");
        expect(calls).toEqual(["desk/codex/a"]);
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["hi"]);
        yield* sweep;
        expect(native.queueState.opened).toBe(1);
        expect(native.queueState.removed).toEqual([]);
        expect(native.waiting("t-2")).toEqual([formatNudge("codex/b")]);
        expect(calls).toHaveLength(1);
        // Explicitly release to this provider again. Only a new grant can use it.
        const released = { ...defaultHome };
        homes.set("t-1", released);
        routes = [shared];
        yield* sweep;
        expect(native.queueState.opened).toBe(1);
        routes = [{ ...shared, home: released }];
        yield* sweep;
        expect(native.waiting("t-1")).toEqual([formatNudge(alias)]);
        expect(native.daemonState.borrows).toEqual(["t-2", "t-1"]);
        expect(bodies(yield* takeMail(bus, alias, "t-1"))).toEqual(["same thread"]);
      })
    ));

  test.each(["assignment", "session hold", "session release", "takeover", "ordinary takeover"])(
    "revocation by %s during rollout inspection leaves mail readable and stops the borrow",
    (change) =>
      run(
        Effect.gen(function* () {
          const { bus, holds, openQueue, waiting, queueState } = yield* setup;
          const inspecting = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const { daemon, daemonState } = fakeDaemon();
          const inspect = Effect.gen(function* () {
            yield* Deferred.succeed(inspecting, undefined);
            yield* Deferred.await(release);
            return { compatible: true as const };
          });
          const native = {
            daemon,
            openQueue: Effect.map(openQueue, (queue) => ({
              ...queue,
              rollout: () => Effect.succeed({ inspect }),
            })),
          };
          const home: CodexHome = { kind: "default", native };
          const first: CodexAssignment = { ...(yield* holding(bus)), home };
          const homes = new Map<string, CodexHome | "held">([["t-1", home]]);
          let routes: CodexAssignment[] = [first];
          const sweep = sweepHomes(
            bus,
            change === "ordinary takeover"
              ? () => native
              : { inventory: () => ({ homes, assignments: routes }) },
            holds
          );
          const fiber = yield* Effect.forkChild(sweep);
          yield* Deferred.await(inspecting);
          expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["hi"]);
          if (change === "assignment") routes = [{ ...first }];
          else if (change === "session hold" || change === "session release") {
            homes.set("t-1", "held");
            if (change === "session release") homes.set("t-1", { ...home });
          } else
            yield* bus.join({
              address: "codex/a",
              runtime: "codex",
              session: "other",
              codexThreadId: "other",
              cwd: process.cwd(),
              takeover: first.joinId,
            });
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(fiber);
          routes = [];
          yield* sweep;
          expect(daemonState.borrows).toEqual([]);
          expect(queueState.opened).toBe(1);
          expect(waiting("t-1")).toEqual([formatNudge("codex/a")]);
        }).pipe(Effect.timeout("2 seconds"), TestClock.withLive)
      )
  );

  test("closing one home leaves its mailbox readable and its sibling runnable during drain", () =>
    run(
      Effect.gen(function* () {
        const { bus, holds } = yield* setup;
        yield* bus.join({
          address: "codex/b",
          session: "t-2",
          codexThreadId: "t-2",
          runtime: "codex",
          cwd: process.cwd(),
        });
        yield* bus.publish({
          from: "claude/b",
          session: sid("claude/b"),
          to: ["codex/b"],
          body: "sibling",
        });
        const gate = makeAdmission();
        const first = { ...fakeQueue(), ...fakeDaemon(), admission: gate.admission };
        const second = { ...fakeQueue(), ...fakeDaemon(), admission: makeAdmission().admission };
        const sweep = sweepHomes(
          bus,
          (peer) => (peer.address === "codex/a" ? first : second),
          holds
        );
        first.daemonState.answer = "times out";
        yield* sweep;
        expect(first.daemonState.borrows).toEqual(["t-1"]);
        expect(second.daemonState.borrows).toEqual(["t-2"]);
        second.runNext("t-2");
        yield* bus.publish({
          from: "claude/b",
          session: sid("claude/b"),
          to: ["codex/b"],
          body: "second",
        });
        yield* TestClock.adjust("30 seconds");
        const drain = yield* Effect.forkChild(first.admission.drained, { startImmediately: true });
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* gate.acquire;
            yield* first.admission.close;
            yield* sweep;
            expect(first.queueState.opened).toBe(1);
            expect(first.daemonState.borrows).toEqual(["t-1"]);
            expect(second.waiting("t-2")).toHaveLength(1);
            expect(second.daemonState.borrows).toEqual(["t-2", "t-2"]);
            expect(bodies(yield* takeMail(bus, "codex/b", "t-2"))).toEqual(["sibling", "second"]);
            expect(drain.pollUnsafe()).toBeUndefined();
          })
        );
        yield* Fiber.join(drain);
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["hi"]);
      })
    ));

  test("an archived thread keeps its mail and can wake after unarchiving without a rejoin", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, queueState, daemonState, deliver } = yield* setup;
        queueState.queue = "archived";
        yield* deliver;
        expect(queueState.opened).toBe(1);
        expect(waiting("t-1")).toEqual([]);
        expect(daemonState.borrows).toEqual([]);

        queueState.queue = "accept";
        yield* TestClock.adjust("29 seconds");
        yield* deliver;
        expect(queueState.opened).toBe(1);
        yield* TestClock.adjust("1 second");
        yield* deliver;
        expect(waiting("t-1")).toEqual([formatNudge("codex/a")]);
        expect(daemonState.borrows).toEqual(["t-1"]);
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["hi"]);
      })
    ));

  test("a failing queue leaves the mail unread and is retried after a delay doubling to five minutes", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, queueState, holds, deliver } = yield* setup;
        queueState.queue = "fail";
        const delays: Array<number> = [];
        for (const _ of [1, 2, 3, 4, 5, 6]) {
          yield* deliver;
          const now = yield* Clock.currentTimeMillis;
          const delay = (holds.get("codex/a")?.until ?? 0) - now;
          delays.push(delay / 1000);
          // Nothing is tried again before the delay is up.
          yield* TestClock.adjust(delay - 1);
          yield* deliver;
          yield* TestClock.adjust(1);
        }
        expect(delays).toEqual([30, 60, 120, 240, 300, 300]);
        expect(queueState.opened).toBe(6);

        queueState.queue = "accept";
        yield* deliver;
        expect(waiting("t-1").length).toBe(1);
        expect(holds.get("codex/a")?.failures).toBe(0);
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["hi"]);
      })
    ));

  test("a queue that never answers is cut off at the nudge's deadline, holding the owner's read until then", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, queueState, holds, deliver } = yield* setup;
        queueState.queue = "hangs";
        const nudging = yield* Effect.forkChild(deliver);
        while (!queueState.listing) yield* Effect.promise(() => Bun.sleep(5));
        const read = yield* Effect.forkChild(takeMail(bus, "codex/a", "t-1"));
        yield* Effect.promise(() => Bun.sleep(20));
        expect(read.pollUnsafe()).toBeUndefined();

        yield* TestClock.adjust("6 seconds");
        yield* Fiber.join(nudging);
        expect(holds.get("codex/a")?.failures).toBe(1);
        expect(waiting("t-1")).toEqual([]);
        expect(bodies(yield* Fiber.join(read))).toEqual(["hi"]);
      })
    ));

  test("rollout inspection starts after queue close and lets the owner read while it waits", () =>
    run(
      Effect.gen(function* () {
        const { bus, openQueue, holds } = yield* setup;
        const { daemon, daemonState } = fakeDaemon();
        const inspecting = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const order: string[] = [];
        const inspect = Effect.gen(function* () {
          order.push("inspect");
          yield* Deferred.succeed(inspecting, undefined);
          yield* Deferred.await(release);
          return { compatible: false as const, reason: "no rollout" };
        });
        const tracked = Effect.acquireRelease(openQueue, () =>
          Effect.sync(() => order.push("close"))
        ).pipe(
          Effect.map(
            (queue): Queue => ({
              ...queue,
              rollout: (thread) =>
                Effect.sync(() => {
                  order.push(`lookup ${thread}`);
                  return { inspect };
                }),
            })
          )
        );
        const sweep = yield* Effect.forkChild(deliverOnce(tracked, daemon, holds));
        yield* Deferred.await(inspecting);
        expect(order).toEqual(["lookup t-1", "close", "inspect"]);
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["hi"]);
        expect(sweep.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(sweep);
        expect(daemonState.borrows).toEqual([]);
      }).pipe(Effect.timeout("2 seconds"), TestClock.withLive)
    ));

  test("a rejoin by the same owner while its nudge waits adds nothing", () =>
    run(
      Effect.gen(function* () {
        const { waiting, deliver, join } = yield* setup;
        yield* deliver;
        yield* join;
        yield* deliver;
        expect(waiting("t-1").length).toBe(1);
      })
    ));

  test("a restart with a nudge waiting adds nothing", () =>
    run(
      Effect.gen(function* () {
        const { waiting, deliver, restarted } = yield* setup;
        yield* deliver;
        yield* restarted;
        expect(waiting("t-1").length).toBe(1);
      })
    ));

  // Freeze actual deployed text, not formatNudge(): old queued items survive a deploy.
  test.each([
    [
      "pre-scoping",
      `[agent-bus] New messages for "codex/a". You are already joined; don't call bus_join. Read them with the agent-bus bus_read tool, as that address with your $CODEX_THREAD_ID as session, and handle them. If bus_read returns no messages, or says the address isn't joined or belongs to another session, end this turn without replying and without rejoining. If it fails, try once more; if it fails again, say so and end the turn.`,
    ],
    [
      "prior release",
      `[agent-bus] New messages for "codex/a". Read with bus_read as this address, using session from $CODEX_THREAD_ID in your shell. Don't use bus_join to recover the read; deliberate updates to an address you hold may use it. No mail, not joined, or another owner: end this turn quietly. If the read was definitely not sent, retry once. Pass your last result's nextReadId as readId when you have it: after a lost or uncertain result, repeat the read with that same readId. Without one, a lost or uncertain result may have consumed mail: inspect bus_history before another read. Messages without a receipt, or a result without nextReadId, came from a bus that ignored readId and consumed the mail. If unresolved, report and end this turn.`,
    ],
    [
      "ordinary read with optional attention",
      `[agent-bus] New messages for "codex/a". Use bus_read. bus_attention (if listed) only to keep other mail unread. session=$CODEX_THREAD_ID (shell). Empty or not yours: end this turn quietly.`,
    ],
    [
      "quiet backlog",
      `[agent-bus] New messages for "codex/a". Use bus_read; quiet backlog: bus_attention if listed. Pass your shell's $CODEX_THREAD_ID as session. Empty or not yours: end this turn quietly.`,
    ],
  ])("a waiting %s nudge is skipped across a deploy and never removed", (_version, earlier) =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, put, queueState, restarted, send } = yield* setup;
        put("t-1", earlier);
        yield* send("two");
        yield* restarted;
        expect(waiting("t-1")).toEqual([earlier]);
        yield* takeMail(bus, "codex/a", "t-1");
        yield* restarted;
        expect(queueState.removed).toEqual([]);
        expect(waiting("t-1")).toEqual([earlier]);
      })
    )
  );

  test("a nudge belongs to its address's owner: leaving stops it, a takeover nudges the new one", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, runNext, deliver, join, send } = yield* setup;
        yield* deliver;
        runNext("t-1");
        yield* bus.leave("codex/a", "t-1");
        yield* send("while away");
        yield* deliver;
        expect(waiting("t-1")).toEqual([]);

        // The owner rejoining keeps its unread mail, and gets one nudge for it.
        yield* join;
        yield* deliver;
        yield* deliver;
        expect(waiting("t-1").length).toBe(1);

        const holder = (yield* bus.peers).find((peer) => peer.address === "codex/a");
        yield* bus.join({
          address: "codex/a",
          runtime: "codex",
          session: "t-2",
          cwd: process.cwd(),
          codexThreadId: "t-2",
          takeover: holder?.joinId,
        });
        yield* deliver;
        expect([waiting("t-1").length, waiting("t-2").length]).toEqual([1, 1]);
        expect(bodies(yield* takeMail(bus, "codex/a", "t-2"))).toEqual(["hi", "while away"]);
      })
    ));

  test("a subagent, whose queue refuses input, is not nudged again until it rejoins", () =>
    run(
      Effect.gen(function* () {
        const { bus, queueState, holds, deliver, join } = yield* setup;
        queueState.queue = "subagent";
        yield* deliver;
        yield* TestClock.adjust("1 hour");
        yield* deliver;
        expect(queueState.opened).toBe(1);
        expect(holds.get("codex/a")?.refused).toBe(true);

        yield* join;
        yield* deliver;
        expect(queueState.opened).toBe(2);
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["hi"]);
      })
    ));

  test("an eligible thread's nudge is followed by one borrow, and covered mail isn't borrowed again", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, daemonState, queueState, holds, deliver } = yield* setup;
        yield* deliver;
        expect(waiting("t-1")).toEqual([formatNudge("codex/a")]);
        expect(daemonState.borrows).toEqual(["t-1"]);
        expect(holds.get("codex/a")?.covered?.reconciles).toBe(0);
        yield* deliver;
        expect(daemonState.borrows).toEqual(["t-1"]);
        expect(queueState.opened).toBe(1);
        // A borrow moves no cursor: only the owner's read does.
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["hi"]);
      })
    ));

  test("a thread that can't be borrowed still gets its nudge, and says why once per reason", () =>
    run(
      Effect.gen(function* () {
        const {
          bus,
          waiting,
          daemonState,
          queueState,
          holds,
          deliver,
          send,
          join: rejoin,
        } = yield* setup;
        const warnings = () => logs.filter((line) => line.startsWith("Warn: Not borrowing"));
        queueState.rollout = (threadId) => ({
          path: rolloutOf([
            { type: "session_meta", payload: { id: threadId } },
            snapshot(threadId, "on-request"),
          ]),
          historyMode: "legacy",
        });
        yield* deliver;
        yield* send("two");
        yield* deliver;
        expect(waiting("t-1").length).toBe(1);
        expect(daemonState.borrows).toEqual([]);
        expect(holds.get("codex/a")?.warned).toContain("on-request");
        expect(warnings()).toEqual([expect.stringContaining('approval policy is "on-request"')]);
        expect(warnings()[0]).not.toContain("stays queued");
        expect(logs).toContain(
          "Info: Codex wake attempt for codex/a: queue add returned; not borrowing"
        );
        yield* TestClock.adjust("80 minutes");
        yield* deliver;
        expect(backlogWarnings()).toHaveLength(1);
        expect(warnings()).toHaveLength(1);
        expect(daemonState.borrows).toEqual([]);

        // Nor is one whose rollout can't be found, a new reason, which is said.
        queueState.rollout = () => ({
          path: join(tempDir(), "missing.jsonl"),
          historyMode: "legacy",
        });
        yield* send("three");
        yield* deliver;
        expect(daemonState.borrows).toEqual([]);
        expect(warnings().length).toBe(2);
        expect(warnings()[1]).toContain("can't be read (it doesn't exist)");

        // The thread rejoining as it runs isn't told again; a join after a leave is.
        yield* rejoin;
        yield* send("four");
        yield* deliver;
        expect(warnings().length).toBe(2);
        yield* bus.leave("codex/a", "t-1");
        yield* rejoin;
        yield* send("five");
        yield* deliver;
        expect(warnings().length).toBe(3);
      })
    ));

  test("a reason that would name the thread is logged without it", () =>
    run(
      Effect.gen(function* () {
        const { bus, queueState, deliver, send, join: rejoin } = yield* setup;
        // Codex's own words are quoted in some reasons.
        queueState.rollout = (threadId) => ({ path: undefined, historyMode: threadId });
        yield* deliver;
        // A file system error's message names the rollout's path, which names the thread.
        const unreadable = join(tempDir(), "rollout-t-1.jsonl");
        writeFileSync(unreadable, `${JSON.stringify(snapshot("t-1", "never"))}\n`);
        chmodSync(unreadable, 0o000);
        queueState.rollout = () => ({ path: unreadable, historyMode: "legacy" });
        yield* bus.leave("codex/a", "t-1");
        yield* rejoin;
        yield* send("two");
        yield* deliver;
        expect(logs.filter((line) => line.startsWith("Warn: Not borrowing"))).toEqual([
          expect.stringContaining('kept as "<thread>"'),
          expect.stringContaining("can't be read (error EACCES)"),
        ]);
        expect(logs.join("\n")).not.toContain("t-1");
      })
    ));

  test("a timed-out borrow defers later peers for one pass without charging them a failure", () =>
    run(
      Effect.gen(function* () {
        const { bus, daemon, daemonState, openQueue, holds, deliver } = yield* setup;
        yield* bus.join({
          address: "codex/c",
          runtime: "codex",
          session: "t-2",
          cwd: process.cwd(),
          codexThreadId: "t-2",
        });
        yield* bus.publish({
          from: "claude/b",
          session: sid("claude/b"),
          to: ["codex/c"],
          body: "hi",
        });
        daemonState.answer = "times out";
        yield* deliver;
        expect(daemonState.borrows.length).toBe(1);
        expect(holds.get("codex/a")?.failures).toBe(1);
        expect(holds.get("codex/c")?.failures).toBe(0);
        expect(logs.filter((line) => line.includes("not tried")).length).toBe(1);

        // Even with a direct hint for the first peer, the deferred peer goes first.
        daemonState.answer = "loaded";
        yield* TestClock.adjust("30 seconds");
        const direct = ["codex/a"];
        yield* sweepHomes(bus, () => ({ openQueue, daemon }), holds, undefined, {
          takeDirect: () => direct.splice(0),
          unserved: new Set(["codex/a"]),
          repeats: new Set(),
        });
        expect(daemonState.borrows).toEqual(["t-1", "t-2", "t-1"]);
      })
    ));

  test("a resident recheck skipped by a timeout keeps priority without a queue helper", () =>
    run(
      Effect.gen(function* () {
        const { bus, daemonState, queueState, deliver, send } = yield* setup;
        yield* bus.join({
          address: "codex/c",
          runtime: "codex",
          session: "t-2",
          cwd: process.cwd(),
          codexThreadId: "t-2",
        });
        yield* bus.publish({
          from: "claude/b",
          session: sid("claude/b"),
          to: ["codex/c"],
          body: "hi",
        });
        daemonState.answer = "resident";
        yield* deliver;
        yield* TestClock.adjust("6 seconds");
        yield* send("fresh");
        daemonState.answer = "times out";
        yield* deliver;
        expect(queueState.opened).toBe(3);
        daemonState.answer = "loaded";
        yield* TestClock.adjust("30 seconds");
        yield* deliver;
        expect(daemonState.borrows).toEqual(["t-1", "t-2", "t-1", "t-2", "t-1"]);
      })
    ));

  test.each(["times out", "resident"] as const)(
    "a taken hint is not reposted early after a borrow that returns %s",
    (answer) =>
      run(
        Effect.gen(function* () {
          const { daemonState, deliver, runNext, waiting, bus, send } = yield* setup;
          daemonState.answer = answer;
          yield* deliver;
          runNext("t-1");
          yield* TestClock.adjust("30 seconds");
          yield* deliver;
          expect(waiting("t-1")).toEqual([]);
          expect(daemonState.borrows).toEqual(["t-1"]);
          expect(
            (yield* makeMailboxReader(bus.mailbox).read({
              address: "codex/a",
              session: "t-1",
              peek: true,
            })).messages
          ).toHaveLength(1);
          yield* send("new");
          daemonState.answer = "loaded";
          yield* deliver;
          expect(waiting("t-1")).toHaveLength(1);
        })
      )
  );

  test.each(["full", "partial", "peek", "dropped"] as const)(
    "a resident burst gives a waiting owner one chance to read before another add (%s)",
    (mode) =>
      run(
        Effect.gen(function* () {
          const {
            bus,
            deliver,
            send,
            runNext,
            dropNext,
            openQueue,
            waiting,
            daemon,
            daemonState,
            holds,
          } = yield* setup;
          daemonState.answer = "resident";
          yield* deliver;
          yield* send("tail");
          if (mode === "dropped") dropNext("t-1");
          else runNext("t-1");

          // Start the owner read while the next list holds the address permit.
          const listing = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const deadlines: Array<bigint | undefined> = [];
          let lists = 0;
          const observe = openQueue.pipe(
            Effect.map(
              (queue): Queue => ({
                ...queue,
                list: (thread) =>
                  queue.list(thread).pipe(
                    Effect.tap(() => {
                      if (++lists > 1) return Effect.void;
                      return Deferred.succeed(listing, undefined).pipe(
                        Effect.andThen(Deferred.await(release))
                      );
                    })
                  ),
                add: (...args) => {
                  deadlines.push(args[3]);
                  return queue.add(...args);
                },
              })
            )
          );
          const start = yield* Clock.monotonicTimeNanos;
          const sweep = yield* Effect.forkChild(deliverOnce(observe, daemon, holds));
          yield* Deferred.await(listing);
          const reader =
            mode === "dropped"
              ? undefined
              : yield* Effect.forkChild(
                  makeMailboxReader(bus.mailbox).read({
                    address: "codex/a",
                    session: "t-1",
                    peek: mode === "peek",
                    ...(mode === "partial" ? { limit: 1 } : {}),
                  }),
                  { startImmediately: true }
                );
          yield* TestClock.adjust("1 second");
          if (reader) expect(reader.pollUnsafe()).toBeUndefined();
          yield* Deferred.succeed(release, undefined);
          if (reader) {
            const result = yield* Fiber.join(reader);
            expect(bodies(result.messages)).toEqual(mode === "partial" ? ["hi"] : ["hi", "tail"]);
          }
          yield* Fiber.join(sweep);
          expect(deadlines).toEqual(mode === "full" ? [] : [start + 6_000_000_000n]);
          expect(waiting("t-1")).toEqual(mode === "full" ? [] : [formatNudge("codex/a")]);
          if (mode !== "full") expect(lists).toBe(2);
          expect(daemonState.borrows).toHaveLength(mode === "full" ? 1 : 2);
        })
      )
  );

  test.each(["same", "replacement"] as const)(
    "an expired resident burst deadline belongs only to the original holder (%s)",
    (owner) =>
      run(
        Effect.gen(function* () {
          const { bus, deliver, runNext, send, openQueue, daemon, holds, daemonState, waiting } =
            yield* setup;
          daemonState.answer = "resident";
          yield* deliver;
          runNext("t-1");
          yield* send("tail");
          const holder = (yield* bus.peers).find((peer) => peer.address === "codex/a");
          let visits = 0;
          const observed: typeof bus = {
            ...bus,
            deliverWake: (address, post, options) =>
              Effect.gen(function* () {
                // A prior permit waiter finishes after the check outside the lock.
                if (++visits === 2) {
                  yield* TestClock.adjust("7 seconds");
                  if (owner === "replacement")
                    yield* bus
                      .join({
                        address,
                        runtime: "codex",
                        session: "t-2",
                        codexThreadId: "t-2",
                        cwd: process.cwd(),
                        takeover: holder?.joinId,
                      })
                      .pipe(Effect.orDie);
                }
                return yield* bus.deliverWake(address, post, options);
              }),
          };
          yield* deliverOnce(openQueue, daemon, holds).pipe(
            Effect.provideService(BusFixture, observed)
          );
          expect(visits).toBe(2);
          expect(waiting("t-1")).toEqual([]);
          expect(waiting("t-2")).toEqual([]);
          if (owner === "same") {
            expect(holds.get("codex/a")?.failures).toBe(1);
          } else {
            yield* deliver;
            expect(waiting("t-2")).toEqual([formatNudge("codex/a")]);
          }
        })
      )
  );

  test("a taken hint during backoff keeps the original reconcile clock", () =>
    run(
      Effect.gen(function* () {
        const { daemonState, deliver, runNext, waiting } = yield* setup;
        daemonState.answer = "times out";
        yield* deliver;
        runNext("t-1");
        daemonState.answer = "loaded";
        yield* TestClock.adjust("30 seconds");
        yield* deliver;
        yield* TestClock.adjust("269 seconds");
        yield* deliver;
        expect(waiting("t-1")).toEqual([]);
        yield* TestClock.adjust("1 second");
        yield* deliver;
        expect(waiting("t-1")).toHaveLength(1);
        runNext("t-1");
        yield* TestClock.adjust("899 seconds");
        yield* deliver;
        expect(waiting("t-1")).toEqual([]);
        yield* TestClock.adjust("1 second");
        yield* deliver;
        expect(waiting("t-1")).toHaveLength(1);
      })
    ));

  test("a resident thread that unloads before dispatch is borrowed next pass without a new hint", () =>
    run(
      Effect.gen(function* () {
        const { daemonState, deliver, waiting, put } = yield* setup;
        put("t-1", formatNudge("codex/a"));
        daemonState.answer = "resident";
        yield* deliver;
        yield* TestClock.adjust("5 seconds");
        yield* deliver;
        expect(daemonState.borrows).toEqual(["t-1"]);
        yield* TestClock.adjust("1 second");
        daemonState.answer = "loaded";
        yield* deliver;
        expect(daemonState.borrows).toEqual(["t-1", "t-1"]);
        expect(waiting("t-1")).toHaveLength(1);
      })
    ));

  test.each(["pending", "full"] as const)(
    "a %s deferral does not charge a peer a failed borrow",
    (answer) =>
      run(
        Effect.gen(function* () {
          const { daemonState, holds, deliver, waiting } = yield* setup;
          daemonState.answer = answer;
          yield* deliver;
          expect(holds.get("codex/a")?.failures).toBe(0);
          expect(holds.get("codex/a")?.covered).toBeUndefined();
          daemonState.answer = "loaded";
          yield* deliver;
          expect(daemonState.borrows).toEqual(["t-1", "t-1"]);
          expect(waiting("t-1")).toHaveLength(1);
        })
      )
  );

  test.each(["pending", "full"] as const)(
    "unchanged mail opens no early helper while %s and is rechecked when capacity returns",
    (reason) =>
      run(
        Effect.gen(function* () {
          const { daemonState, queueState, deliver, waiting, runNext, send, bus } = yield* setup;
          daemonState.answer = reason;
          daemonState.blocked = reason;
          yield* deliver;
          expect(waiting("t-1")).toHaveLength(1);
          expect(queueState.opened).toBe(1);
          for (let i = 0; i < 5; i++) {
            yield* TestClock.adjust("15 seconds");
            yield* deliver;
          }
          expect(queueState.opened).toBe(1);
          expect(daemonState.borrows).toEqual(["t-1"]);
          runNext("t-1");
          yield* send("new");
          yield* deliver;
          expect(queueState.opened).toBe(2);
          expect(waiting("t-1")).toHaveLength(1);
          yield* TestClock.adjust("5 minutes");
          yield* deliver;
          expect(queueState.opened).toBe(3);
          expect(waiting("t-1")).toHaveLength(1);
          daemonState.blocked = undefined;
          daemonState.answer = "loaded";
          yield* deliver;
          expect(queueState.opened).toBe(4);
          expect(daemonState.borrows).toHaveLength(4);
          expect(waiting("t-1")).toHaveLength(1);
          daemonState.blocked = reason;
          yield* makeMailboxReader(bus.mailbox).read({ address: "codex/a", session: "t-1" });
          yield* deliver;
          expect(waiting("t-1")).toEqual([]);
        })
      )
  );

  test("a deferred hint taken by another client is not reposted on early recovery", () =>
    run(
      Effect.gen(function* () {
        const { daemonState, queueState, deliver, runNext, waiting } = yield* setup;
        daemonState.answer = "pending";
        yield* deliver;
        daemonState.blocked = "pending";
        runNext("t-1");
        yield* deliver;
        expect(queueState.opened).toBe(1);
        daemonState.blocked = undefined;
        daemonState.answer = "loaded";
        yield* deliver;
        expect(queueState.opened).toBe(2);
        expect(waiting("t-1")).toEqual([]);
        expect(daemonState.borrows).toEqual(["t-1"]);
      })
    ));

  test.each([true, false])(
    "an absent enrolled listener delays borrows alone after a confirmed post (cleanup %s)",
    (cleanup) =>
      run(
        Effect.gen(function* () {
          const { bus, openQueue, queueState, holds, waiting, runNext, send } = yield* setup;
          let probes = 0;
          const daemon: Daemon = {
            borrow: () => {
              probes++;
              return Effect.fail(
                new CodexError({
                  method: "connect",
                  message: "no Codex daemon is listening on its control socket",
                })
              );
            },
          };
          const sweep = sweepHomes(bus, () => ({ openQueue, daemon, enrolled: true }), holds);
          yield* sweep;
          expect(waiting("t-1")).toHaveLength(1);
          yield* TestClock.adjust("29 seconds");
          yield* sweep;
          expect(queueState.opened).toBe(1);
          expect(probes).toBe(1);
          runNext("t-1");
          yield* takeMail(bus, "codex/a", "t-1");
          if (cleanup) yield* sweep;
          yield* send("hi");
          yield* sweep;
          expect(waiting("t-1")).toHaveLength(1);
          expect(probes).toBe(1);
          yield* TestClock.adjust("1 second");
          yield* sweep;
          expect(probes).toBe(2);
          yield* TestClock.adjust("59 seconds");
          yield* sweep;
          expect(probes).toBe(2);
          yield* TestClock.adjust("1 second");
          yield* sweep;
          expect(probes).toBe(3);
          expect(waiting("t-1")).toHaveLength(1);
        })
      )
  );

  test("a failed borrow leaves the mail uncovered, and the retry borrows without a second nudge", () =>
    run(
      Effect.gen(function* () {
        const { waiting, daemonState, holds, deliver } = yield* setup;
        daemonState.answer = "fails";
        yield* deliver;
        expect(waiting("t-1").length).toBe(1);
        expect(holds.get("codex/a")?.failures).toBe(1);
        expect(holds.get("codex/a")?.covered).toBeUndefined();
        expect(logs).toContain(
          "Warn: Codex wake step failed for codex/a: queue add returned; thread/resume: no rollout found for thread id <thread>. Next attempt in 30s."
        );

        daemonState.answer = "loaded";
        yield* TestClock.adjust("29 seconds");
        yield* deliver;
        expect(daemonState.borrows.length).toBe(1);
        yield* TestClock.adjust("1 second");
        yield* deliver;
        expect(daemonState.borrows.length).toBe(2);
        expect(waiting("t-1").length).toBe(1);
        expect(holds.get("codex/a")?.failures).toBe(0);
      })
    ));

  test("unread mail is reconciled after 5, 15 and 60 minutes, then hourly, until the owner reads it", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, runNext, daemonState, holds, deliver } = yield* setup;
        const peek = makeMailboxReader(bus.mailbox).read({
          address: "codex/a",
          session: "t-1",
          peek: true,
        });
        const unread = (yield* peek).messages;
        // Another process holds the thread, as a running codex exec might, and never runs the nudge.
        daemonState.answer = "held";
        yield* deliver;
        expect(logs).toContain(
          "Info: Codex wake attempt for codex/a: queue add returned; daemon reported an active writer"
        );
        expect((yield* peek).messages).toEqual(unread);
        const borrowsAfter = (wait: Duration.Input) =>
          Effect.gen(function* () {
            yield* TestClock.adjust(wait);
            yield* deliver;
            return daemonState.borrows.length;
          });
        expect(yield* borrowsAfter("299 seconds")).toBe(1);
        // Our nudge still waits: the daemon is asked again, with no second nudge.
        daemonState.answer = "loaded";
        expect(yield* borrowsAfter("1 second")).toBe(2);
        expect(waiting("t-1").length).toBe(1);
        expect(logs).toContain(
          "Info: Codex wake reconcile for codex/a: matching nudge listed; daemon accepted thread/resume"
        );
        expect((yield* peek).messages).toEqual(unread);

        // The nudge ran but the turn didn't read: the next reconcile posts it again.
        runNext("t-1");
        expect(yield* borrowsAfter("14 minutes")).toBe(2);
        expect(yield* borrowsAfter("1 minute")).toBe(3);
        expect(waiting("t-1").length).toBe(1);
        expect(yield* borrowsAfter("59 minutes")).toBe(3);
        expect(yield* borrowsAfter("1 minute")).toBe(4);
        expect(yield* borrowsAfter("60 minutes")).toBe(5);
        expect(holds.get("codex/a")?.covered?.reconciles).toBe(4);
        expect(backlogWarnings()).toHaveLength(1);

        // Once read, nothing more.
        yield* takeMail(bus, "codex/a", "t-1");
        expect(yield* borrowsAfter("2 hours")).toBe(5);
      })
    ));

  test("new mail is attempted at once, not on the old mail's schedule", () =>
    run(
      Effect.gen(function* () {
        const { daemonState, holds, deliver, send } = yield* setup;
        yield* deliver;
        yield* send("two");
        yield* deliver;
        expect(daemonState.borrows.length).toBe(2);
        expect(holds.get("codex/a")?.covered?.reconciles).toBe(0);
      })
    ));

  test("fresh arrivals keep waking but cannot postpone or repeat an unread warning", () =>
    run(
      Effect.gen(function* () {
        const { bus, deliver, send, runNext, queueState, daemonState, join: renew } = yield* setup;
        const peek = makeMailboxReader(bus.mailbox).read({
          address: "codex/a",
          session: "t-1",
          peek: true,
        });
        const ids = (yield* peek).messages.map(({ id }) => id);
        yield* deliver;
        for (let i = 1; i <= 8; i++) {
          runNext("t-1");
          yield* TestClock.adjust("5 minutes");
          yield* deliver;
          runNext("t-1");
          yield* TestClock.adjust(i === 8 ? "299 seconds" : "5 minutes");
          ids.push((yield* send(`private tail ${i}`)).message.id);
          yield* deliver;
        }
        // At 79:59: a fresh nudge, but neither the owner's peek nor its ordinary renewal pays the debt.
        expect((yield* peek).messages.map(({ id }) => id)).toEqual(ids);
        yield* renew;
        yield* deliver;
        expect(logs.filter((line) => line.startsWith("Warn:"))).toEqual([]);
        expect([queueState.opened, daemonState.borrows.length]).toEqual([17, 17]);
        yield* TestClock.adjust("1 second");
        yield* deliver;
        expect(backlogWarnings()).toEqual([
          "Warn: codex/a still has unread mail observed at least 80 minutes ago at the same read position.",
        ]);
        // Warning without a post, a queue scan, a borrow, or an acknowledgement.
        expect([queueState.opened, daemonState.borrows.length]).toEqual([17, 17]);
        for (let i = 9; i <= 18; i++) {
          runNext("t-1");
          yield* TestClock.adjust("10 minutes");
          ids.push((yield* send(`private tail ${i}`)).message.id);
          yield* deliver;
        }
        expect(daemonState.borrows.length).toBe(27);
        expect(backlogWarnings()).toHaveLength(1);
        expect((yield* takeMail(bus, "codex/a", "t-1")).map(({ id }) => id)).toEqual(ids);
      })
    ));

  test("a partial read starts a full new warning interval for the remaining mail", () =>
    run(
      Effect.gen(function* () {
        const { bus, deliver, send } = yield* setup;
        yield* send("second");
        yield* send("third");
        yield* deliver;
        yield* TestClock.adjust("79 minutes");
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1", 1))).toEqual(["hi"]);
        yield* deliver;
        yield* TestClock.adjust("79 minutes");
        yield* deliver;
        expect(backlogWarnings()).toHaveLength(0);
        yield* TestClock.adjust("1 minute");
        yield* deliver;
        expect(backlogWarnings()).toHaveLength(1);
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1", 1))).toEqual(["second"]);
        yield* deliver;
        yield* TestClock.adjust("79 minutes");
        yield* deliver;
        expect(backlogWarnings()).toHaveLength(1);
        yield* TestClock.adjust("1 minute");
        yield* deliver;
        expect(backlogWarnings()).toHaveLength(2);
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["third"]);
      })
    ));

  test("held-back mail neither ages a fresh warning nor displaces a still-eligible witness", () =>
    run(
      Effect.gen(function* () {
        const { bus, deliver, send } = yield* setup;
        yield* takeMail(bus, "codex/a", "t-1");
        const mute = (on: boolean) =>
          bus.activity({
            address: "codex/a",
            session: "t-1",
            operation: Bun.randomUUIDv7(),
            mutes: on ? [{ scope: "programme" }] : [],
          });
        yield* bus.publish({
          from: "claude/b",
          session: sid("claude/b"),
          to: ["*"],
          body: "ambient",
        });
        yield* deliver;
        yield* mute(true);
        yield* TestClock.adjust("79 minutes");
        yield* send("direct");
        yield* deliver;
        yield* TestClock.adjust("79 minutes");
        // The older message becomes eligible again. The direct witness didn't disappear.
        yield* mute(false);
        yield* deliver;
        expect(backlogWarnings()).toHaveLength(0);
        yield* TestClock.adjust("1 minute");
        yield* deliver;
        expect(backlogWarnings()).toHaveLength(1);
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["ambient", "direct"]);
      })
    ));

  test("a new run never inherits warning age, even for the same unread message", () =>
    run(
      Effect.gen(function* () {
        const { bus, deliver, join: rejoin } = yield* setup;
        yield* deliver;
        yield* TestClock.adjust("79 minutes");
        yield* bus.leave("codex/a", "t-1");
        yield* rejoin;
        yield* deliver;
        yield* TestClock.adjust("79 minutes");
        yield* deliver;
        expect(backlogWarnings()).toHaveLength(0);
        yield* TestClock.adjust("1 minute");
        yield* deliver;
        expect(backlogWarnings()).toHaveLength(1);
        expect(bodies(yield* takeMail(bus, "codex/a", "t-1"))).toEqual(["hi"]);
      })
    ));

  test("a borrow's result belongs to the join it was for: a takeover during it is woken afresh", () =>
    run(
      Effect.gen(function* () {
        const { bus, waiting, daemonState, holds, deliver } = yield* setup;
        daemonState.gate = yield* Deferred.make<void>();
        const borrowing = yield* Effect.forkChild(deliver);
        while (daemonState.borrows.length === 0) yield* Effect.promise(() => Bun.sleep(5));
        const holder = (yield* bus.peers).find((peer) => peer.address === "codex/a");
        yield* bus.join({
          address: "codex/a",
          runtime: "codex",
          session: "t-2",
          cwd: process.cwd(),
          codexThreadId: "t-2",
          takeover: holder?.joinId,
        });
        yield* Deferred.succeed(daemonState.gate, undefined);
        yield* Fiber.join(borrowing);
        daemonState.gate = undefined;
        expect(holds.get("codex/a")?.joinId).toBe(holder?.joinId);

        yield* deliver;
        expect(daemonState.borrows).toEqual(["t-1", "t-2"]);
        expect(waiting("t-2").length).toBe(1);
      })
    ));

  test("a subagent, refused at the queue, is never borrowed", () =>
    run(
      Effect.gen(function* () {
        const { daemonState, queueState, deliver } = yield* setup;
        queueState.queue = "subagent";
        yield* deliver;
        expect(daemonState.borrows).toEqual([]);
      })
    ));
});

/**
 * A stand-in `codex` whose `app-server` speaks JSON-RPC on stdio. It records
 * each request it receives, and answers as `mode` says.
 */
const fakeCodex = (
  mode:
    | "answers"
    | "pages"
    | "loops"
    | "endless"
    | "asks"
    | "refuses"
    | "silent"
    | "stubborn"
    | "missing-home"
    | "desktop-history"
    | "receipt-ok"
    | "receipt-lost"
    | "receipt-conflict"
    | "receipt-foreign"
    | "receipt-changed"
    | "receipt-edited"
    | "receipt-metadata"
    | "receipt-incomplete"
    | "receipt-corrected",
  threadHistory?: unknown
) => {
  const dir = tempDir();
  const bin = join(dir, "codex");
  const log = join(dir, "requests");
  const pidFile = join(dir, "pid");
  const argvFile = join(dir, "argv");
  const rollout = join(dir, "rollout.jsonl");
  writeFileSync(
    bin,
    `#!${process.execPath}
import { appendFileSync } from "node:fs";
const mode = ${JSON.stringify(mode)};
await Bun.write(${JSON.stringify(pidFile)}, String(process.pid));
await Bun.write(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
// A stubborn server outlives the end of its input.
if (mode === "stubborn") setInterval(() => {}, 1000);
const reply = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\\n");
for await (const line of console) {
  if (line.trim() === "") continue;
  const message = JSON.parse(line);
  appendFileSync(${JSON.stringify(log)}, line + "\\n");
  if (message.id === undefined) continue;
  if (message.method === "initialize") reply(message.id, { result: mode === "missing-home" ? {} : { codexHome: process.env.CODEX_HOME } });
  else if (mode === "silent" || mode === "stubborn") continue;
  else if (mode === "refuses") reply(message.id, { error: { code: -32603, message: "no rollout found for thread id " + message.params.threadId } });
  else if (mode === "pages" && message.method === "thread/queue/list") reply(message.id, { result: message.params.cursor === "p2" ? { data: [{ id: "q2", input: [{ type: "text", text: "second page", text_elements: [] }] }], nextCursor: null } : { data: [{ id: "q1", input: [{ type: "text", text: "first page", text_elements: [] }] }], nextCursor: "p2" } });
  else if (mode === "loops" && message.method === "thread/queue/list") reply(message.id, { result: { data: [], nextCursor: "again" } });
  else if (mode === "endless" && message.method === "thread/queue/list") reply(message.id, { result: { data: [], nextCursor: "p" + message.id } });
  else if (mode === "asks" && message.method === "thread/queue/list") {
    // A request of the server's own that happens to reuse the pending id is not the reply.
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, method: "item/requestApproval", params: {} }) + "\\n");
    reply(message.id, { result: { data: [], nextCursor: null } });
  }
  else if (mode.startsWith("receipt-") && message.method === "thread/queue/add") {
    const item = { id: "q1", clientUserMessageId: message.params.clientUserMessageId, input: message.params.input };
    if (mode === "receipt-lost" || mode === "receipt-conflict") {
      await Bun.write(${JSON.stringify(join(dir, "posted"))}, JSON.stringify(item));
      if (mode === "receipt-conflict") {
        const input = [{ type: "text", text: "different input", text_elements: [] }];
        reply(message.id, { result: { queuedSubmission: { ...item, input } } });
      }
      continue;
    }
    if (mode === "receipt-foreign") item.clientUserMessageId = "owner-input";
    if (mode === "receipt-changed") item.input[0].text = "different input";
    if (mode === "receipt-corrected") reply(message.id, { result: {} });
    reply(message.id, { result: mode === "receipt-incomplete" ? {} : { queuedSubmission: item } });
    if (mode === "receipt-edited") item.input[0].text_elements = [{ byteRange: { start: 0, end: 1 } }];
    if (mode === "receipt-metadata") item.responsesapiClientMetadata = { attribution: "owner" };
    await Bun.write(${JSON.stringify(join(dir, "posted"))}, JSON.stringify(item));
  }
  else if ((mode === "desktop-history" || mode.startsWith("receipt-")) && message.method === "thread/queue/list") {
    const posted = Bun.file(${JSON.stringify(join(dir, "posted"))});
    reply(message.id, { result: { data: await posted.exists() ? [await posted.json()] : [] } });
  }
  else if (message.method === "thread/queue/list") reply(message.id, { result: { data: [{ id: "q1", clientUserMessageId: "c1", input: [{ type: "text", text: "waiting", text_elements: [] }] }, { id: "q2", input: [{ type: "image", url: 7 }] }, { id: "q3" }], nextCursor: null } });
  else if (mode === "desktop-history" && message.method === "thread/read") reply(message.id, { result: { thread: { id: message.params.threadId, historyMode:"paginated", path: process.env.CODEX_HOME+"/sessions/rollout.jsonl" } } });
  else if (message.method === "thread/read" && message.params.includeTurns) reply(message.id, { result: { thread: ${JSON.stringify(threadHistory)} } });
  else if (message.method === "thread/read") reply(message.id, { result: { thread: { id: message.params.threadId, historyMode: "legacy", path: message.params.threadId === "t-ephemeral" ? null : ${JSON.stringify(rollout)} } } });
  else if (message.method === "thread/queue/delete") reply(message.id, { result: mode === "receipt-incomplete" ? {} : { deleted: message.params.queuedSubmissionId === "q1" } });
  else reply(message.id, { result: { queuedSubmission: { id: "q2", clientUserMessageId: message.params.clientUserMessageId, input: message.params.input } } });
}
`
  );
  chmodSync(bin, 0o755);
  const requests = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; params?: Record<string, unknown> });
  const pid = () => Number(readFileSync(pidFile, "utf8"));
  const argv = () => JSON.parse(readFileSync(argvFile, "utf8"));
  return {
    bin,
    requests,
    pid,
    argv,
    rollout,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
};

const cleanHome = { adds: 0, removals: 0, resumes: 0, helpers: 0 };
const enrolledHome = (overrides: Partial<HomeActivity> = {}) => {
  const events: unknown[] = [];
  const gate = makeAdmission({
    current: () => true,
    enter: () => {
      events.push("enter");
      return true;
    },
    leave: (unanswered) => {
      events.push(unanswered);
    },
    reserve: (...args) => {
      events.push(["reserve", ...args]);
      return true;
    },
    refused: (...args) => {
      events.push(["refused", ...args]);
    },
    accepted: (...args) => {
      events.push(["accepted", ...args]);
    },
    removed: (...args) => {
      events.push(["removed", ...args]);
    },
    listed: (...args) => {
      events.push(["listed", ...args]);
    },
    ...overrides,
  });
  return { gate, events };
};

describe("codex app-server queue", () => {
  const withQueue = <A>(
    bin: string,
    use: (queue: Queue) => Effect.Effect<A, CodexError>,
    gate = makeAdmission()
  ) =>
    Effect.runPromise(
      Effect.result(
        Effect.scoped(
          Effect.flatMap(
            appServerQueue(bin, realpathSync(dirname(bin)), Duration.seconds(1), gate),
            use
          )
        )
      )
    );

  test.each([
    "receipt-ok",
    "receipt-foreign",
    "receipt-changed",
    "receipt-edited",
    "receipt-metadata",
    "receipt-corrected",
  ] as const)(
    "an add needs confirmation for a nudge reference and unchanged input for deletion (%s)",
    async (mode) => {
      const codex = fakeCodex(mode);
      const ledger = jsonl();
      const gate = makeAdmission();
      const logs: string[] = [];
      const capture = Logger.make(({ logLevel, message }) => {
        logs.push(`${logLevel}: ${String(message)}`);
      });
      try {
        await Effect.runPromise(
          Effect.gen(function* () {
            const bus = yield* BusFixture;
            const address = "codex/a";
            const session = Bun.randomUUIDv7();
            const cwd = process.cwd();
            yield* bus.join({ address, session, cwd, runtime: "codex", codexThreadId: session });
            yield* bus.join({ address: "claude/b", session: "sender", cwd, runtime: "claude" });
            yield* bus.publish({ from: "claude/b", session: "sender", to: [address], body: "hi" });
            if (mode === "receipt-ok")
              writeFileSync(
                codex.rollout,
                [{ type: "session_meta", payload: { id: session } }, snapshot(session, "never")]
                  .map((line) => JSON.stringify(line))
                  .join("\n") + "\n"
              );
            const queue = appServerQueue(
              codex.bin,
              realpathSync(dirname(codex.bin)),
              Duration.seconds(1),
              gate
            );
            const sweep = deliverOnce(queue, { borrow: () => Effect.succeed("held") }, new Map());
            yield* sweep;
            if (mode === "receipt-foreign" || mode === "receipt-changed")
              expect(logs.join(" ")).not.toContain("nudgeRef=");
            if (mode === "receipt-ok") {
              const add = codex.requests().find((r) => r.method === "thread/queue/add")?.params;
              const text = formatNudge(address);
              expect(add?.input).toEqual([{ type: "text", text, text_elements: [] }]);
              const client = add?.clientUserMessageId;
              if (typeof client !== "string") throw new Error("missing add client ID");
              const ref = createHash("sha256")
                .update(JSON.stringify(["agent-bus.codex.add.v1", session, client, text]))
                .digest("hex");
              expect(logs).toContainEqual(
                expect.stringMatching(new RegExp(`^Info: .*nudgeRef=${ref}\\b`))
              );
              for (const raw of [session, client, text]) expect(logs.join(" ")).not.toContain(raw);

              // The same input still covers new mail, but a listing cannot attest another add.
              logs.length = 0;
              yield* bus.publish({
                from: "claude/b",
                session: "sender",
                to: [address],
                body: "again",
              });
              yield* sweep;
              expect(logs.join(" ")).toContain("matching nudge listed");
              expect(logs.join(" ")).not.toContain("nudgeRef=");
            }
            expect(yield* takeMail(bus, address, session)).toHaveLength(
              mode === "receipt-ok" ? 2 : 1
            );
            yield* sweep;
            yield* gate.admission.close;
            const drained = yield* gate.admission.drained;
            const requests = codex.requests();
            expect(requests.filter((r) => r.method === "thread/queue/add")).toHaveLength(1);
            const deletions = requests.filter((r) => r.method === "thread/queue/delete");
            expect(deletions.map((r) => r.params)).toEqual(
              mode === "receipt-ok" || mode === "receipt-corrected"
                ? [{ threadId: session, queuedSubmissionId: "q1" }]
                : []
            );
            expect(drained.adds).toBe(
              mode === "receipt-foreign" || mode === "receipt-changed" ? 1 : 0
            );
          }).pipe(Effect.provide(Layer.merge(ledger.layer, Logger.layer([capture]))))
        );
      } finally {
        codex.cleanup();
        rmSync(dirname(ledger.file), { recursive: true, force: true });
      }
    }
  );

  test("an enrolled queue records native IDs and marks before returning and leaves after cleanup", async () => {
    const codex = fakeCodex("receipt-ok");
    const { gate, events } = enrolledHome();
    const result = await withQueue(
      codex.bin,
      (queue) =>
        Effect.gen(function* () {
          const added = yield* queue.add("t-1", "text", undefined, undefined, ["mark"]);
          expect(events).toEqual([
            "enter",
            ["reserve", "t-1", added.clientUserMessageId, "text", ["mark"]],
            ["accepted", "t-1", added],
          ]);
          const pending = yield* queue.list("t-1");
          expect(events.at(-1)).toEqual(["listed", "t-1", pending]);
          expect(yield* queue.remove("t-1", "missing")).toBe(false);
          expect(events).toHaveLength(4);
          expect(yield* queue.remove("t-1", "q1")).toBe(true);
          expect(events.at(-1)).toEqual(["removed", "t-1", "q1"]);
        }),
      gate
    );
    expect(result._tag).toBe("Success");
    expect(events).toHaveLength(6);
    expect(events.at(-1)).toEqual(cleanHome);
    expect(() => process.kill(codex.pid(), 0)).toThrow();
  });

  const userItem = {
    type: "userMessage",
    id: "item-0",
    clientId: "client",
    content: [{ type: "text", text: "nudge", text_elements: [] }],
  };
  const fullTurn = {
    id: "turn",
    status: "completed",
    completedAt: 99,
    itemsView: "full",
    items: [userItem],
  };

  test.each([
    "completed",
    "interrupted",
    "failed",
    "inProgress",
    "duplicate client",
    "duplicate turn",
    "foreign terminal",
    "malformed item",
    "no time",
    "gap",
    "partial",
    "changed",
    "reappeared",
    "rollback",
    "fork by reference",
    "oversized record",
    "oversized turn index",
  ] as const)("fixed Desktop settles from complete saved events only (%s)", async (scenario) => {
    const codex = fakeCodex("desktop-history");
    const home = realpathSync(dirname(codex.bin));
    mkdirSync(join(home, "sessions"));
    const path = join(home, "sessions", "rollout.jsonl");
    const start = { type: "task_started", turn_id: "turn" };
    const user = {
      type: "item_completed",
      thread_id: "t-1",
      turn_id: "turn",
      item: {
        type: "UserMessage",
        id: userItem.id,
        client_id: userItem.clientId,
        content: userItem.content,
      },
      started_at_ms: 10,
      completed_at_ms: 12,
    };
    const end = {
      type: scenario === "interrupted" ? "turn_aborted" : "task_complete",
      turn_id: "turn",
      completed_at: scenario === "no time" ? null : 99,
      ...(scenario === "failed" && { error: { message: "fixture" } }),
      ...(scenario === "foreign terminal" && { thread_id: "other" }),
    };
    const rows: unknown[] = [];
    const append = (payload: unknown, type = "event_msg") =>
      rows.push({ type, ordinal: rows.length, payload });
    append(
      {
        id: "t-1",
        history_mode: "paginated",
        ...(scenario === "fork by reference" && { history_base: { thread_id: "parent" } }),
      },
      "session_meta"
    );
    if (scenario === "duplicate client") {
      append({ ...start, turn_id: "earlier" });
      append({ ...user, turn_id: "earlier" });
      append({ ...end, turn_id: "earlier" });
    }
    // The limit applies to one record. A duplicate before a long interval still counts.
    const content = "x".repeat(scenario === "oversized record" ? 8 * 1024 * 1024 : 130_000);
    const records = scenario === "completed" || scenario === "duplicate client" ? 70 : 1;
    for (let i = 0; i < records; i++) append({ type: "message", content }, "response_item");
    append(start);
    append(user);
    if (scenario !== "inProgress") append(end);
    if (scenario === "duplicate turn") append(start);
    if (scenario === "oversized turn index") {
      for (const c of ["a", "b"]) append({ ...start, turn_id: c.repeat(4 * 1024 * 1024) });
    }
    if (scenario === "malformed item") append({ type: "item_completed" });
    if (scenario === "gap") rows.splice(1, 1);
    if (scenario === "rollback") append({ type: "thread_rolled_back", num_turns: 1 });
    const save = () =>
      writeFileSync(
        path,
        rows.map((r) => JSON.stringify(r)).join("\n") + (scenario === "partial" ? "\n{" : "\n")
      );
    save();
    let lists = 0;
    const observations: unknown[] = [];
    const { gate, events } = enrolledHome({
      missingClient: () => userItem.clientId,
      needsHistory: () => lists !== 3 || scenario !== "reappeared",
      listed: (_, items) => {
        lists++;
        if (lists === 2 && scenario === "reappeared")
          writeFileSync(
            join(home, "posted"),
            JSON.stringify({
              id: "q1",
              clientUserMessageId: userItem.clientId,
              input: userItem.content,
            })
          );
        if (lists === 3 && scenario === "changed") {
          append({ ...start, turn_id: "new" });
          save();
        }
        if (lists === 3 && scenario === "reappeared") expect(items[0]?.id).toBe("q1");
      },
      observed: (_, turns) => observations.push(turns),
    });
    const result = await Effect.runPromise(
      Effect.result(
        Effect.scoped(
          Effect.gen(function* () {
            const queue = yield* appServerQueue(codex.bin, home, Duration.seconds(1), gate, {
              desktop: true,
              instance: "desk",
              executable: "unused",
            });
            expect(yield* queue.list("t-1", "cleanup")).toEqual([]);
            expect(queue.awaitingCompletion?.("t-1")).toBe(true);
            expect(codex.requests().map((r) => r.method)).toEqual([
              "initialize",
              "initialized",
              "thread/queue/list",
            ]);
            return yield* queue.list("t-1");
          })
        )
      )
    );
    expect(events.at(-1)).toEqual(cleanHome);
    expect(
      codex
        .requests()
        .filter((r) => r.method === "thread/read")
        .map((r) => r.params)
    ).toEqual([{ threadId: "t-1", includeTurns: false }]);
    if (["completed", "interrupted", "failed", "inProgress"].includes(scenario)) {
      expect(result._tag).toBe("Success");
      expect(lists).toBe(3);
      expect(observations).toEqual([
        [
          {
            turnId: "turn",
            status: scenario,
            completedAt: scenario === "inProgress" ? null : 99,
            users: [{ clientId: "client", itemId: "item-0", text: "nudge", plainText: true }],
          },
        ],
      ]);
    } else {
      expect(observations).toEqual([]);
      if (scenario === "reappeared")
        expect(result).toMatchObject({ _tag: "Success", success: [{ id: "q1" }] });
      else
        expect(result).toMatchObject({ _tag: "Failure", failure: { method: "desktop-history" } });
    }
  });

  test.each(["completed", "inProgress", "interrupted"] as const)(
    "an enrolled queue observes stored turns only after a missing receipt (%s)",
    async (status) => {
      const completedAt = status === "completed" ? 99 : null;
      const turn = { ...fullTurn, status, completedAt };
      const codex = fakeCodex("receipt-ok", { id: "t-1", turns: [turn] });
      const posted = join(dirname(codex.bin), "posted");
      writeFileSync(
        posted,
        JSON.stringify({
          id: "q1",
          clientUserMessageId: userItem.clientId,
          input: userItem.content,
        })
      );
      let missing = false;
      const observations: unknown[] = [];
      const { gate } = enrolledHome({
        listed: (threadId, items) => {
          missing = threadId === "t-1" && !items.some((item) => item.id === "q1");
        },
        needsHistory: (threadId) => threadId === "t-1" && missing,
        observed: (threadId, turns) => {
          observations.push([threadId, turns]);
          if (status === "completed") missing = false;
        },
        covered: (marks) => marks.length === 1 && marks[0] === "original",
      });
      const result = await withQueue(
        codex.bin,
        (queue) =>
          Effect.gen(function* () {
            expect(queue.covered?.(["original"])).toBe(true);
            expect(queue.covered?.(["other"])).toBe(false);
            expect(yield* queue.list("t-1")).toHaveLength(1);
            expect(observations).toEqual([]);
            expect(queue.awaitingCompletion?.("t-1")).toBe(false);
            rmSync(posted);
            expect(yield* queue.list("t-1")).toEqual([]);
            expect(queue.awaitingCompletion?.("t-1")).toBe(status !== "completed");
            expect(queue.awaitingCompletion?.("t-2")).toBe(false);
          }),
        gate
      );
      expect(result._tag).toBe("Success");
      expect(observations).toEqual([
        [
          "t-1",
          [
            {
              turnId: "turn",
              status,
              completedAt,
              users: [{ itemId: "item-0", clientId: "client", text: "nudge", plainText: true }],
            },
          ],
        ],
      ]);
      expect(codex.requests().map((r) => r.method)).toEqual([
        "initialize",
        "initialized",
        "thread/queue/list",
        "thread/queue/list",
        "thread/read",
        "thread/queue/list",
      ]);
      expect(codex.requests().find((r) => r.method === "thread/read")?.params).toEqual({
        threadId: "t-1",
        includeTurns: true,
      });
    }
  );

  test("an enrolled queue returns a reappearing receipt and discards the overlapping history", async () => {
    const codex = fakeCodex("receipt-ok", { id: "t-1", turns: [fullTurn] });
    const listings: string[][] = [];
    let observations = 0;
    const { gate } = enrolledHome({
      listed: (_, items) => {
        listings.push(items.map((item) => item.id ?? ""));
        if (listings.length === 1) {
          writeFileSync(
            join(dirname(codex.bin), "posted"),
            JSON.stringify({
              id: "q1",
              clientUserMessageId: userItem.clientId,
              input: userItem.content,
            })
          );
        }
      },
      needsHistory: () => !listings.at(-1)?.includes("q1"),
      observed: () => {
        observations++;
      },
    });
    const result = await withQueue(codex.bin, (queue) => queue.list("t-1"), gate);
    expect(result._tag === "Success" && result.success).toEqual([
      { id: "q1", clientUserMessageId: "client", plainText: true, text: "nudge" },
    ]);
    expect(listings).toEqual([[], ["q1"]]);
    expect(observations).toBe(0);
    expect(codex.requests().map((r) => r.method)).toEqual([
      "initialize",
      "initialized",
      "thread/queue/list",
      "thread/read",
      "thread/queue/list",
    ]);
  });

  test.each([
    ["wrong thread", { id: "another", turns: [fullTurn] }],
    ["absent turns", { id: "t-1" }],
    [
      "partial view",
      { id: "t-1", turns: [fullTurn, { ...fullTurn, id: "later", itemsView: "summary" }] },
    ],
    [
      "damaged item",
      { id: "t-1", turns: [{ ...fullTurn, items: [{ ...userItem, content: null }] }] },
    ],
  ] as const)("an enrolled queue rejects incomplete history (%s)", async (_, history) => {
    const codex = fakeCodex("receipt-ok", history);
    let observations = 0;
    const { gate } = enrolledHome({
      needsHistory: () => true,
      observed: () => {
        observations++;
      },
    });
    const result = await withQueue(
      codex.bin,
      (queue) =>
        Effect.gen(function* () {
          expect(queue.covered?.(["mark"])).toBe(false);
          return yield* queue.list("t-1");
        }),
      gate
    );
    expect(result._tag).toBe("Failure");
    expect(observations).toBe(0);
    expect(codex.requests().map((r) => r.method)).toEqual([
      "initialize",
      "initialized",
      "thread/queue/list",
      "thread/read",
      "thread/queue/list",
    ]);
  });

  test("enrolled home admission failure prevents a helper launch", async () => {
    const codex = fakeCodex("answers");
    const { gate, events } = enrolledHome({ enter: () => false });
    const result = await withQueue(codex.bin, () => Effect.void, gate);
    expect(result._tag === "Failure" && result.failure.method).toBe("admission");
    expect(existsSync(join(dirname(codex.bin), "pid"))).toBe(false);
    expect(events).toEqual([]);
  });

  test.each(["declined", "retired"] as const)(
    "an enrolled reservation blocks a write at dispatch (%s)",
    async (mode) => {
      const codex = fakeCodex("receipt-ok");
      let current = true;
      let reserved: string | undefined;
      const { gate, events } = enrolledHome({
        current: () => current,
        reserve: (_, id) => {
          reserved = id;
          current = mode !== "retired";
          return mode !== "declined";
        },
      });
      const result = await withQueue(codex.bin, (queue) => queue.add("t-1", "text"), gate);
      expect(result._tag === "Failure" && result.failure.method).toBe("admission");
      expect(typeof reserved).toBe("string");
      expect(codex.requests().some((r) => r.method === "thread/queue/add")).toBe(false);
      expect(events).toEqual(
        mode === "retired"
          ? ["enter", ["refused", "t-1", reserved], cleanHome]
          : ["enter", cleanHome]
      );
    }
  );

  test("an enrolled add refusal releases only its own reserved ID", async () => {
    const codex = fakeCodex("refuses");
    const { gate, events } = enrolledHome();
    const result = await withQueue(codex.bin, (queue) => queue.add("t-1", "text"), gate);
    expect(result._tag).toBe("Failure");
    const id = codex.requests().find((r) => r.method === "thread/queue/add")
      ?.params?.clientUserMessageId;
    expect(typeof id).toBe("string");
    expect(events).toEqual([
      "enter",
      ["reserve", "t-1", id, "text", undefined],
      ["refused", "t-1", id],
      cleanHome,
    ]);
  });

  test("an enrolled journal failure retires the gate without clearing its active marker", async () => {
    const codex = fakeCodex("receipt-ok");
    const { gate, events } = enrolledHome({
      accepted: () => {
        throw new Error("storage failed");
      },
    });
    const result = await withQueue(codex.bin, (queue) => queue.add("t-1", "text"), gate);
    expect(result._tag).toBe("Failure");
    expect(gate.admission.isDrained()).toBe(true);
    expect(gate.unanswered.adds).toBe(1);
    expect(events).toHaveLength(2);
    expect(events[0]).toBe("enter");
  });

  test("an enrolled home preserves unanswered writes across consecutive helper scopes", async () => {
    const codex = fakeCodex("receipt-incomplete");
    const { gate, events } = enrolledHome();
    const added = await withQueue(codex.bin, (queue) => queue.add("t-1", "text"), gate);
    expect(added._tag).toBe("Failure");
    const id = codex.requests().find((r) => r.method === "thread/queue/add")
      ?.params?.clientUserMessageId;
    expect(typeof id).toBe("string");
    const removed = await withQueue(codex.bin, (queue) => queue.remove("t-1", "q1"), gate);
    expect(removed._tag).toBe("Failure");
    expect(events).toEqual([
      "enter",
      ["reserve", "t-1", id, "text", undefined],
      { ...cleanHome, adds: 1 },
      "enter",
      { ...cleanHome, adds: 1, removals: 1 },
    ]);
  });

  test("only an admitted reserved client ID reaches the native add", async () => {
    const codex = fakeCodex("receipt-ok");
    const gate = makeAdmission();
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const queue = yield* appServerQueue(
              codex.bin,
              realpathSync(dirname(codex.bin)),
              Duration.seconds(2),
              gate
            );
            const refused = yield* Effect.result(
              queue.addReserved("thread", "nudge", {
                clientUserMessageId: "refused",
                admit: () => false,
              })
            );
            expect(refused._tag === "Failure" && refused.failure.method).toBe("admission");
            const added = yield* queue.addReserved("thread", "nudge", {
              clientUserMessageId: "original",
              admit: () => true,
            });
            expect(added).toEqual({
              id: "q1",
              clientUserMessageId: "original",
              text: "nudge",
              plainText: true,
            });
          })
        )
      );
      const writes = codex.requests().filter((r) => r.method === "thread/queue/add");
      expect(writes.map((r) => r.params?.clientUserMessageId)).toEqual(["original"]);
      expect(gate.unanswered.adds).toBe(0);
    } finally {
      codex.cleanup();
    }
  });

  test("home close after admission prevents the queue helper from starting", async () => {
    const codex = fakeCodex("answers");
    const gate = makeAdmission();
    try {
      const result = await withQueue(codex.bin, () => Effect.void, {
        ...gate,
        acquire: Effect.andThen(gate.acquire, gate.admission.close),
      });
      expect(result._tag === "Failure" && result.failure.method).toBe("admission");
      expect(gate.admission.isDrained()).toBe(true);
      expect(existsSync(join(dirname(codex.bin), "pid"))).toBe(false);
    } finally {
      codex.cleanup();
    }
  });

  test("home close waits for queue cleanup and fences a write after listing", async () => {
    const codex = fakeCodex("answers");
    const { bin } = codex;
    const gate = makeAdmission();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const drain = yield* Effect.forkChild(gate.admission.drained);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const queue = yield* appServerQueue(
                bin,
                realpathSync(dirname(bin)),
                Duration.seconds(2),
                gate
              );
              const { inspect } = yield* queue.rollout("t-1");
              yield* gate.admission.close;
              const check = yield* Effect.result(inspect);
              expect(check._tag === "Failure" && check.failure.method).toBe("admission");
              const result = yield* Effect.result(queue.add("t-1", "late"));
              expect(result._tag === "Failure" && result.failure.method).toBe("admission");
              yield* Effect.yieldNow;
              expect(drain.pollUnsafe()).toBeUndefined();
            })
          );
          expect(yield* Fiber.join(drain)).toEqual({ adds: 0, removals: 0, resumes: 0 });
          expect(() => process.kill(codex.pid(), 0)).toThrow();
          expect(codex.requests().some((r) => r.method === "thread/queue/add")).toBe(false);
        })
      )
    );
  });

  test.each(["silent", "receipt-incomplete"] as const)(
    "an unanswered add retains its exact submission identity through provider drain (%s)",
    async (mode) => {
      const codex = fakeCodex(mode);
      try {
        const gate = makeAdmission();
        const lost: string[] = [];
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const queue = yield* appServerQueue(
                codex.bin,
                realpathSync(dirname(codex.bin)),
                Duration.millis(500),
                gate
              );
              const result = yield* Effect.result(queue.add("t-1", "nudge", (id) => lost.push(id)));
              expect(result._tag).toBe("Failure");
            })
          )
        );
        const writes = codex.requests().filter((r) => r.method === "thread/queue/add");
        expect(writes).toHaveLength(1);
        const id = writes[0]?.params?.clientUserMessageId;
        expect(typeof id).toBe("string");
        expect(lost).toHaveLength(1);
        expect(id).toBe(lost[0]);
        await Effect.runPromise(gate.admission.close);
        expect(await Effect.runPromise(gate.admission.drained)).toEqual({
          adds: 1,
          removals: 0,
          resumes: 0,
        });
      } finally {
        codex.cleanup();
      }
    }
  );

  test.each([
    ["answers", "q1", true, 0],
    ["answers", "q2", false, 0],
    ["refuses", "q2", undefined, 0],
    ["receipt-incomplete", "q2", undefined, 1],
  ] as const)(
    "queue removal distinguishes a missing answer from a refusal or boolean (%s, %s)",
    async (mode, id, deleted, unanswered) => {
      const codex = fakeCodex(mode);
      const gate = makeAdmission();
      try {
        const result = await withQueue(codex.bin, (queue) => queue.remove("t-1", id), gate);
        await Effect.runPromise(gate.admission.close);
        expect((await Effect.runPromise(gate.admission.drained)).removals).toBe(unanswered);
        if (deleted === undefined) {
          expect(result._tag === "Failure" && result.failure.method).toBe("thread/queue/delete");
        } else {
          expect(result._tag === "Success" ? result.success : undefined).toBe(deleted);
        }
        expect(codex.requests().filter((r) => r.method === "thread/queue/delete")).toHaveLength(1);
      } finally {
        codex.cleanup();
      }
    }
  );

  test("a helper without home evidence exits before any thread request", async () => {
    const codex = fakeCodex("missing-home");
    const result = await withQueue(codex.bin, (queue) => queue.list("t-1"));
    expect(result._tag === "Failure" && result.failure.method).toBe("initialize");
    expect(codex.requests().map((request) => request.method)).toEqual(["initialize"]);
    expect(() => process.kill(codex.pid(), 0)).toThrow();
  });

  test("an expired posting deadline sends no add without a listener check", async () => {
    const codex = fakeCodex("receipt-ok");
    const gate = makeAdmission();
    try {
      const result = await withQueue(
        codex.bin,
        (queue) =>
          Effect.gen(function* () {
            const deadline = yield* Clock.monotonicTimeNanos;
            yield* queue.list("t-1");
            return yield* queue.add("t-1", "late", undefined, deadline);
          }),
        gate
      );
      expect(result._tag === "Failure" && result.failure.method).toBe("thread/queue/add");
      const methods = codex.requests().map((request) => request.method);
      expect(methods).toContain("thread/queue/list");
      expect(methods).not.toContain("thread/queue/add");
      expect(gate.unanswered.adds).toBe(0);
    } finally {
      codex.cleanup();
    }
  });

  test("lists and adds through a private app-server with plugins disabled", async () => {
    const codex = fakeCodex("answers");
    const result = await withQueue(codex.bin, (queue) =>
      Effect.gen(function* () {
        const listed = yield* queue.list("t-1");
        yield* queue.add("t-1", "read your mail");
        return listed;
      })
    );
    // Items of shapes it doesn't know read as no text rather than failing the list.
    expect(result._tag === "Success" && result.success).toEqual([
      { id: "q1", clientUserMessageId: "c1", plainText: true, text: "waiting" },
      { id: "q2", clientUserMessageId: undefined, plainText: false, text: "" },
      { id: "q3", clientUserMessageId: undefined, plainText: false, text: "" },
    ]);
    const [initialize, initialized, list, add] = codex.requests();
    expect(codex.argv()).toEqual(["app-server", "--disable", "plugins"]);
    expect(initialize?.params?.capabilities).toEqual({ experimentalApi: true });
    expect(initialized?.method).toBe("initialized");
    expect(list?.params).toEqual({ threadId: "t-1", limit: 100, cursor: null });
    expect(add?.params?.threadId).toBe("t-1");
    expect(add?.params?.input).toEqual([
      { type: "text", text: "read your mail", text_elements: [] },
    ]);
  });

  test("thread/read binds inspection to the requested thread and reads the file after queue close", async () => {
    const codex = fakeCodex("answers");
    try {
      const result = await withQueue(codex.bin, (queue) =>
        Effect.all([queue.rollout("t-1"), queue.rollout("t-other"), queue.rollout("t-ephemeral")])
      );
      if (result._tag === "Failure") throw result.failure;
      expect(codex.requests().slice(2)).toMatchObject([
        { method: "thread/read", params: { threadId: "t-1" } },
        { method: "thread/read", params: { threadId: "t-other" } },
        { method: "thread/read", params: { threadId: "t-ephemeral" } },
      ]);
      // Both stored threads point to the same history. Only t-1 owns its snapshot.
      writeFileSync(
        codex.rollout,
        [
          { type: "session_meta", payload: { id: "t-1" } },
          snapshot("t-1", "never", { profileId: ":danger-full-access" }),
        ]
          .map((line) => JSON.stringify(line))
          .join("\n") + "\n"
      );
      const checks = await Effect.runPromise(
        Effect.forEach(result.success, (rollout) => rollout.inspect)
      );
      expect(checks).toMatchObject([
        { compatible: true },
        { compatible: false, reason: expect.stringContaining("snapshot of its own") },
        { compatible: false, reason: expect.stringContaining("no rollout file") },
      ]);
    } finally {
      codex.cleanup();
    }
  });

  test("a listing follows every page", async () => {
    const codex = fakeCodex("pages");
    const result = await withQueue(codex.bin, (queue) => queue.list("t-1"));
    expect(
      result._tag === "Success" && result.success && result.success.map(({ text }) => text)
    ).toEqual(["first page", "second page"]);
    expect(codex.requests().map((request) => request.params?.cursor)).toEqual([
      undefined,
      undefined,
      null,
      "p2",
    ]);
  });

  test("a listing that never ends fails rather than holding the lock to the deadline", async () => {
    const result = await withQueue(fakeCodex("loops").bin, (queue) => queue.list("t-1"));
    expect(result._tag === "Failure" && result.failure.message).toContain("didn't end");
  });

  test("a listing reads at most MAX_PAGES pages", async () => {
    const codex = fakeCodex("endless");
    const result = await withQueue(codex.bin, (queue) => queue.list("t-1"));
    expect(result._tag === "Failure" && result.failure.message).toBe(
      `the listing didn't end after ${MAX_PAGES} pages`
    );
    const lists = codex.requests().filter(({ method }) => method === "thread/queue/list");
    expect(lists).toHaveLength(MAX_PAGES);
  });

  test("a request from the app-server that reuses a pending id is not taken for the reply", async () => {
    const result = await withQueue(fakeCodex("asks").bin, (queue) => queue.list("t-1"));
    expect(result._tag === "Success" && result.success).toEqual([]);
  });

  test("a refusal is a failure that carries the app-server's message", async () => {
    const codex = fakeCodex("refuses");
    const unanswered: string[] = [];
    try {
      const result = await withQueue(codex.bin, (queue) =>
        queue.add("t-1", "nudge", (id) => unanswered.push(id))
      );
      expect(result._tag === "Failure" && result.failure.message).toContain("no rollout found");
      expect(unanswered).toEqual([]);
    } finally {
      codex.cleanup();
    }
  });

  test("an app-server that never answers is stopped at the deadline and ended", async () => {
    const codex = fakeCodex("silent");
    const started = Date.now();
    const result = await withQueue(codex.bin, (queue) => queue.list("t-1"));
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(result._tag === "Failure" && result.failure.message).toContain("no answer within");
    expect(codex.requests().map((request) => request.method)).toEqual([
      "initialize",
      "initialized",
      "thread/queue/list",
    ]);
  });

  test("an app-server that outlives the end of its input is killed before the session ends", async () => {
    const codex = fakeCodex("stubborn");
    const { gate, events } = enrolledHome();
    const result = await withQueue(codex.bin, (queue) => queue.list("t-1"), gate);
    expect(events).toEqual(["enter", { ...cleanHome, helpers: 1 }]);
    expect(result._tag).toBe("Failure");
    expect(() => process.kill(codex.pid(), 0)).toThrow();
  });

  test("a missing CLI is a failure, not a crash", async () => {
    const result = await withQueue(join(tempDir(), "missing"), (queue) => queue.list("t-1"));
    expect(result._tag).toBe("Failure");
  });
});

describe("codex thread eligibility", () => {
  const owned = (
    approval: unknown,
    snapshot: Partial<NonNullable<Settings["snapshot"]>>
  ): Settings => ({
    session: { dynamicTools: 0, forked: false },
    approval,
    snapshot: { profileId: undefined, profile: { type: "disabled" }, mode: "default", ...snapshot },
    status: undefined,
  });
  const restricted = (...entries: Array<unknown>) => ({
    type: "managed",
    file_system: { type: "restricted", entries },
    network: "restricted",
  });
  const root = { path: { type: "special", value: { kind: "root" } }, access: "read" };
  const cwd = { path: { type: "path", path: "/work" }, access: "write" };

  test("only a thread that can't wait on a person, and keeps its permissions on resume, is eligible", () => {
    const eligible = (settings: Settings) => resumeCompatibility(settings).compatible;
    // Never asks, in Default mode, with permissions a resume keeps: a built-in profile,
    // full access, read-only.
    for (const profileId of [":workspace", ":read-only", ":danger-full-access"]) {
      expect(eligible(owned("never", { profileId, profile: restricted(root, cwd) }))).toBe(true);
    }
    expect(eligible(owned("never", { profile: { type: "disabled" } }))).toBe(true);
    expect(eligible(owned("never", { profile: restricted(root) }))).toBe(true);
    expect(
      eligible(
        owned("never", { profile: { type: "managed", file_system: { type: "unrestricted" } } })
      )
    ).toBe(true);
    // A path that is only denied is kept too, and older names for Default mode count.
    expect(
      eligible(owned("never", { profile: restricted(root, { ...cwd, access: "deny" }) }))
    ).toBe(true);
    expect(eligible(owned("never", { mode: "code" }))).toBe(true);

    // A turn could wait on an approval.
    for (const approval of ["on-request", "untrusted", "on-failure", { granular: {} }]) {
      expect(eligible(owned(approval, { profileId: ":danger-full-access" }))).toBe(false);
    }
    // Or on the user's answer, in Plan mode.
    expect(resumeCompatibility(owned("never", { mode: "plan" }))).toMatchObject({
      compatible: false,
      reason: expect.stringContaining('"plan"'),
    });
    // The older workspace-write lists paths, which a resume drops for the daemon's default.
    expect(resumeCompatibility(owned("never", { profile: restricted(root, cwd) }))).toMatchObject({
      compatible: false,
      reason: expect.stringContaining("workspace-write"),
    });
    expect(
      eligible(
        owned("never", {
          profile: restricted({ path: { type: "glob_pattern", pattern: "*" }, access: "read" }),
        })
      )
    ).toBe(false);
    // A profile from the owner's config falls back to the default if it stops compiling.
    expect(eligible(owned("never", { profileId: "my-profile" }))).toBe(false);
    // Switching to a built-in keeps the earlier profile's denials, which compiling it
    // again on resume would drop.
    const secrets = { path: { type: "glob_pattern", pattern: "**/*.env" }, access: "deny" };
    expect(
      resumeCompatibility(
        owned("never", { profileId: ":read-only", profile: restricted(root, secrets) })
      )
    ).toMatchObject({ compatible: false, reason: expect.stringContaining("denies paths") });
    // With no snapshot of its own, a resume applies the daemon's default.
    const session = { dynamicTools: 0, forked: false };
    const status = undefined;
    expect(eligible({ session, approval: "never", snapshot: undefined, status })).toBe(false);
    expect(eligible({ session, approval: undefined, snapshot: undefined, status })).toBe(false);
    // A resume restores a client's tools, and a call to one waits for that client.
    const full = owned("never", { profileId: ":danger-full-access" });
    expect(
      resumeCompatibility({ ...full, session: { dynamicTools: 2, forked: false } })
    ).toMatchObject({
      compatible: false,
      reason: expect.stringContaining("registered tools"),
    });
    // A rollout with no session record.
    expect(eligible({ ...full, session: undefined })).toBe(false);
    // Kinds it doesn't know.
    expect(eligible(owned("never", { profile: { type: "external", network: "restricted" } }))).toBe(
      false
    );
    expect(
      eligible(owned("never", { profile: { type: "managed", file_system: { type: "new-kind" } } }))
    ).toBe(false);
  });

  const context = (approval: string) => ({
    type: "turn_context",
    payload: { approval_policy: approval },
  });
  const latest = (file: string, chunkSize?: number) =>
    Effect.runPromise(latestSettings(file, "t-1", chunkSize));

  test("approval comes from the latest record of either kind, permissions from the thread's own latest snapshot", async () => {
    const said = {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: 'a "turn_context" with "approval_policy":"on-request"' },
        ],
      },
    };
    const file = rolloutOf([
      { type: "session_meta", payload: { id: "t-1", dynamic_tools: [{ name: "list_threads" }] } },
      snapshot("t-1", "on-request", { profileId: ":workspace" }),
      snapshot("t-1", "never", { profileId: ":danger-full-access" }),
      // History copied from another thread, as a fork carries, isn't this thread's.
      snapshot("t-parent", "never", { profileId: ":read-only" }),
      context("never"),
      said,
    ]);
    // A record still being written, with no line end yet.
    writeFileSync(file, JSON.stringify(snapshot("t-1", "on-request")).slice(0, 90), { flag: "a" });
    expect(await latest(file)).toEqual({
      session: { dynamicTools: 1, forked: false },
      approval: "never",
      snapshot: {
        profileId: ":danger-full-access",
        profile: { type: "disabled" },
        mode: "default",
      },
      status: undefined,
    });
    // A latest approval other than never settles it: the rest isn't read.
    const newer = rolloutOf([snapshot("t-1", "never"), context("on-request")]);
    expect(await latest(newer)).toEqual({
      session: undefined,
      approval: "on-request",
      snapshot: undefined,
      status: undefined,
    });
    // Only another thread's snapshot: none of its own.
    const copied = await latest(rolloutOf([snapshot("t-parent", "never"), context("never")]));
    expect(copied).toEqual({
      session: undefined,
      approval: "never",
      snapshot: undefined,
      status: undefined,
    });
  });

  test("a rollout is read backwards in chunks, across lines that span them", async () => {
    const long = { type: "response_item", payload: { text: "x".repeat(5_000) } };
    const file = rolloutOf([
      {
        type: "session_meta",
        payload: {
          base_instructions: { text: "x".repeat(5_000) },
          dynamic_tools: [],
        },
      },
      snapshot("t-1", "never"),
      long,
      long,
      { type: "event_msg", payload: { type: "task_complete" } },
    ]);
    for (const chunkSize of [7, 64, 4_096, 1 << 20]) {
      const settings = await latest(file, chunkSize);
      expect(settings.snapshot?.mode).toBe("default");
      expect(settings.session).toEqual({ dynamicTools: 0, forked: false });
      expect(settings.status).toEqual({ type: "task_complete", reason: undefined });
    }
    expect(await latest(rolloutOf([{ type: "session_meta", payload: {} }]), 7)).toEqual({
      session: { dynamicTools: 0, forked: false },
      approval: undefined,
      snapshot: undefined,
      status: undefined,
    });
  });

  const event = (type: string, reason?: string) => ({
    type: "event_msg",
    payload: { type, ...(reason === undefined ? {} : { reason }) },
  });

  test("an older scan rejoins the owner's split UTF-8 snapshot after a newline at the tail boundary", async () => {
    const profile = { type: "disabled", label: "λ" };
    const own = JSON.stringify(snapshot("t-1", "never", { profile }));
    // Split λ between its two bytes. The older read also includes the next newline
    // and a foreign snapshot. Only the owner can supply the permission profile.
    const suffix = Buffer.byteLength(own.slice(own.indexOf("λ"))) - 1;
    const foreign = JSON.stringify(snapshot("other", "never", { profileId: ":read-only" }));
    // rolloutOf appends a newline, leaving the preceding one at offset zero.
    const file = rolloutOf([
      { type: "session_meta", payload: { id: "t-1" } },
      own,
      foreign.padEnd(ROLLOUT_SCAN_CHUNK - suffix - 1),
      JSON.stringify(event("task_complete")).padEnd(ROLLOUT_CHUNK - 2),
    ]);
    const settings = await latest(file);
    expect(settings).toEqual({
      session: { dynamicTools: 0, forked: false },
      approval: "never",
      snapshot: { profileId: undefined, profile, mode: "default" },
      status: { type: "task_complete", reason: undefined },
    });
    expect(resumeCompatibility(settings)).toEqual({ compatible: true });
  });

  test("a thread whose last turn was interrupted isn't eligible, since Codex runs no queued input then", async () => {
    const meta = (payload: Record<string, unknown> = {}) => ({
      type: "session_meta",
      payload: { id: "t-1", ...payload },
    });
    const check = async (...lines: Array<unknown>) =>
      resumeCompatibility(await latest(rolloutOf([meta(), snapshot("t-1", "never"), ...lines])));
    for (const reason of ["interrupted", "budget_limited"]) {
      expect(await check(event("task_started"), event("turn_aborted", reason))).toMatchObject({
        compatible: false,
        reason: expect.stringContaining("interrupted"),
      });
    }
    // Other abort reasons and a failed turn restore an errored status, which runs the queue.
    for (const reason of ["replaced", "review_ended"]) {
      expect(await check(event("turn_aborted", reason))).toEqual({ compatible: true });
    }
    const failed = {
      type: "event_msg",
      payload: { type: "task_complete", error: { message: "x" } },
    };
    expect(await check(failed)).toEqual({ compatible: true });
    // A later turn, or one cut off by a crash, leaves the interruption behind.
    expect(
      await check(
        event("turn_aborted", "interrupted"),
        event("task_started"),
        event("task_complete")
      )
    ).toEqual({ compatible: true });
    expect(await check(event("turn_aborted", "interrupted"), event("task_started"))).toEqual({
      compatible: true,
    });
    // Transient events are never written, but one that was wouldn't count.
    expect(await check(event("turn_aborted", "interrupted"), event("error"))).toMatchObject({
      compatible: false,
    });
    // A thread that has never run a turn isn't interrupted; a fork by reference with no turn of
    // its own takes its status from its lineage, which its own file doesn't hold.
    expect(await check()).toEqual({ compatible: true });
    const fork = rolloutOf([meta({ history_base: { ordinal: 3 } }), snapshot("t-1", "never")]);
    expect(resumeCompatibility(await latest(fork))).toMatchObject({
      compatible: false,
      reason: expect.stringContaining("forked"),
    });
    const ran = rolloutOf([
      meta({ history_base: { ordinal: 3 } }),
      snapshot("t-1", "never"),
      event("task_complete"),
    ]);
    expect(resumeCompatibility(await latest(ran))).toEqual({ compatible: true });
  });

  test("the status event and the snapshot are both found, in either order and across chunks", async () => {
    const statusFirst = rolloutOf([
      { type: "session_meta", payload: {} },
      event("turn_aborted", "interrupted"),
      { type: "response_item", payload: { text: "y".repeat(3_000) } },
      snapshot("t-1", "never"),
    ]);
    const snapshotFirst = rolloutOf([
      { type: "session_meta", payload: {} },
      snapshot("t-1", "never"),
      { type: "response_item", payload: { text: "y".repeat(3_000) } },
      event("turn_aborted", "interrupted"),
    ]);
    for (const chunkSize of [5, 512, 1 << 20]) {
      for (const file of [statusFirst, snapshotFirst]) {
        const settings = await latest(file, chunkSize);
        expect(settings.status).toEqual({ type: "turn_aborted", reason: "interrupted" });
        expect(settings.snapshot?.mode).toBe("default");
      }
    }
  });

  test("a rollout that is missing, or of a history mode it doesn't know, makes a thread ineligible, not a failure", async () => {
    const check = (stored: Stored) => Effect.runPromise(readCompatibility("t-1", stored));
    expect(
      await check({ path: join(tempDir(), "missing.jsonl"), historyMode: "legacy" })
    ).toMatchObject({
      compatible: false,
      reason: expect.stringContaining("can't be read"),
    });
    expect(await check({ path: undefined, historyMode: "legacy" })).toMatchObject({
      compatible: false,
    });
    const good = rolloutOf([
      { type: "session_meta", payload: { id: "t-1" } },
      snapshot("t-1", "never"),
    ]);
    expect(await check({ path: good, historyMode: "legacy" })).toEqual({ compatible: true });
    expect(await check({ path: good, historyMode: "paginated" })).toEqual({ compatible: true });
    expect(await check({ path: good, historyMode: "segmented" })).toMatchObject({
      compatible: false,
      reason: expect.stringContaining("segmented"),
    });
    expect(await check({ path: good, historyMode: undefined })).toMatchObject({
      compatible: false,
    });
  });
});

describe("codex daemon borrow", () => {
  /** A Unix socket path short enough for macOS's limit, whatever the temp directory. */
  let socketRoot: string;
  let home: string;
  beforeAll(() => {
    socketRoot = mkdtempSync("/tmp/ab-");
    home = realpathSync(socketRoot);
  });
  afterAll(() => rmSync(socketRoot, { recursive: true, force: true }));

  const { standIn, socketPath, ok, refuse } = daemonFixture(() => socketRoot);
  const notStarted = Effect.fail(
    new CodexError({ method: "app-server daemon start", message: "not expected" })
  );

  const borrow = (
    socket: string,
    start: Effect.Effect<void, CodexError> = notStarted,
    timeout = Duration.seconds(2),
    startTimeout = Duration.seconds(2)
  ) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Effect.scope;
          return yield* Effect.result(
            daemonBorrower({ home, socket, start, timeout, startTimeout, scope }).borrow("t-1")
          );
        })
      )
    );

  const thread = "018ff9a0-ae34-73a0-8a5a-27f03dc0ab27";
  const diagnostics = { result: { process: { id: 321 } } };
  const empty = 'console.log(\'{"v":1,"listener":"matched","holder":"empty"}\');';
  const same = 'console.log(\'{"v":1,"listener":"matched","holder":"same"}\');';
  const comparison = (gate = makeAdmission()) => {
    const socket = socketPath();
    const dir = tempDir();
    const executable = join(dir, "codex-instance-manager");
    const marker = join(dir, "started");
    const answer = (script: string, setup = "") => {
      writeFileSync(
        executable,
        `#!${process.execPath}
import { renameSync, writeFileSync } from "node:fs";
const marker = ${JSON.stringify(marker)};
${setup}
writeFileSync(marker + ".tmp", String(process.pid));
renameSync(marker + ".tmp", marker);
if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["compare-owner", "example", "${thread}", "321"])) process.exit(2);
${script}
`,
        { mode: 0o700 }
      );
    };
    const owner = { socket, executable, instance: "example" };
    const listen = (respond: Parameters<typeof standIn>[0]) => {
      const server = standIn(respond, socket);
      onTestFinished(async () => {
        await server.stop();
      });
      return server;
    };
    const queue = (bin: string) => appServerQueue(bin, home, Duration.seconds(2), gate, owner);
    const borrower = (scope: Scope.Scope, timeout = Duration.seconds(5)) =>
      daemonBorrower({
        home,
        socket,
        scope,
        gate,
        owner,
        timeout,
        start: Effect.die("unexpected daemon start"),
      });
    return { executable, marker, answer, gate, listen, queue, borrower };
  };

  test.each(["lost", "conflict", "overlap"] as const)(
    "a matched listener permits settlement only for a silent add with no outstanding comparison (%s)",
    async (mode) => {
      const codex = fakeCodex(mode === "conflict" ? "receipt-conflict" : "receipt-lost");
      const journal = new Map<string, string>();
      const installation = "fixture";
      const key = { instanceId: "example", oldGenerationId: "g1" };
      const store: SwitchStore = {
        installation,
        defaultHome: home,
        enrollment: { version: 1, installation, homes: [{ ...key, home, aliases: [] }] },
        current: () => true,
        verified: () => undefined,
        read: () => Array.from(journal, ([key, value]) => ({ key, value })),
        commit: (changes, current) => {
          if (current && !current()) throw new Error("lost witness");
          for (const [key, value] of changes) journal.set(key, value);
        },
        // The retirement witness and lifetime descriptors are synthetic here.
        shared: () => openSync("/dev/null", "r"),
        verifyHelper: () => true,
        exclusive: Effect.acquireRelease(
          Effect.sync(() => openSync("/dev/null", "r")),
          (fd) => Effect.sync(() => closeSync(fd))
        ),
        retirement: () =>
          Effect.succeed({ current: () => true, authorize: Effect.void, done: Effect.void }),
      };
      const { control } = residentSwitch(store);
      const checks: boolean[] = [];
      control.attach((activity) => {
        const gate = makeAdmission({
          ...activity,
          beginCompare: () => {
            activity.beginCompare?.();
            // A second comparison begins before this one exits and never reports an exit.
            if (mode === "overlap") activity.beginCompare?.();
          },
        });
        const { answer, marker, listen, queue } = comparison(gate);
        answer(empty);
        listen((method) => {
          if (method !== "server/diagnostics") return ok(method);
          checks.push(existsSync(marker));
          return diagnostics;
        });
        return {
          admission: gate.admission,
          openQueue: queue(codex.bin),
          daemon: { borrow: () => notStarted },
        };
      });
      const text = "one nudge";
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const queue = yield* control.current().openQueue;
            return yield* Effect.result(
              queue.add(thread, text, undefined, undefined, ["a".repeat(64)])
            );
          })
        )
      );
      expect(checks).toEqual([false, true]);
      expect(result._tag).toBe("Failure");
      const adds = () => codex.requests().filter((r) => r.method === "thread/queue/add");
      expect(adds()).toHaveLength(1);
      const clientUserMessageId = adds()[0]?.params?.clientUserMessageId;
      expect(clientUserMessageId).toBeString();
      // Even the conflicting reply leaves the original exact row available for lookup.
      expect(await Bun.file(join(dirname(codex.bin), "posted")).json()).toEqual({
        id: "q1",
        clientUserMessageId,
        input: [{ type: "text", text, text_elements: [] }],
      });
      const restarted = residentSwitch(store);
      const lookups: string[] = [];
      restarted.control.attach((activity) => ({
        admission: makeAdmission(activity).admission,
        openQueue: notStarted,
        daemon: { borrow: () => notStarted },
        recoverQueue: (threadId, fd, current) => {
          lookups.push(threadId);
          return recoverQueue(codex.bin, home, threadId, fd, current);
        },
      }));
      const hold = { ...key, action: "hold", attemptId: "attempt" };
      const first = await Effect.runPromise(restarted.handle(hold));
      const unknown = { phase: "unknown", inventory: { unknownAdds: 1 }, unanswered: { adds: 1 } };
      expect(first).toMatchObject(unknown);
      expect(lookups).toEqual([]);
      const settlement = {
        caseId: "caseId" in first ? first.caseId : "c".repeat(64),
        cohortId: "cohortId" in first ? first.cohortId : "d".repeat(64),
        challenge: "e".repeat(64),
      };
      const decision = await Effect.runPromise(restarted.handle({ ...hold, settlement }));
      expect(adds()).toHaveLength(1);
      const lists = codex.requests().filter((r) => r.method === "thread/queue/list");
      if (mode === "lost") {
        expect(lookups).toEqual([thread]);
        expect(lists.map((r) => r.params?.threadId)).toEqual([thread]);
        const input = new Bun.CryptoHasher("sha256").update(text).digest("hex");
        expect(decision).toMatchObject({
          phase: "held",
          inventory: { acceptedPending: 1, unknownAdds: 0 },
          pending: [{ threadId: thread, clientUserMessageId, queueId: "q1", input }],
        });
      } else {
        expect(first).not.toHaveProperty("caseId");
        expect(decision).toMatchObject(unknown);
        expect(decision).not.toHaveProperty("receipt");
        expect(lookups).toEqual([]);
        expect(lists).toEqual([]);
      }
    },
    8_000
  );

  const clear = { instance: "example", pid: null, paused: false, quit: true };
  const paused = { ...clear, paused: true };
  const statusFixture = () => {
    const dir = tempDir();
    const executable = join(dir, "codex-instance-manager");
    const log = join(dir, "calls");
    writeFileSync(log, "");
    const answer = (row: Partial<typeof clear>, pauseAfter?: string) =>
      writeFileSync(
        executable,
        `#!${process.execPath}
import { appendFileSync, existsSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");
const posted = ${JSON.stringify(pauseAfter)};
console.log(JSON.stringify(posted && existsSync(posted) ? ${JSON.stringify(paused)} : ${JSON.stringify(row)}));
`,
        { mode: 0o700 }
      );
    return {
      status: { instance: "example", executable },
      answer,
      calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
    };
  };

  test("ordinary connections reject a default home redirected to a sibling after selection", async () => {
    const codex = fakeCodex("answers");
    const root = dirname(codex.bin);
    const alias = join(root, ".codex");
    symlinkSync(tempDir(), alias);
    const captured = realpathSync.native(alias);
    rmSync(alias);
    symlinkSync(home, alias);
    const control = join(home, "app-server-control");
    mkdirSync(control);
    const server = standIn(ok, join(control, "app-server-control.sock"));
    onTestFinished(() => server.stop());

    // The child's HOME and socket are private. No inherited CODEX_HOME can
    // accidentally trigger the unrelated environment mismatch refusal.
    const probe = async (expected: string, mode = "ordinary-home") => {
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "codex-home-writer.ts"),
          root,
          mode,
          expected,
        ],
        {
          env: { HOME: root, PATH: "/usr/bin:/bin" },
          stdout: "pipe",
          stderr: "inherit",
          timeout: 4000,
        }
      );
      const output = await new Response(child.stdout).text();
      expect(await child.exited).toBe(0);
      return JSON.parse(output);
    };
    expect(await probe(captured)).toEqual(["connect", "connect"]);
    expect(await probe(captured, "ordinary-with-status")).toEqual(["connect", "connect"]);
    expect(existsSync(join(root, "pid"))).toBe(false);
    expect(server.requests).toEqual([]);
    // A sibling-only enrollment leaves the unclaimed ordinary target usable.
    const state = join(root, "Library/Application Support/CodexInstanceManager");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const sibling = helperDescriptor(realpathSync.native(state), "studio", captured);
    writeFileSync(join(root, "selection"), JSON.stringify({ helperAdmission: [sibling] }));
    expect(await probe(home, "ordinary-sibling")).toEqual(["open", "loaded"]);
    expect(existsSync(join(root, "pid"))).toBe(true);
    // A fresh selection of the actual target reaches these same two peers.
    expect(await probe(home)).toEqual(["open", "loaded"]);
  });

  test("ordinary pause defers the add and can intervene again between acceptance and resume", async () => {
    const { status, answer, calls } = statusFixture();
    const codex = fakeCodex("receipt-ok");
    const posted = join(dirname(codex.bin), "posted");
    const server = standIn(ok);
    onTestFinished(() => server.stop());
    const writes = (method: string) => codex.requests().filter((r) => r.method === method);
    const resumes = () => server.requests.filter((r) => r.method === "thread/resume");
    writeFileSync(
      codex.rollout,
      [{ type: "session_meta", payload: { id: thread } }, snapshot(thread, "never")]
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n"
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        const address = "codex/a";
        const cwd = process.cwd();
        yield* bus.join({ address, session: thread, cwd, runtime: "codex", codexThreadId: thread });
        yield* bus.join({ address: "claude/b", session: "sender", cwd, runtime: "claude" });
        const gate = makeAdmission();
        const native = {
          admission: gate.admission,
          openQueue: appServerQueue(codex.bin, home, Duration.seconds(2), gate, {
            status: true,
            ...status,
          }),
          daemon: daemonBorrower({
            home,
            socket: server.socket,
            gate,
            scope: yield* Effect.scope,
            status,
            start: notStarted,
          }),
        };
        const sweep = sweepHomes(bus, () => native, new Map());
        answer(paused);
        yield* sweep;
        expect(calls()).toEqual([]);
        yield* bus.publish({ from: "claude/b", session: "sender", to: [address], body: "hi" });
        yield* sweep;
        expect(calls()).toEqual(["status example"]);
        expect(writes("thread/queue/add")).toHaveLength(0);

        // The helper persists the exact acceptance before the first borrow.
        answer(clear, posted);
        yield* TestClock.adjust("15 seconds");
        yield* sweep;
        expect(writes("thread/queue/add")).toHaveLength(1);
        expect(resumes()).toHaveLength(0);
        expect(writes("thread/queue/delete")).toHaveLength(0);

        // The same queued item needs a fresh decision even without new mail.
        const beforeRetry = calls();
        answer({ ...clear, instance: "sibling" });
        yield* TestClock.adjust("30 seconds");
        yield* sweep;
        expect(calls()).toEqual([...beforeRetry, "status example"]);
        expect(resumes()).toHaveLength(0);
        answer(clear);
        yield* TestClock.adjust("60 seconds");
        yield* sweep;
        expect(resumes()).toHaveLength(1);
        expect(server.requests.filter((r) => r.method === "thread/unsubscribe")).toHaveLength(1);
        expect(writes("thread/queue/add")).toHaveLength(1);

        // A listener can take an accepted input during pause. Its disappearance
        // proves no read, and even a due reminder needs a fresh clear status.
        answer(paused);
        rmSync(posted);
        const beforeReminder = calls();
        yield* TestClock.adjust("5 minutes");
        yield* sweep;
        expect(calls()).toEqual([...beforeReminder, "status example"]);
        expect(writes("thread/queue/add")).toHaveLength(1);
        answer(clear);
        yield* TestClock.adjust("15 seconds");
        yield* sweep;
        expect(writes("thread/queue/add")).toHaveLength(2);

        // A consuming read still allows exact cleanup during a pause.
        answer(paused);
        const before = calls();
        expect(bodies(yield* takeMail(bus, address, thread))).toEqual(["hi"]);
        yield* sweep;
        expect(calls()).toEqual(before);
        expect(writes("thread/queue/delete").map((r) => r.params)).toEqual([
          { threadId: thread, queuedSubmissionId: "q1" },
        ]);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(jsonl().layer, TestClock.layer())))
    );
  });

  test("ordinary pause is checked before daemon start, after start and on a closing retry", async () => {
    const { status, answer } = statusFixture();
    const socket = socketPath();
    let starts = 0;
    let resumes = 0;
    let server: ReturnType<typeof standIn> | undefined;
    onTestFinished(() => server?.stop());
    const start = Effect.sync(() => {
      starts++;
      server = standIn((method, count, id) => {
        if (method !== "thread/resume") return ok(method, count, id);
        resumes++;
        answer(paused);
        return refuse("thread is closing");
      }, socket);
      answer(paused);
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const daemon = daemonBorrower({
            home,
            socket,
            start,
            status,
            scope: yield* Effect.scope,
          });
          const attempt = Effect.result(daemon.borrow(thread));
          // An incomplete response is inconclusive even with paused=false.
          for (const row of [paused, { instance: "example", pid: null, paused: false }]) {
            answer(row);
            expect(yield* attempt).toMatchObject({ failure: { method: "status" } });
            expect(starts).toBe(0);
          }
          answer(clear);
          expect(yield* attempt).toMatchObject({ failure: { method: "status" } });
          expect([starts, resumes]).toEqual([1, 0]);
          answer(clear);
          expect(yield* attempt).toMatchObject({ failure: { method: "status" } });
          expect([starts, resumes]).toEqual([1, 1]);
        })
      )
    );
  });

  test.each(["corrected", "read"] as const)(
    "owner check defers a contradictory resume without losing the queued item (%s)",
    async (next) => {
      const codex = fakeCodex("receipt-ok");
      const { executable, answer, gate, listen, queue, borrower } = comparison();
      const { requests } = listen((method, n, id) => {
        if (method === "server/diagnostics") return diagnostics;
        if (method === "thread/resume") rmSync(executable);
        return ok(method, n, id);
      });
      writeFileSync(
        codex.rollout,
        [{ type: "session_meta", payload: { id: thread } }, snapshot(thread, "never")]
          .map((line) => JSON.stringify(line))
          .join("\n") + "\n"
      );
      const writes = (method: string) => codex.requests().filter((r) => r.method === method);
      const resumes = () => requests.filter((r) => r.method === "thread/resume");
      await Effect.runPromise(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          const address = "codex/a";
          const cwd = process.cwd();
          yield* bus.join({
            address,
            session: thread,
            cwd,
            runtime: "codex",
            codexThreadId: thread,
          });
          yield* bus.join({ address: "claude/b", session: "sender", cwd, runtime: "claude" });
          yield* bus.publish({ from: "claude/b", session: "sender", to: [address], body: "hi" });
          const native = {
            admission: gate.admission,
            openQueue: queue(codex.bin),
            daemon: borrower(yield* Effect.scope),
          };
          const sweep = sweepHomes(bus, () => native, new Map());
          // Missing executable is a hold. A later positive comparison allows an add.
          yield* sweep;
          expect(writes("thread/queue/add")).toHaveLength(0);
          // In the correction arm the add sees an empty thread. Once the helper
          // persists that exact item, the next comparison contradicts loaded/list.
          const posted = JSON.stringify(join(dirname(codex.bin), "posted"));
          answer(
            next === "corrected"
              ? `if (await Bun.file(${posted}).exists()) { ${same} } else { ${empty} }`
              : same
          );
          yield* TestClock.adjust("15 seconds");
          yield* sweep;
          expect(writes("thread/queue/add")).toHaveLength(1);
          expect(resumes()).toHaveLength(0);
          expect(writes("thread/queue/delete")).toHaveLength(0);
          if (next === "corrected") {
            answer(empty);
            // A second consecutive deferral doubles the retry interval.
            yield* TestClock.adjust("29 seconds");
            yield* sweep;
            expect(resumes()).toHaveLength(0);
            yield* TestClock.adjust("1 second");
            yield* sweep;
            expect(resumes()).toHaveLength(1);
            expect(requests.filter((r) => r.method === "thread/unsubscribe")).toHaveLength(1);
          } else rmSync(executable);
          expect(bodies(yield* takeMail(bus, address, thread))).toEqual(["hi"]);
          yield* sweep;
          expect(writes("thread/queue/add")).toHaveLength(1);
          expect(writes("thread/queue/delete").map((r) => r.params)).toEqual([
            { threadId: thread, queuedSubmissionId: "q1" },
          ]);
          expect(resumes()).toHaveLength(next === "corrected" ? 1 : 0);
          yield* gate.admission.close;
          expect(yield* gate.admission.drained).toEqual({ adds: 0, removals: 0, resumes: 0 });
        }).pipe(Effect.scoped, Effect.provide(Layer.merge(jsonl().layer, TestClock.layer())))
      );
    }
  );

  test("owner check rejects malformed, oversized and unsuccessful comparisons and rechecks the listener", async () => {
    const { answer, marker, listen, queue: open } = comparison();
    let after: typeof diagnostics | "disconnect" = diagnostics;
    listen((method) => {
      if (method !== "server/diagnostics") return ok(method);
      return existsSync(marker) ? after : diagnostics;
    });
    const codex = fakeCodex("answers");
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* open(codex.bin);
          const blocked = Effect.gen(function* () {
            const result = yield* Effect.result(queue.add(thread, "test"));
            expect(result._tag === "Failure" && result.failure.method).toBe("compare-owner");
            if (result._tag === "Failure") return result.failure.message;
          });
          answer(empty.replace("matched", "mismatched"));
          expect(yield* blocked).toContain("does not match");
          answer(empty.replace("empty", "other"));
          expect(yield* blocked).toContain("Another writer");
          for (const script of [
            empty.replace("matched", "unknown"),
            empty.replace("empty", "unknown"),
            empty.replace('"v":1', '"v":2'),
            empty.replace('"v":1', '"v":2,"v":1'),
            empty.replace('"v":1', '"v":1,"secret":true'),
            empty + empty,
            empty.replace("{", " ".repeat(65536) + "{"),
            empty + 'console.error("secret")',
            empty + "process.exit(1)",
          ]) {
            answer(script);
            expect(yield* blocked).not.toContain("secret");
          }
          // A positive command cannot survive either a changed PID or a lost connection.
          answer(empty);
          for (const reply of [{ result: { process: { id: 322 } } }, "disconnect"] as const) {
            rmSync(marker);
            after = reply;
            yield* blocked;
          }
          after = diagnostics;
          answer(empty.replace("matched", "mismatched"));
          yield* blocked;
          expect(codex.requests().filter((r) => r.method === "thread/queue/add")).toHaveLength(0);
          answer(empty);
          yield* queue.add(thread, "test");
          expect(codex.requests().filter((r) => r.method === "thread/queue/add")).toHaveLength(1);
        })
      )
    );
  });

  const manualClock = (clock: Clock.Clock, now: () => bigint): Clock.Clock => ({
    sleep: (duration) => clock.sleep(duration),
    currentTimeMillis: clock.currentTimeMillis,
    currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
    currentTimeNanos: clock.currentTimeNanos,
    currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
    monotonicTimeNanosUnsafe: now,
    monotonicTimeNanos: Effect.sync(now),
  });

  test.each([
    "timeout",
    "short deadline",
    "interrupt",
    "disconnect",
    "cooperative",
    "expired",
  ] as const)(
    "owner check reaps a pending comparison before releasing its borrow (%s)",
    async (mode) => {
      const { gate, events } = enrolledHome();
      const { answer, marker, listen, borrower } = comparison(gate);
      const { requests, stop } = listen((method) =>
        method === "server/diagnostics" ? diagnostics : ok(method)
      );
      const cooperative = mode === "cooperative" || mode === "expired";
      const owned = ownership();
      onTestFinished(() => owned.stop());
      // The interrupt arm models CIM's reader in the invocation's process group.
      // Parent-loss cleanup must not hide a reader left behind by escalation.
      const processes = JSON.stringify(join(import.meta.dir, "processes.ts"));
      const reader = `import { exitWithParent } from ${processes};
import { writeFileSync } from "node:fs";
exitWithParent();
process.on("SIGTERM", () => {});
process.on("exit", () => writeFileSync(${JSON.stringify(marker + ".fallback")}, ""));
setTimeout(() => process.exit(0), 4000);
writeFileSync(${JSON.stringify(marker + ".ready")}, "");`;
      answer(
        mode === "interrupt"
          ? `Bun.spawn([process.execPath, "--no-env-file", "-e", ${JSON.stringify(reader)}]);`
          : "",
        `import { exitWithParent } from ${processes};
exitWithParent();
process.on("SIGTERM", () => {
  if (${cooperative}) setTimeout(() => {
    writeFileSync(marker + ".released", "done");
    process.exit(0);
  }, 70);
});`
      );
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const timeout = Duration.millis(mode === "short deadline" ? 750 : 5000);
            const daemon = borrower(yield* Effect.scope, timeout);
            // Freeze the comparison deadline so only peer loss can settle the disconnect arm.
            let now = 0n;
            const actual = Effect.result(daemon.borrow(thread));
            const borrow =
              mode === "expired"
                ? Effect.provideService(
                    actual,
                    Clock.Clock,
                    manualClock(yield* Clock.Clock, () => now)
                  )
                : actual;
            const attempt = yield* Effect.forkChild(
              mode === "disconnect" ? Effect.provide(borrow, TestClock.layer()) : borrow
            );
            while (!existsSync(marker)) yield* Effect.sleep("10 millis");
            const pid = Number(readFileSync(marker, "utf8"));
            const child = childrenOf(process.pid).find((c) => c.pid === pid);
            if (!child) throw new Error("comparison did not run as a child");
            owned.process(child);
            let reader: Identity | undefined;
            if (mode === "interrupt") {
              while (!reader) {
                [reader] = childrenOf(child.pid);
                if (!reader) yield* Effect.sleep("10 millis");
              }
              owned.process(reader);
              while (!existsSync(marker + ".ready")) yield* Effect.sleep("10 millis");
            }
            if (mode === "disconnect") yield* Effect.promise(stop);
            if (mode === "expired") now = 2_000_000_000n;
            if (mode === "interrupt" || cooperative) yield* Fiber.interrupt(attempt);
            else {
              const result = yield* Fiber.join(attempt);
              expect(result._tag === "Failure" && result.failure.method).toBe("compare-owner");
            }
            expect(alive(child)).toBe(false);
            expect(events).toEqual(["enter", { ...cleanHome, helpers: 1 }]);
            if (reader) {
              expect(alive(reader)).toBe(false);
              expect(existsSync(marker + ".fallback")).toBe(false);
            }
            if (cooperative) expect(existsSync(marker + ".released")).toBe(mode === "cooperative");
            expect(daemon.blocked?.(thread)).toBeUndefined();
            expect(requests.some((r) => r.method === "thread/resume")).toBe(false);
            yield* gate.admission.close;
            expect(yield* gate.admission.drained).toEqual({ adds: 0, removals: 0, resumes: 0 });
          }).pipe(Effect.timeout("3 seconds"))
        )
      );
    }
  );

  test.each(["add", "closing retry"] as const)(
    "owner check refuses late diagnostics before the original timeout callback runs (%s)",
    async (action) => {
      const { answer, marker, listen, queue, borrower, gate } = comparison();
      const codex = fakeCodex("answers");
      answer(empty);
      // Deliver the last reply exactly at the outer deadline. Its own two-second
      // comparison window would still be open. Leave the timer queue untouched.
      let now = 0n;
      const deadline = action === "add" ? 6_000_000_000n : 2_000_000_000n;
      const { requests } = listen((method, n, id) => {
        if (method === "server/diagnostics") {
          if (now > 0n && existsSync(marker)) now = deadline;
          return diagnostics;
        }
        if (method === "thread/resume" && n === 1) {
          rmSync(marker);
          now = 1_000_000_000n;
          return refuse("thread is closing");
        }
        return ok(method, n, id);
      });
      const attempt = Effect.scoped(
        Effect.gen(function* () {
          const daemon = borrower(yield* Effect.scope, Duration.seconds(2));
          if (action === "add") {
            const helper = yield* queue(codex.bin);
            yield* helper.list(thread);
            now = 5_000_000_000n;
            yield* helper.add(thread, "test", undefined, deadline);
          } else yield* daemon.borrow(thread);
        })
      );
      const result = await Effect.runPromise(
        Effect.clockWith((clock) =>
          Effect.result(attempt).pipe(
            Effect.provideService(
              Clock.Clock,
              manualClock(clock, () => now)
            )
          )
        )
      );
      expect(now).toBe(deadline);
      expect(result._tag === "Failure" && result.failure.method).toBe("compare-owner");
      if (action === "add")
        expect(codex.requests().some((r) => r.method === "thread/queue/add")).toBe(false);
      expect(requests.filter((r) => r.method === "thread/resume")).toHaveLength(
        action === "add" ? 0 : 1
      );
      await Effect.runPromise(gate.admission.close);
      expect(await Effect.runPromise(gate.admission.drained)).toEqual({
        adds: 0,
        removals: 0,
        resumes: 0,
      });
    }
  );

  test("owner check never starts an absent listener or reuses approval on a closing retry", async () => {
    const { answer, marker, listen, borrower } = comparison();
    answer(empty);
    const attempt = Effect.scoped(
      Effect.gen(function* () {
        const daemon = borrower(yield* Effect.scope);
        const result = yield* Effect.result(daemon.borrow(thread));
        expect(result._tag === "Failure" && result.failure.method).toBe("compare-owner");
      })
    );
    await Effect.runPromise(attempt);
    expect(existsSync(marker)).toBe(false);
    const { requests } = listen((method) => {
      if (method === "server/diagnostics") return diagnostics;
      if (method !== "thread/resume") return ok(method);
      rmSync(marker);
      answer(empty.replace("matched", "mismatched"));
      return refuse("thread is closing");
    });
    await Effect.runPromise(attempt);
    expect(existsSync(marker)).toBe(true);
    expect(requests.filter((r) => r.method === "thread/resume")).toHaveLength(1);
  });

  test("a daemon from another home is disconnected before inspecting or borrowing a thread", async () => {
    const server = standIn(ok, socketPath(), undefined, dirname(home));
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const daemon = daemonBorrower({
              home,
              socket: server.socket,
              start: Effect.die("must not start another daemon"),
              scope: yield* Effect.scope,
            });
            const result = yield* Effect.result(daemon.borrow("t-1"));
            expect(result._tag === "Failure" && result.failure.method).toBe("initialize");
            expect(daemon.blocked?.("t-1")).toBeUndefined();
            yield* server.disconnected;
            expect(server.requests.map((request) => request.method)).toEqual(["initialize"]);
          })
        )
      );
    } finally {
      await server.stop();
    }
  });

  test("a borrow checks residency, resumes with a 5 s release, unsubscribes and disconnects", async () => {
    const daemon = standIn(ok);
    const result = await borrow(daemon.socket);
    expect(result._tag === "Success" && result.success).toBe("loaded");
    expect(daemon.requests.map((r) => r.method)).toEqual([
      "initialize",
      "initialized",
      "thread/loaded/list",
      "thread/resume",
      "thread/unsubscribe",
    ]);
    expect(daemon.requests[0]?.params).toMatchObject({ capabilities: null });
    expect(daemon.requests[3]?.params).toEqual({
      threadId: "t-1",
      excludeTurns: true,
      config: { thread_unload_delay_secs: 5 },
    });
    for (let tries = 0; daemon.state.open > 0 && tries < 100; tries++) await Bun.sleep(10);
    expect(daemon.state.open).toBe(0);
    daemon.stop();
  });

  test("revocation before the resume write stops it, after the write still hands it back", async () => {
    let allowed = true;
    const server = standIn(
      (method, count, threadId) => {
        if (method === "thread/resume") allowed = false;
        return ok(method, count, threadId);
      },
      socketPath(),
      (count) => {
        if (count === 1) allowed = false;
        return { data: [], nextCursor: null };
      }
    );
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const daemon = daemonBorrower({
              home,
              socket: server.socket,
              start: notStarted,
              scope: yield* Effect.scope,
            });
            const attempt = daemon
              .borrow("t-1")
              .pipe(Effect.provideService(CodexRouteCurrent, () => allowed));
            expect((yield* Effect.result(attempt))._tag).toBe("Failure");
            expect(daemon.blocked?.("t-1")).toBeUndefined();
            expect(server.requests.filter((r) => r.method === "thread/resume")).toHaveLength(0);
            allowed = true;
            expect(yield* attempt).toBe("loaded");
            yield* server.disconnected;
            expect(server.requests.filter((r) => r.method === "thread/resume")).toHaveLength(1);
            expect(server.requests.filter((r) => r.method === "thread/unsubscribe")).toHaveLength(
              1
            );
          })
        )
      );
    } finally {
      await server.stop();
    }
  });

  test("a resident thread on a later page is left alone even if it may be unloading", async () => {
    const server = standIn(ok, socketPath(), (n) =>
      n === 1 ? { data: ["other"], nextCursor: "more" } : { data: ["t-1"] }
    );
    try {
      const result = await borrow(server.socket);
      expect(result._tag === "Success" && result.success).toBe("resident");
      expect(server.requests.at(-1)?.params).toMatchObject({ cursor: "more" });
      expect(server.requests.some((r) => r.method === "thread/resume")).toBe(false);
    } finally {
      server.stop();
    }
  });

  test.each([{ data: 42 }, { data: [], nextCursor: "loop" }])(
    "a damaged or unfinished residency listing blocks resume %p",
    async (page) => {
      const server = standIn(ok, socketPath(), () => page);
      try {
        expect((await borrow(server.socket))._tag).toBe("Failure");
        expect(server.requests.some((r) => r.method === "thread/resume")).toBe(false);
      } finally {
        server.stop();
      }
    }
  );

  test("silent loads stay bounded across cycles until a late answer frees a slot", async () => {
    const server = standIn((method, n, threadId) =>
      method === "thread/resume" && n <= 4 ? "silent" : ok(method, n, threadId)
    );
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const daemon = daemonBorrower({
              home,
              socket: server.socket,
              start: notStarted,
              scope: yield* Effect.scope,
              timeout: Duration.millis(100),
            });
            for (let n = 0; n < 4; n++) {
              const result = yield* Effect.result(daemon.borrow("blocked-" + n));
              expect(result._tag === "Failure" && result.failure.message).toContain("no answer");
              expect(yield* daemon.borrow("blocked-" + n)).toBe("pending");
              expect(server.requests.filter((r) => r.method === "thread/resume")).toHaveLength(
                n + 1
              );
            }
            for (let n = 0; n < 30; n++) {
              expect(yield* daemon.borrow("blocked-0")).toBe("pending");
              expect(yield* daemon.borrow("new-" + n)).toBe("full");
            }
            expect(server.requests.filter((r) => r.method === "thread/resume")).toHaveLength(4);
            server.late[0]?.();
            for (let i = 0; server.state.open === 4 && i < 100; i++)
              yield* Effect.sleep("10 millis");
            expect(server.state.open).toBe(3);
            expect(server.requests.filter((r) => r.method === "thread/unsubscribe")).toEqual([
              { method: "thread/unsubscribe", params: { threadId: "blocked-0" } },
            ]);
            expect(yield* daemon.borrow("new")).toBe("loaded");
          })
        )
      );
      for (let i = 0; server.state.open > 0 && i < 100; i++) await Bun.sleep(10);
      expect(server.state.open).toBe(0);
    } finally {
      server.stop();
    }
  });

  /** The deliverer stays alive until the last assertion, independently of each caller. */
  const withBorrower = async (
    answer: Parameters<typeof standIn>[0],
    check: (server: ReturnType<typeof standIn>, daemon: Daemon) => Effect.Effect<void, CodexError>,
    timeout = 150,
    grace = 100,
    gate = makeAdmission()
  ) => {
    const server = standIn(answer);
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const daemon = daemonBorrower({
              home,
              socket: server.socket,
              start: notStarted,
              gate,
              scope: yield* Effect.scope,
              timeout: Duration.millis(timeout),
              grace: Duration.millis(grace),
            });
            yield* check(server, daemon);
          })
        )
      );
    } finally {
      await server.stop();
    }
  };
  test.each([
    ["confirmed", { result: { status: "unsubscribed" } }, false],
    ["unrecognized", { result: { status: "unknown" } }, true],
    ["missing status", { result: {} }, true],
    ["refused", refuse("overloaded"), true],
    ["refused with the transport error text", refuse("connection closed"), true],
    ["silent", "silent", true],
  ] as const)(
    "a lost resume reply closes its socket while the deliverer lives (cleanup %s)",
    (_, cleanup, uncertain) =>
      withBorrower(
        (method) => (method === "thread/resume" ? "silent" : cleanup),
        (server, daemon) =>
          Effect.gen(function* () {
            const result = yield* Effect.result(daemon.borrow("lost"));
            expect(result._tag === "Failure" && result.failure.message).toContain("no answer");
            expect(yield* daemon.borrow("lost")).toBe("pending");
            yield* server.disconnected;
            expect(server.requests.filter((r) => r.method.startsWith("thread/"))).toMatchObject([
              { method: "thread/loaded/list" },
              { method: "thread/resume", params: { threadId: "lost" } },
              { method: "thread/unsubscribe", params: { threadId: "lost" } },
            ]);
            expect(daemon.blocked?.("lost")).toBe(uncertain ? "pending" : undefined);
            if (uncertain) expect(yield* daemon.borrow("lost")).toBe("pending");
            expect(daemon.blocked?.("other")).toBeUndefined();
          })
      )
  );

  test("four unconfirmed local cutoffs leave no sockets and no fifth load", () => {
    const malformed = [null, {}, { thread: {} }, { thread: { id: "other" } }];
    return withBorrower(
      (method, count) =>
        method === "thread/resume"
          ? { result: malformed[count - 1] }
          : { result: { status: "notSubscribed" } },
      (server, daemon) =>
        Effect.gen(function* () {
          for (let i = 0; i < 4; i++)
            expect((yield* Effect.result(daemon.borrow("uncertain-" + i)))._tag).toBe("Failure");
          yield* server.disconnected;
          expect(yield* daemon.borrow("uncertain-0")).toBe("pending");
          expect(yield* daemon.borrow("fifth")).toBe("full");
          expect(server.requests.filter((r) => r.method === "thread/resume")).toHaveLength(4);
          expect(server.requests.filter((r) => r.method === "thread/unsubscribe")).toHaveLength(4);
        })
    );
  });

  test("a clean load and handback restores one prior cutoff slot without releasing its thread", () =>
    withBorrower(
      (method, count, id) => {
        if ((id === "early" || id.startsWith("lost-")) && method === "thread/resume")
          return "silent";
        if (id.startsWith("lost-") || (id === "unclear" && method === "thread/unsubscribe"))
          return { result: { status: "notSubscribed" } };
        return ok(method, count, id);
      },
      (server, daemon) =>
        Effect.gen(function* () {
          // Freeze this caller's deadlines. Its resume was sent before lost-1, but
          // both its matching reply and its handback will arrive after the cutoff.
          const early = yield* Effect.forkChild(
            Effect.provide(daemon.borrow("early"), TestClock.layer())
          );
          for (let i = 0; server.late.length === 0 && i < 100; i++)
            yield* Effect.sleep("10 millis");
          expect(server.late).toHaveLength(1);
          const attempts = [
            "lost-1",
            "lost-2",
            "clean",
            "lost-3",
            "lost-4",
            "fresh",
            "unclear",
            "lost-5",
            "lost-6",
          ];
          for (const id of attempts) {
            expect(daemon.blocked?.(id), id).toBeUndefined();
            if (id.startsWith("lost-")) {
              const result = yield* Effect.result(daemon.borrow(id));
              expect(result._tag === "Failure" && result.failure.message).toContain("no answer");
              if (id === "lost-1") {
                // Wait until lost-1's connection has closed.
                expect(server.late).toHaveLength(2);
                for (let i = 0; server.state.open > 1 && i < 100; i++)
                  yield* Effect.sleep("10 millis");
                expect(server.state.open).toBe(1);
                server.late[0]!();
                expect(yield* Fiber.join(early)).toBe("loaded");
              }
            } else {
              expect(yield* daemon.borrow(id)).toBe("loaded");
            }
            yield* server.disconnected;
          }
          // Six cutoffs minus two clean handbacks. An unconfirmed unsubscribe gives no credit.
          expect(daemon.blocked?.("next")).toBe("full");
          expect(yield* daemon.borrow("next")).toBe("full");
          for (const id of attempts.filter((id) => id.startsWith("lost-"))) {
            expect(daemon.blocked?.(id)).toBe("pending");
            expect(yield* daemon.borrow(id)).toBe("pending");
          }
          for (const method of ["thread/resume", "thread/unsubscribe"]) {
            const requests = server.requests.filter((r) => r.method === method);
            const order =
              method === "thread/resume"
                ? ["early", ...attempts]
                : ["lost-1", "early", ...attempts.slice(1)];
            expect(requests).toHaveLength(order.length);
            expect(requests).toMatchObject(order.map((threadId) => ({ params: { threadId } })));
          }
          yield* server.disconnected;
        })
    ));

  test.each(["late", "different"])("a %s thread id arriving during cleanup is checked", (id) =>
    withBorrower(
      () => "silent",
      (server, daemon) =>
        Effect.gen(function* () {
          expect((yield* Effect.result(daemon.borrow("late")))._tag).toBe("Failure");
          for (let i = 0; server.late.length < 2 && i < 100; i++) yield* Effect.sleep("5 millis");
          expect(server.late).toHaveLength(2);
          // Invalid replies must neither count as settlement nor discard the real reply.
          server.late[0]?.({ result: { thread: { id: "invalid" } } });
          server.late[0]?.({ result: { thread: { id } } });
          server.late[1]?.(refuse("overloaded"));
          yield* server.disconnected;
          expect(daemon.blocked?.("late")).toBe(id === "late" ? undefined : "pending");
          expect(server.requests.filter((r) => r.method === "thread/unsubscribe")).toHaveLength(1);
        }),
      250
    )
  );

  test("a peer disconnect while awaiting a resume still permits a fresh residency check", () =>
    withBorrower(
      (method, count, id) =>
        method === "thread/resume" && count === 1 ? "disconnect" : ok(method, count, id),
      (server, daemon) =>
        Effect.gen(function* () {
          const result = yield* Effect.result(daemon.borrow("one"));
          expect(result._tag === "Failure" && result.failure.message).toBe("connection closed");
          yield* server.disconnected;
          expect(yield* daemon.borrow("one")).toBe("loaded");
          expect(server.requests.filter((r) => r.method === "thread/loaded/list")).toHaveLength(2);
        })
    ));

  test("peer disconnects during unsubscribe free all four slots for fresh residency checks", () =>
    withBorrower(
      (method, count, id) => {
        if (count > 4) return ok(method, count, id);
        return method === "thread/resume" ? "silent" : "disconnect";
      },
      (server, daemon) =>
        Effect.gen(function* () {
          const ids = ["one", "two", "three", "four"];
          for (const id of ids) {
            const result = yield* Effect.result(daemon.borrow(id));
            expect(result._tag === "Failure" && result.failure.message).toContain("no answer");
            yield* server.disconnected;
          }
          expect(server.requests.filter((r) => r.method === "thread/unsubscribe")).toEqual(
            ids.map((threadId) => ({ method: "thread/unsubscribe", params: { threadId } }))
          );
          // The server can observe its own close before the client's onclose runs.
          for (let i = 0; i < 100 && ids.some((id) => daemon.blocked?.(id)); i++)
            yield* Effect.sleep("5 millis");
          expect(yield* daemon.borrow("five")).toBe("loaded");
          expect(yield* daemon.borrow("one")).toBe("loaded");
          for (const id of ids) expect(daemon.blocked?.(id)).toBeUndefined();
          expect(server.requests.filter((r) => r.method === "thread/loaded/list")).toHaveLength(6);
          expect(server.requests.filter((r) => r.method === "thread/resume")).toMatchObject(
            [...ids, "five", "one"].map((threadId) => ({ params: { threadId } }))
          );
        })
    ));

  test("home drain outlives an interrupted caller through late resume and unsubscribe", async () => {
    let current = true;
    const { gate, events } = enrolledHome({ current: () => current });
    const sent = Promise.withResolvers<void>();
    const handback = Promise.withResolvers<void>();
    const server = standIn((method) => {
      if (method === "thread/resume") sent.resolve();
      if (method === "thread/unsubscribe") handback.resolve();
      return "silent";
    });
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const daemon = daemonBorrower({
              home,
              socket: server.socket,
              scope: yield* Effect.scope,
              start: notStarted,
              gate,
            });
            const caller = yield* Effect.forkChild(daemon.borrow("t-1"));
            yield* Effect.promise(() => sent.promise);
            yield* Fiber.interrupt(caller);
            expect(Exit.hasInterrupts(yield* Fiber.await(caller))).toBe(true);
            current = false;
            yield* gate.admission.close;
            const drain = yield* Effect.forkChild(gate.admission.drained, {
              startImmediately: true,
            });
            expect((yield* Effect.result(daemon.borrow("t-2")))._tag).toBe("Failure");
            expect(drain.pollUnsafe()).toBeUndefined();
            server.late[0]!();
            yield* Effect.promise(() => handback.promise);
            yield* Effect.yieldNow;
            expect(drain.pollUnsafe()).toBeUndefined();
            expect(events).toEqual(["enter"]);
            server.late[1]!();
            expect(yield* Fiber.join(drain)).toEqual({ adds: 0, removals: 0, resumes: 0 });
            expect(events).toEqual(["enter", cleanHome]);
            current = true;
            expect((yield* Effect.result(daemon.borrow("t-2")))._tag).toBe("Failure");
            expect(events).toHaveLength(2);
            yield* server.disconnected;
            expect(server.requests.map((r) => r.method)).toEqual([
              "initialize",
              "initialized",
              "thread/loaded/list",
              "thread/resume",
              "thread/unsubscribe",
            ]);
          }).pipe(Effect.timeout("4 seconds"))
        )
      );
    } finally {
      await server.stop();
    }
  });

  test("an enrolled home retains a confirmed resume with unconfirmed handback", async () => {
    const { gate, events } = enrolledHome();
    const server = standIn((method) =>
      method === "thread/unsubscribe" ? "disconnect" : ok(method)
    );
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const daemon = daemonBorrower({
              home,
              socket: server.socket,
              scope: yield* Effect.scope,
              start: notStarted,
              gate,
            });
            expect(yield* daemon.borrow("t-1")).toBe("loaded");
            expect(events).toEqual(["enter", { ...cleanHome, resumes: 1 }]);
          })
        )
      );
    } finally {
      await server.stop();
    }
  });

  test("an enrolled home never starts a missing daemon", async () => {
    const { gate, events } = enrolledHome();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const daemon = daemonBorrower({
            home,
            socket: socketPath(),
            scope: yield* Effect.scope,
            start: Effect.die("unexpected daemon start"),
            gate,
          });
          const result = yield* Effect.result(daemon.borrow("t-1"));
          expect(result._tag === "Failure" && result.failure.method).toBe("connect");
          expect(events).toEqual(["enter", cleanHome]);
        })
      )
    );
  });

  test("provider release with a sent resume records uncertainty through shutdown", async () => {
    const gate = makeAdmission();
    const sent = Promise.withResolvers<void>();
    const server = standIn((method) => {
      if (method === "thread/resume") sent.resolve();
      return "silent";
    });
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const scope = Scope.makeUnsafe();
          const daemon = daemonBorrower({
            home,
            socket: server.socket,
            scope,
            start: notStarted,
            gate,
          });
          const caller = yield* Effect.forkChild(daemon.borrow("t-1"));
          yield* Effect.promise(() => sent.promise);
          yield* releaseHome(scope, gate.admission);
          yield* Fiber.await(caller);
          yield* server.disconnected;
          expect(yield* gate.admission.drained).toEqual({ adds: 0, removals: 0, resumes: 1 });
        }).pipe(Effect.timeout("4 seconds"))
      );
    } finally {
      await server.stop();
    }
  });

  test("a peer disconnect leaves an unknown resume even after the retry slot is free", async () => {
    const gate = makeAdmission();
    const server = standIn(() => "disconnect");
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const daemon = daemonBorrower({
              home,
              socket: server.socket,
              scope: yield* Effect.scope,
              start: notStarted,
              gate,
            });
            expect((yield* Effect.result(daemon.borrow("t-1")))._tag).toBe("Failure");
            yield* server.disconnected;
            expect(daemon.blocked?.("t-1")).toBeUndefined();
            yield* gate.admission.close;
            expect(yield* gate.admission.drained).toEqual({ adds: 0, removals: 0, resumes: 1 });
          })
        )
      );
    } finally {
      await server.stop();
    }
  });

  const station = (allow = () => true, retire: Effect.Effect<void> = Effect.void) => {
    const store: OrdinaryStore = {
      kind: "ordinary",
      installation: "fixture",
      identity: "test",
      defaultHome: home,
      current: (path) => path === home,
      verifyHelper: () => true,
      shared: () => {
        throw new Error("unexpected helper");
      },
      exclusive: Effect.die("unexpected exclusive open"),
    };
    const events: string[] = [];
    const deadlines: bigint[] = [];
    const issue: DaemonIssue = (action, deadline, original, thread) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          expect(original).toBe(store);
          expect(thread).toBe("t-1");
          const key = action + "-" + deadlines.push(deadline);
          events.push("open " + key);
          return key;
        }),
        (key) =>
          Effect.andThen(
            Effect.sync(() => {
              events.push("close " + key);
            }),
            retire
          )
      ).pipe(
        Effect.map((key) => () => {
          events.push("admit " + key);
          return allow();
        })
      );
    return { gate: makeAdmission(undefined, undefined, store), issue, events, deadlines };
  };

  test("station issue retires at send and a slow retirement cannot delay late handback", () => {
    const sent = Deferred.makeUnsafe<void>();
    const released = Deferred.makeUnsafe<void>();
    const settle = Deferred.makeUnsafe<void>();
    const unsubscribe = Deferred.makeUnsafe<void>();
    const { gate, issue, events } = station(
      () => true,
      Effect.andThen(
        Deferred.succeed(released, undefined),
        Deferred.await(settle).pipe(Effect.timeout("3 seconds"), Effect.orDie)
      )
    );
    let current = true;
    return withBorrower(
      (method) => {
        queueMicrotask(() =>
          Deferred.doneUnsafe(method === "thread/resume" ? sent : unsubscribe, Effect.void)
        );
        return "silent";
      },
      (server, daemon) =>
        Effect.gen(function* () {
          const caller = yield* daemon.borrow("t-1", issue).pipe(
            Effect.provideService(CodexRouteCurrent, () => current),
            Effect.forkChild
          );
          yield* Deferred.await(sent);
          yield* Deferred.await(released);
          expect(events).toEqual(["open resume-1", "admit resume-1", "close resume-1"]);
          current = false;
          yield* Fiber.interrupt(caller);
          expect(yield* daemon.borrow("t-1", issue)).toBe("pending");
          server.late[0]!();
          yield* Deferred.await(unsubscribe);
          expect(daemon.blocked?.("t-1")).toBe("pending");
          server.late[1]!();
          yield* Deferred.succeed(settle, undefined);
          yield* server.disconnected;
          expect(
            server.requests.filter((r) => r.method.startsWith("thread/")).map((r) => r.method)
          ).toEqual(["thread/loaded/list", "thread/resume", "thread/unsubscribe"]);
          expect(daemon.blocked?.("t-1")).toBeUndefined();
          expect(events).toHaveLength(3);
        }).pipe(Effect.timeout("2 seconds"), Effect.orDie),
      3000,
      3000,
      gate
    );
  });

  test.each(["missing", "revoked", "expired", "interrupted"] as const)(
    "station issue prevents a resume after disarm (%s)",
    (mode) => {
      const { gate, issue, events } = station();
      let current = true;
      let now = 0n;
      const opened = Deferred.makeUnsafe<void>();
      const grant: DaemonIssue = (...args) =>
        issue(...args).pipe(
          Effect.tap(() => {
            if (mode === "revoked") current = false;
            if (mode === "expired") now = args[1];
            if (mode === "interrupted")
              return Effect.andThen(Deferred.succeed(opened, undefined), Effect.never);
            return Effect.void;
          })
        );
      return withBorrower(
        ok,
        (server, daemon) =>
          Effect.gen(function* () {
            const caller = yield* daemon.borrow("t-1", mode === "missing" ? undefined : grant).pipe(
              Effect.provideService(CodexRouteCurrent, () => current),
              Effect.provideService(
                Clock.Clock,
                manualClock(yield* Clock.Clock, () => now)
              ),
              Effect.forkChild
            );
            if (mode === "interrupted") {
              yield* Deferred.await(opened);
              yield* Fiber.interrupt(caller);
            }
            expect(Exit.isFailure(yield* Fiber.await(caller))).toBe(true);
            yield* server.disconnected;
            expect(events).toEqual(mode === "missing" ? [] : ["open resume-1", "close resume-1"]);
            expect(
              server.requests.filter((r) => r.method.startsWith("thread/")).map((r) => r.method)
            ).toEqual(["thread/loaded/list"]);
            expect(daemon.blocked?.("t-1")).toBeUndefined();
          }).pipe(Effect.timeout("2 seconds"), Effect.orDie),
        3000,
        3000,
        gate
      );
    }
  );

  test("interrupting the caller after resume leaves the borrower to hand back a late load", () => {
    const sent = Promise.withResolvers<void>();
    return withBorrower(
      (method, count, threadId) => {
        if (method !== "thread/resume") return ok(method, count, threadId);
        sent.resolve();
        return "silent";
      },
      (server, daemon) =>
        Effect.gen(function* () {
          const caller = yield* Effect.forkChild(daemon.borrow("late"));
          yield* Effect.promise(() => sent.promise).pipe(Effect.timeout("2 seconds"), Effect.orDie);
          yield* Fiber.interrupt(caller);
          expect(Exit.hasInterrupts(yield* Fiber.await(caller))).toBe(true);
          expect(yield* daemon.borrow("late")).toBe("pending");
          server.late[0]!();
          yield* server.disconnected;
          expect(server.requests.filter((r) => r.method.startsWith("thread/"))).toMatchObject([
            { method: "thread/loaded/list" },
            { method: "thread/resume", params: { threadId: "late" } },
            { method: "thread/unsubscribe", params: { threadId: "late" } },
          ]);
          expect(daemon.blocked?.("late")).toBeUndefined();
        }),
      3000,
      3000
    );
  });

  test.each(["socket is closing", "thread t-1 already has an active writer"])(
    "a partial resume write cannot establish a daemon refusal (%s)",
    async (message) => {
      const { gate, issue, events } = station();
      // Exercise a genuine closing refusal first in the second case. Its
      // answer must not authorize classifying a failed write on the retry.
      const retry = message.includes("active writer");
      const send = WebSocket.prototype.send;
      let writes = 0;
      const spy = spyOn(WebSocket.prototype, "send").mockImplementation(function (
        this: WebSocket,
        data
      ) {
        const result = send.call(this, data);
        if (
          typeof data === "string" &&
          JSON.parse(data).method === "thread/resume" &&
          ++writes === (retry ? 2 : 1)
        )
          throw new Error(message);
        return result;
      });
      try {
        await withBorrower(
          (_, count) => (retry && count === 1 ? refuse("thread t-1 is closing") : "silent"),
          (server, daemon) =>
            Effect.gen(function* () {
              const result = yield* Effect.result(daemon.borrow("t-1", issue));
              expect(result._tag === "Failure" && result.failure.method).toBe("thread/resume");
              expect(result._tag === "Failure" && result.failure.message).toContain(message);
              yield* server.disconnected;
              const keys = retry ? ["resume-1", "resume-2"] : ["resume-1"];
              expect(events).toEqual(
                keys.flatMap((key) => ["open " + key, "admit " + key, "close " + key])
              );
              expect(
                server.requests.filter((r) => r.method.startsWith("thread/")).map((r) => r.method)
              ).toEqual(keys.flatMap(() => ["thread/loaded/list", "thread/resume"]));
              yield* gate.admission.close;
              expect((yield* gate.admission.drained).resumes).toBe(1);
            }),
          3000,
          3000,
          gate
        );
      } finally {
        spy.mockRestore();
      }
    }
  );

  test("a late refusal releases the reservation without a second resume", () =>
    withBorrower(
      () => "silent",
      (server, daemon) =>
        Effect.gen(function* () {
          expect((yield* Effect.result(daemon.borrow("late")))._tag).toBe("Failure");
          server.late[0]?.(refuse("thread late is closing"));
          yield* server.disconnected;
          expect(daemon.blocked?.("late")).toBeUndefined();
          expect(
            server.requests.map((r) => r.method).filter((m) => m.startsWith("thread/"))
          ).toEqual(["thread/loaded/list", "thread/resume"]);
        })
    ));

  test("a thread another process holds is left to it", async () => {
    const daemon = standIn(() => refuse("thread t-1 already has an active writer"));
    const result = await borrow(daemon.socket);
    expect(result._tag === "Success" && result.success).toBe("held");
    expect(daemon.requests.map((r) => r.method)).not.toContain("thread/unsubscribe");
    daemon.stop();
  });

  test("a closing refusal followed by residency skips the second resume", async () => {
    const server = standIn(
      () => refuse("thread t-1 is closing"),
      socketPath(),
      (n) => ({ data: n === 1 ? [] : ["t-1"] })
    );
    try {
      const result = await borrow(server.socket);
      expect(result._tag === "Success" && result.success).toBe("resident");
      expect(
        server.requests.filter((r) => r.method.startsWith("thread/")).map((r) => r.method)
      ).toEqual(["thread/loaded/list", "thread/resume", "thread/loaded/list"]);
    } finally {
      server.stop();
    }
  });

  test("a thread being released is asked for once more, a second later", async () => {
    const closing = refuse("thread t-1 is closing; retry thread/resume after the thread is closed");
    const daemon = standIn((method, count) =>
      method === "thread/resume" && count === 1 ? closing : ok(method)
    );
    const started = Date.now();
    const result = await borrow(daemon.socket);
    expect(result._tag === "Success" && result.success).toBe("loaded");
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
    expect(daemon.requests.filter((r) => r.method === "thread/resume").length).toBe(2);
    daemon.stop();

    const still = standIn(() => closing);
    const again = await borrow(still.socket);
    expect(again._tag === "Failure" && again.failure.message).toContain("is closing");
    still.stop();
  });

  test("any other refusal fails with Codex's message", async () => {
    const daemon = standIn(() => refuse("no rollout found for thread id t-1"));
    const result = await borrow(daemon.socket);
    expect(result._tag === "Failure" && result.failure.message).toContain("no rollout found");
    daemon.stop();
  });

  test("a missing daemon is started, then borrowed; one that won't start fails the borrow", async () => {
    const socket = socketPath();
    let starts = 0;
    let daemon: ReturnType<typeof standIn> | undefined;
    const start = Effect.sync(() => {
      starts += 1;
      daemon = standIn(ok, socket);
    });
    const result = await borrow(socket, start);
    expect(result._tag === "Success" && result.success).toBe("loaded");
    expect(starts).toBe(1);
    daemon?.stop();

    const failing = await borrow(
      socketPath(),
      Effect.fail(
        new CodexError({
          method: "app-server daemon start",
          message: "exited with 1: no managed package",
        })
      )
    );
    expect(failing._tag === "Failure" && failing.failure.message).toContain("no managed package");
  });

  test("a daemon that refuses the connection isn't started again", async () => {
    const socket = socketPath();
    const server = Bun.serve({
      unix: socket,
      fetch: () => new Response("upgrade refused", { status: 400 }),
    });
    let starts = 0;
    const result = await borrow(
      socket,
      Effect.sync(() => {
        starts += 1;
      })
    );
    expect(result._tag === "Failure" && result.failure.message).toBe(
      "the daemon refused the connection"
    );
    expect(starts).toBe(0);
    server.stop(true);
  });

  test("a start and the load after it share one deadline", async () => {
    const socket = socketPath();
    let daemon: ReturnType<typeof standIn> | undefined;
    const slowStart = Effect.andThen(
      Effect.sleep(Duration.millis(400)),
      Effect.sync(() => {
        daemon = standIn(() => "silent", socket);
      })
    );
    const started = Date.now();
    const result = await borrow(socket, slowStart, Duration.millis(300), Duration.millis(300));
    // 300 + 300 ms, not the start's 400 plus another 300.
    expect(Date.now() - started).toBeLessThan(680);
    expect(result._tag === "Failure" && result.failure.message).toContain("no answer within 600");
    daemon?.stop();
  });

  test("an unsubscribe that isn't answered doesn't fail the load", async () => {
    const daemon = standIn((method) => (method === "thread/unsubscribe" ? "silent" : ok(method)));
    const result = await borrow(daemon.socket);
    expect(result._tag === "Success" && result.success).toBe("loaded");
    daemon.stop();
  });

  test("a daemon that never answers is cut off at the deadline", async () => {
    const daemon = standIn(() => "silent");
    const started = Date.now();
    const result = await borrow(daemon.socket, notStarted, Duration.millis(300));
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result._tag === "Failure" && result.failure.message).toContain("no answer within");
    daemon.stop();
  });

  /** A stand-in `codex` that records its arguments, then behaves as `mode` says. */
  const fakeCli = (mode: "starts" | "fails" | "hangs") => {
    const dir = tempDir();
    const bin = join(dir, "codex");
    const log = join(dir, "args");
    writeFileSync(
      bin,
      `#!${process.execPath}
await Bun.write(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));
if (${JSON.stringify(mode)} === "fails") { console.error("error: no managed daemon package is installed"); process.exit(3); }
if (${JSON.stringify(mode)} === "hangs") await Bun.sleep(60_000);
`
    );
    chmodSync(bin, 0o755);
    return { bin, args: () => JSON.parse(readFileSync(log, "utf8")) as Array<string> };
  };

  test.each(["before", "after"] as const)(
    "station issue closes when interrupted %s daemon spawn",
    (when) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const cli = fakeCli("hangs");
            const edge = yield* Deferred.make<void>();
            const signal = Deferred.succeed(edge, undefined).pipe(Effect.asVoid);
            const { gate, issue, events } = station(
              () => true,
              when === "after" ? signal : Effect.void
            );
            const daemon = daemonBorrower({
              home,
              socket: socketPath(),
              gate,
              scope: yield* Effect.scope,
              start: (permit) =>
                startDaemon(
                  cli.bin,
                  home,
                  undefined,
                  gate,
                  when === "before"
                    ? permit.pipe(Effect.tap(() => Effect.andThen(signal, Effect.never)))
                    : permit
                ),
            });
            const caller = yield* Effect.forkChild(daemon.borrow("t-1", issue));
            yield* Deferred.await(edge).pipe(Effect.timeout("2 seconds"), Effect.orDie);
            yield* Fiber.interrupt(caller);
            expect(Exit.hasInterrupts(yield* Fiber.await(caller))).toBe(true);
            expect(events).toEqual(
              when === "before"
                ? ["open start-1", "close start-1"]
                : ["open start-1", "admit start-1", "close start-1"]
            );
            if (when === "before") expect(existsSync(join(dirname(cli.bin), "args"))).toBe(false);
          })
        )
      )
  );

  test.each(["missing", "denied", "closing"] as const)(
    "station issue separates start, resume and closing retry (%s)",
    async (mode) => {
      const cli = fakeCli("starts");
      let attempts = 0;
      let now = 0n;
      const { gate, issue, events, deadlines } = station(
        () => mode === "closing" && ++attempts < 3
      );
      const socket = socketPath();
      let server: ReturnType<typeof standIn> | undefined;
      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const daemon = daemonBorrower({
                home,
                socket,
                gate,
                scope: yield* Effect.scope,
                timeout: Duration.seconds(3),
                startTimeout: Duration.seconds(2),
                start: (permission) =>
                  startDaemon(cli.bin, home, undefined, gate, permission).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        now += 100_000_000n;
                        server = standIn(() => {
                          now += 100_000_000n;
                          return refuse("thread is closing");
                        }, socket);
                      })
                    )
                  ),
              });
              const result = yield* daemon
                .borrow("t-1", mode === "missing" ? undefined : issue)
                .pipe(
                  Effect.provideService(
                    Clock.Clock,
                    manualClock(yield* Clock.Clock, () => now)
                  ),
                  Effect.result
                );
              expect(result._tag === "Failure" && result.failure.method).toBe("admission");
            })
          )
        );
        const keys =
          mode === "missing"
            ? []
            : mode === "denied"
              ? ["start-1"]
              : ["start-1", "resume-2", "resume-3"];
        expect(events).toEqual(
          keys.flatMap((key) => ["open " + key, "admit " + key, "close " + key])
        );
        if (mode !== "closing") {
          expect(existsSync(join(dirname(cli.bin), "args"))).toBe(false);
          return;
        }
        expect(cli.args()).toEqual(["app-server", "daemon", "start"]);
        expect(deadlines).toEqual([5_000_000_000n, 3_100_000_000n, 3_100_000_000n]);
        expect(
          server?.requests.filter((r) => r.method.startsWith("thread/")).map((r) => r.method)
        ).toEqual(["thread/loaded/list", "thread/resume", "thread/loaded/list"]);
      } finally {
        await server?.stop();
      }
    }
  );

  test("home close after admission prevents the missing daemon from starting", async () => {
    const cli = fakeCli("starts");
    const gate = makeAdmission();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const daemon = daemonBorrower({
            home,
            socket: socketPath(),
            scope: yield* Effect.scope,
            gate,
            start: Effect.andThen(
              gate.admission.close,
              startDaemon(cli.bin, home, undefined, gate)
            ),
          });
          const result = yield* Effect.result(daemon.borrow("t-1"));
          expect(result._tag === "Failure" && result.failure.method).toBe("admission");
          expect(gate.admission.isDrained()).toBe(true);
          expect(existsSync(join(dirname(cli.bin), "args"))).toBe(false);
        })
      )
    );
  });

  test("starting the daemon runs the CLI's daemon start, and reports why it failed", async () => {
    const starts = fakeCli("starts");
    expect((await Effect.runPromise(Effect.result(startDaemon(starts.bin, home))))._tag).toBe(
      "Success"
    );
    expect(starts.args()).toEqual(["app-server", "daemon", "start"]);

    const fails = await Effect.runPromise(Effect.result(startDaemon(fakeCli("fails").bin, home)));
    expect(fails._tag === "Failure" && fails.failure.message).toContain(
      "exited with 3: error: no managed daemon package"
    );

    const started = Date.now();
    const hangs = await Effect.runPromise(
      Effect.result(startDaemon(fakeCli("hangs").bin, home, Duration.millis(300)))
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(hangs._tag === "Failure" && hangs.failure.message).toContain("no answer within");
  });
});

describe("one address at a time", () => {
  /** Starts a nudge for `address` that holds its batch until `release` completes. */
  const heldDelivery = (bus: BusFixture["Service"], address: string) =>
    Effect.gen(function* () {
      const holding = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(
        bus.deliver(address, () =>
          Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(release)))
        )
      );
      yield* Deferred.await(holding);
      return { fiber, release };
    });

  test("a read during a nudge waits for it, and the nudge marks nothing read", () =>
    Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          yield* bus.join({
            address: "claude/b",
            runtime: "claude",
            session: sid("claude/b"),
            cwd: process.cwd(),
          });
          yield* bus.join({
            address: "codex/a",
            runtime: "codex",
            session: sid("codex/a"),
            cwd: process.cwd(),
          });
          yield* bus.publish({
            from: "claude/b",
            session: sid("claude/b"),
            to: ["codex/a"],
            body: "once",
          });
          const { fiber, release } = yield* heldDelivery(bus, "codex/a");
          const read = yield* Effect.forkChild(takeMail(bus, "codex/a", sid("codex/a")));
          yield* Effect.promise(() => Bun.sleep(20));
          expect(read.pollUnsafe()).toBeUndefined();
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(fiber);
          expect(bodies(yield* Fiber.join(read))).toEqual(["once"]);
        }),
        jsonl().layer
      )
    ));

  test("with nothing for the subscriber, a nudge makes no acknowledgement", () =>
    Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          const ledger = yield* Ledger;
          yield* bus.join({
            address: "codex/a",
            runtime: "codex",
            session: sid("codex/a"),
            cwd: process.cwd(),
            topics: ["t"],
          });
          // A presence, its own send (even to its topic), and mail for someone else.
          yield* bus.join({
            address: "claude/b",
            runtime: "claude",
            session: sid("claude/b"),
            cwd: process.cwd(),
          });
          yield* bus.publish({ from: "codex/a", session: sid("codex/a"), to: ["#t"], body: "own" });
          yield* bus.publish({
            from: "claude/b",
            session: sid("claude/b"),
            to: ["claude/c"],
            body: "elsewhere",
          });
          let nudged = 0;
          const nudge = () =>
            Effect.sync(() => {
              nudged += 1;
            });
          const emptyHead = yield* ledger.end;
          const emptyPosition = yield* mailboxPosition("codex/a");
          yield* bus.deliver("codex/a", nudge);
          expect(nudged).toBe(0);
          expect(yield* ledger.end).toBe(emptyHead);
          expect(yield* mailboxPosition("codex/a")).toEqual(emptyPosition);

          yield* bus.publish({
            from: "claude/b",
            session: sid("claude/b"),
            to: ["#t"],
            body: "topic",
          });
          const before = yield* mailboxPosition("codex/a");
          yield* bus.deliver("codex/a", nudge);
          expect(nudged).toBe(1);
          expect(yield* mailboxPosition("codex/a")).toEqual(before);
          expect(bodies(yield* takeMail(bus, "codex/a", sid("codex/a")))).toEqual(["topic"]);
        }),
        jsonl().layer
      )
    ));

  test("a replay waits for a nudge in progress, then rewinds past mail already read", () =>
    Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          yield* bus.join({
            address: "claude/b",
            runtime: "claude",
            session: sid("claude/b"),
            cwd: process.cwd(),
          });
          yield* bus.join({
            address: "codex/a",
            runtime: "codex",
            session: sid("codex/a"),
            cwd: process.cwd(),
          });
          const send = (body: string) =>
            bus.publish({ from: "claude/b", session: sid("claude/b"), to: ["codex/a"], body });
          yield* send("earlier");
          expect(bodies(yield* takeMail(bus, "codex/a", sid("codex/a")))).toEqual(["earlier"]);
          yield* send("again");
          const { fiber, release } = yield* heldDelivery(bus, "codex/a");
          const rejoin = yield* Effect.forkChild(
            bus.join({
              address: "codex/a",
              runtime: "codex",
              session: sid("codex/a"),
              cwd: process.cwd(),
              replay: true,
            })
          );
          yield* Effect.promise(() => Bun.sleep(20));
          expect(rejoin.pollUnsafe()).toBeUndefined();
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(fiber);
          yield* Fiber.join(rejoin);
          expect(bodies(yield* takeMail(bus, "codex/a", sid("codex/a")))).toEqual([
            "earlier",
            "again",
          ]);
        }),
        jsonl().layer
      )
    ));

  test("a nudge for a peer that has left does nothing; a holding without a ledger position fails", () => {
    const store = jsonl();
    return Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          const ledger = yield* Ledger;
          let nudged = 0;
          const nudge = () =>
            Effect.sync(() => {
              nudged += 1;
            });
          yield* bus.join({
            address: "claude/b",
            runtime: "claude",
            session: sid("claude/b"),
            cwd: process.cwd(),
          });
          yield* bus.join({
            address: "codex/gone",
            runtime: "codex",
            session: sid("codex/gone"),
            cwd: process.cwd(),
          });
          // An earlier serve recorded only presence; cutover has not established its position.
          yield* ledger.append(
            new Message({
              id: Bun.randomUUIDv7(),
              ts: new Date().toISOString(),
              from: "codex/lost",
              to: ["*"],
              kind: "presence",
              body: "codex/lost joined",
              presence: new Presence({
                runtime: "codex",
                status: "joined",
                topics: [],
                session: sid("codex/lost"),
                installation: "test-installation",
              }),
            })
          );
          yield* bus.publish({
            from: "claude/b",
            session: sid("claude/b"),
            to: ["codex/gone", "codex/lost"],
            body: "hi",
          });
          yield* bus.leave("codex/gone", sid("codex/gone"));
          yield* bus.deliver("codex/gone", nudge);

          const lost = yield* Effect.flip(bus.deliver("codex/lost", nudge));
          expect([lost._tag, nudged]).toEqual(["NotJoined", 0]);
        }),
        store.layer
      )
    );
  });
});

describe("one session per address", () => {
  const cwd = process.cwd();
  const run = <A, E>(effect: Effect.Effect<A, E, BusFixture | Ledger>) =>
    Effect.runPromise(Effect.provide(effect, jsonl().layer));

  /**
   * Runs `refused` and checks it failed with `tag` without touching the
   * ledger, anyone's presence, or `address`'s cursor.
   */
  const unchanged = <E extends { readonly _tag: string; readonly message: string }>(
    address: string,
    refused: Effect.Effect<unknown, E, never>,
    tag = "NotOwner"
  ) =>
    Effect.gen(function* () {
      const bus = yield* BusFixture;
      const ledger = yield* Ledger;
      const snapshot = Effect.all({
        end: ledger.end,
        peers: bus.peers,
        cursor: mailboxPosition(address),
      });
      const before = yield* snapshot;
      const error = yield* Effect.flip(refused);
      expect(error._tag).toBe(tag);
      expect(yield* snapshot).toEqual(before);
      return error;
    });

  /**
   * Holds `address`'s delivery lock until `release` completes, with a
   * delivery of a message sent to it for the purpose.
   */
  const holdLock = (bus: BusFixture["Service"], address: string) =>
    Effect.gen(function* () {
      yield* bus.join({ address: "claude/sender", runtime: "claude", session: "sender", cwd });
      yield* bus.publish({ from: "claude/sender", session: "sender", to: [address], body: "held" });
      const holding = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(
        bus.deliver(address, () =>
          Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(release)))
        )
      );
      yield* Deferred.await(holding);
      return { fiber, release };
    });

  /** A join or leave written without an owner, as a bus from before owners wrote them. */
  const ownerless = (address: string, presence: Partial<Presence> = {}) =>
    Effect.gen(function* () {
      const message = new Message({
        id: Bun.randomUUIDv7(),
        ts: new Date().toISOString(),
        from: address,
        to: ["*"],
        kind: "presence",
        body: `${address} ${presence.status ?? "joined"}`,
        origin: new Origin({ host: hostname(), cwd }),
        presence: new Presence({ runtime: "claude", status: "joined", topics: [], ...presence }),
      });
      yield* (yield* Ledger).append(message);
      return message.id;
    });

  test("a second session can't join, read, wait on or send as an address another holds", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        yield* bus.join({
          address: "claude/site",
          runtime: "claude",
          session: "s1",
          cwd,
          note: "story",
        });
        yield* bus.join({ address: "codex/director", runtime: "codex", session: "t-dir", cwd });
        yield* bus.publish({
          from: "codex/director",
          session: "t-dir",
          to: ["claude/site"],
          body: "reply",
        });

        const joining = yield* unchanged(
          "claude/site",
          bus.join({ address: "claude/site", runtime: "claude", session: "s2", cwd })
        );
        expect(joining.message).toContain('note "story"');
        expect(joining.message).toContain("join one specific to this session");
        yield* unchanged("claude/site", takeMail(bus, "claude/site", "s2"));
        yield* unchanged(
          "claude/site",
          Effect.map(
            makeMailboxReader(bus.mailbox).wait({
              address: "claude/site",
              session: "s2",
              timeoutSeconds: 0.2,
            }),
            ({ messages }) => messages
          )
        );
        yield* unchanged(
          "claude/site",
          bus.publish({ from: "claude/site", session: "s2", to: ["codex/director"], body: "x" })
        );
        yield* unchanged("claude/site", bus.leave("claude/site", "s2"));
        // The same id under another runtime is another session.
        yield* unchanged(
          "claude/site",
          bus.join({ address: "claude/site", runtime: "codex", session: "s1", cwd })
        );

        expect(bodies(yield* takeMail(bus, "claude/site", "s1"))).toEqual(["reply"]);
      })
    ));

  test("calls without a usable session id are refused", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        for (const session of [
          undefined,
          "",
          "  ",
          "${CLAUDE_CODE_SESSION_ID}",
          "$CODEX_THREAD_ID",
        ]) {
          const error = yield* unchanged(
            "claude/a",
            bus.join({ address: "claude/a", runtime: "claude", session, cwd })
          );
          expect(error.message).toContain("CLAUDE_CODE_SESSION_ID");
        }
        yield* bus.join({ address: "claude/a", runtime: "claude", session: "s1", cwd });
        yield* unchanged("claude/a", takeMail(bus, "claude/a", undefined));
        yield* unchanged(
          "claude/a",
          bus.publish({ from: "claude/a", session: "", to: ["*"], body: "x" })
        );
        // A Codex thread is woken at its own id, so it can't name another.
        yield* unchanged(
          "codex/a",
          bus.join({
            address: "codex/a",
            runtime: "codex",
            session: "t-1",
            codexThreadId: "t-2",
            cwd,
          })
        );
      })
    ));

  test("the CLI presents the runtime's own id, never another runtime's", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const select = (
          runtime: Parameters<typeof sessionFor>[0],
          explicit: string | undefined,
          env: Record<string, string>
        ) =>
          sessionFor(runtime, explicit).pipe(
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)))
          );
        const claudeShell = { CLAUDE_CODE_SESSION_ID: "claude-id" };
        // A Codex process started from a Claude shell inherits the Claude id.
        const inherited = { ...claudeShell, CODEX_THREAD_ID: "codex-id" };
        expect(yield* select("claude", undefined, claudeShell)).toBe("claude-id");
        expect(yield* select("codex", undefined, inherited)).toBe("codex-id");
        expect(yield* select("codex", "given", inherited)).toBe("given");
        const missing = yield* Effect.flip(select("codex", undefined, claudeShell));
        expect(missing._tag).toBe("BusCallError");
        const placeholder = { AGENT_BUS_SESSION: "${AGENT_BUS_SESSION}" };
        const other = yield* Effect.flip(select("other", undefined, placeholder));
        expect(other._tag).toBe("BusCallError");
        expect(other.message).toBe(
          "No usable session id for runtime other: pass --session, or run where $AGENT_BUS_SESSION is set."
        );
      })
    ));

  test("a CLI refusal prints its message alone and exits 1", () => {
    // An empty session is refused before any call, so no bus or bus directory is reached.
    const cli = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "../apps/agent-bus/src/bin.ts"),
        "join",
        "--address",
        "claude/a",
      ].concat(["--runtime", "claude", "--session", ""]),
      {
        env: { ...process.env, AGENT_BUS_PORT: "9", AGENT_BUS_DIR: join(tmpdir(), "no-agent-bus") },
      }
    );
    expect([cli.exitCode, cli.stderr.toString().trim()]).toEqual([
      1,
      "--session is empty or an unexpanded placeholder.",
    ]);
  });

  const serve = async (dir: string) => {
    const supervisor = spawnSupervised(
      [process.execPath, join(import.meta.dir, "../apps/agent-bus/src/bin.ts"), "serve"],
      {
        env: { ...process.env, AGENT_BUS_PORT: "9", AGENT_BUS_DIR: dir },
        stderr: "pipe",
      }
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const output = Promise.all([
        supervisor.exited,
        new Response(supervisor.stdout).text(),
        new Response(supervisor.stderr).text(),
      ]);
      return await Promise.race([
        output,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("serve did not exit within 10000ms")), 10_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (supervisor.exitCode === null && supervisor.signalCode === null)
        supervisor.kill("SIGTERM");
      await supervisor.exited;
    }
  };

  test("serve won't start without a Fluree ledger in config.json", async () => {
    const dirs: string[] = [];
    try {
      const missing = tempDir();
      dirs.push(missing);
      const empty = tempDir();
      dirs.push(empty);
      writeFileSync(join(empty, "config.json"), "{}");
      for (const dir of dirs) {
        expect(await serve(dir)).toEqual([
          1,
          "",
          `${join(dir, "config.json")} has no Fluree ledger. Give it a "fluree" entry, as the installer writes: { "fluree": { "url": "http://127.0.0.1:8095", "ledger": "agent-bus:main" } }\n`,
        ]);
      }
    } finally {
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("the owner reconnects and rejoins with its mail; a left address is free, without it", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        const send = (body: string) =>
          bus.publish({ from: "claude/b", session: "sb", to: ["claude/a"], body });
        yield* bus.join({ address: "claude/a", runtime: "claude", session: "s1", cwd });
        yield* bus.join({ address: "claude/b", runtime: "claude", session: "sb", cwd });
        yield* send("kept");
        yield* bus.join({ address: "claude/a", runtime: "claude", session: "s1", cwd });
        expect(bodies(yield* takeMail(bus, "claude/a", "s1"))).toEqual(["kept"]);

        yield* send("while away");
        yield* bus.leave("claude/a", "s1");
        yield* unchanged("claude/a", takeMail(bus, "claude/a", "s1"), "NotJoined");
        yield* bus.join({ address: "claude/a", runtime: "claude", session: "s1", cwd });
        expect(bodies(yield* takeMail(bus, "claude/a", "s1"))).toEqual(["while away"]);

        // Another session on a left address starts at the present.
        yield* send("for s1");
        yield* bus.leave("claude/a", "s1");
        yield* bus.join({ address: "claude/a", runtime: "claude", session: "s2", cwd });
        yield* unchanged("claude/a", takeMail(bus, "claude/a", "s1"));
        expect(yield* takeMail(bus, "claude/a", "s2")).toEqual([]);
      })
    ));

  test("two sessions joining at once: one holds the address", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        const results = yield* Effect.all(
          ["s1", "s2"].map((session) =>
            Effect.result(bus.join({ address: "claude/a", runtime: "claude", session, cwd }))
          ),
          { concurrency: "unbounded" }
        );
        expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
        expect((yield* bus.peers).map((peer) => peer.address)).toEqual(["claude/a"]);
      })
    ));

  test("a rejoin that names no topics keeps them; one that names topics replaces them; a leave clears them", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        const topicsOf = () =>
          Effect.map(
            bus.peers,
            (peers) => peers.find((peer) => peer.address === "claude/a")?.presence.topics
          );
        yield* bus.join({
          address: "claude/a",
          runtime: "claude",
          session: "s1",
          cwd,
          topics: ["x", "y"],
        });
        yield* bus.join({ address: "claude/b", runtime: "claude", session: "sb", cwd });
        yield* bus.join({ address: "claude/a", runtime: "claude", session: "s1", cwd });
        expect(yield* topicsOf()).toEqual(["x", "y"]);
        // Topic mail sent before a rejoin is still the subscriber's to read.
        yield* bus.publish({ from: "claude/b", session: "sb", to: ["#x"], body: "topic" });
        yield* bus.join({
          address: "claude/a",
          runtime: "claude",
          session: "s1",
          cwd,
          replay: false,
        });
        expect(bodies(yield* takeMail(bus, "claude/a", "s1"))).toEqual(["topic"]);
        yield* bus.join({
          address: "claude/a",
          runtime: "claude",
          session: "s1",
          cwd,
          topics: ["y"],
        });
        expect(yield* topicsOf()).toEqual(["y"]);
        yield* bus.leave("claude/a", "s1");
        yield* bus.join({ address: "claude/a", runtime: "claude", session: "s1", cwd });
        expect(yield* topicsOf()).toEqual([]);
      })
    ));

  test("a rejoin while joined continues its run of joins; a replay, a join after a leave or a takeover starts one", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        const join = (session: string, extra: Partial<JoinInput> = {}) =>
          bus.join({ address: "claude/a", runtime: "claude", session, cwd, ...extra });
        const current = () =>
          Effect.map(bus.peers, (peers) => peers.find((peer) => peer.address === "claude/a"));
        yield* join("s1");
        const first = (yield* current())?.joinId;
        expect((yield* current())?.presence.rejoinOf).toBeUndefined();
        yield* join("s1");
        yield* join("s1");
        expect((yield* current())?.presence.rejoinOf).toBe(first);
        yield* join("s1", { replay: true });
        expect((yield* current())?.presence.rejoinOf).toBeUndefined();
        yield* bus.leave("claude/a", "s1");
        yield* join("s1");
        expect((yield* current())?.presence.rejoinOf).toBeUndefined();
        const holder = (yield* current())?.joinId;
        yield* join("s2", { takeover: holder });
        expect((yield* current())?.presence.rejoinOf).toBeUndefined();
      })
    ));

  test("a takeover names the holder's join; unread messages carry over and the old owner is refused", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        yield* bus.join({ address: "claude/a", runtime: "claude", session: "old", cwd });
        yield* bus.join({ address: "claude/b", runtime: "claude", session: "sb", cwd });
        yield* bus.publish({ from: "claude/b", session: "sb", to: ["claude/a"], body: "unread" });
        const [holder] = (yield* bus.peers).filter((peer) => peer.address === "claude/a");
        const joinId = holder?.joinId ?? "";

        yield* unchanged(
          "claude/a",
          bus.join({
            address: "claude/a",
            runtime: "claude",
            session: "new",
            takeover: "stale",
            cwd,
          })
        );
        yield* bus.join({
          address: "claude/a",
          runtime: "claude",
          session: "new",
          takeover: joinId,
          cwd,
        });
        const [current] = (yield* bus.peers).filter((peer) => peer.address === "claude/a");
        expect(current?.presence.takeover).toBe(joinId);

        yield* unchanged("claude/a", takeMail(bus, "claude/a", "old"));
        yield* unchanged(
          "claude/a",
          bus.publish({ from: "claude/a", session: "old", to: ["*"], body: "x" })
        );
        yield* unchanged(
          "claude/a",
          bus.join({ address: "claude/a", runtime: "claude", session: "old", cwd })
        );
        expect(bodies(yield* takeMail(bus, "claude/a", "new"))).toEqual(["unread"]);
      })
    ));

  test("a takeover during the old owner's wait: the wait is refused, the reply goes to the new owner", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        yield* bus.join({ address: "claude/a", runtime: "claude", session: "old", cwd });
        yield* bus.join({ address: "claude/b", runtime: "claude", session: "sb", cwd });
        const waiting = yield* Effect.forkChild(
          Effect.flip(
            Effect.map(
              makeMailboxReader(bus.mailbox).wait({
                address: "claude/a",
                session: "old",
                timeoutSeconds: 10,
              }),
              ({ messages }) => messages
            )
          )
        );
        yield* Effect.sleep("100 millis");
        const refused = yield* Effect.flip(
          bus.join({ address: "claude/a", runtime: "claude", session: "new", cwd })
        );
        expect(refused.message).toContain("a wait open now");

        const [holder] = (yield* bus.peers).filter((peer) => peer.address === "claude/a");
        yield* bus.join({
          address: "claude/a",
          runtime: "claude",
          session: "new",
          takeover: holder?.joinId,
          cwd,
        });
        yield* bus.publish({ from: "claude/b", session: "sb", to: ["claude/a"], body: "reply" });
        expect((yield* Fiber.join(waiting))._tag).toBe("NotOwner");
        expect(bodies(yield* takeMail(bus, "claude/a", "new"))).toEqual(["reply"]);
      })
    ));

  test("a send queued behind a takeover is refused", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        yield* bus.join({ address: "claude/a", runtime: "claude", session: "old", cwd });
        const [holder] = yield* bus.peers;
        const { fiber, release } = yield* holdLock(bus, "claude/a");
        // A slow delivery doesn't hold up the owner's sends.
        yield* bus.publish({ from: "claude/a", session: "old", to: ["*"], body: "prompt" });
        const takeover = yield* Effect.forkChild(
          bus.join({
            address: "claude/a",
            runtime: "claude",
            session: "new",
            takeover: holder?.joinId,
            cwd,
          })
        );
        yield* Effect.sleep("20 millis");
        const send = yield* Effect.forkChild(
          Effect.flip(bus.publish({ from: "claude/a", session: "old", to: ["*"], body: "late" }))
        );
        yield* Effect.sleep("20 millis");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(fiber);
        yield* Fiber.join(takeover);
        expect((yield* Fiber.join(send))._tag).toBe("NotOwner");
        const ledger = yield* Ledger;
        const sent = (yield* ledger.read(0)).entries.map((entry) => entry.message.body);
        expect(sent).not.toContain("late");
      })
    ));

  test("joins and leaves without an owner are ignored, before or after an owned one", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        yield* bus.join({ address: "claude/s", runtime: "claude", session: "ss", cwd });
        const send = (to: string, body: string) =>
          bus.publish({ from: "claude/s", session: "ss", to: [to], body });

        // Owned, then owner-less: the owner keeps the address and its unread mail.
        yield* bus.join({ address: "claude/a", runtime: "claude", session: "sa", cwd });
        yield* send("claude/a", "before");
        yield* ownerless("claude/a");
        yield* ownerless("claude/a", { status: "left" });
        yield* send("claude/a", "after");
        expect(bodies(yield* takeMail(bus, "claude/a", "sa"))).toEqual(["before", "after"]);
        yield* unchanged(
          "claude/a",
          bus.join({ address: "claude/a", runtime: "claude", session: "other", cwd })
        );

        // An owner-less join's id is no takeover of the live owner.
        const unowned = yield* ownerless("claude/a");
        yield* unchanged(
          "claude/a",
          bus.join({
            address: "claude/a",
            runtime: "claude",
            session: "other",
            takeover: unowned,
            cwd,
          })
        );

        yield* send("codex/b", "waiting for b");

        // Owner-less only, joined (even naming a Codex thread) or left: not joined.
        yield* ownerless("codex/b", { runtime: "codex", codexThreadId: "t-b" });
        yield* ownerless("claude/c");
        yield* ownerless("claude/c", { status: "left" });
        const listed = (yield* bus.peers).map((peer) => peer.address);
        expect(listed).not.toContain("codex/b");
        expect(listed).not.toContain("claude/c");
        expect((yield* Effect.flip(takeMail(bus, "codex/b", "t-b")))._tag).toBe("NotJoined");
        // Its first owner starts at the present, not at the owner-less join.
        yield* bus.join({
          address: "codex/b",
          runtime: "codex",
          session: "t-b",
          codexThreadId: "t-b",
          cwd,
        });
        expect(yield* takeMail(bus, "codex/b", "t-b")).toEqual([]);

        // Owner-less, then owned: a plain join, even with a stale takeover, starts at the present.
        const stale = yield* ownerless("claude/d");
        yield* send("claude/d", "sent before the owner joined");
        const joined = yield* bus.join({
          address: "claude/d",
          runtime: "claude",
          session: "sd",
          takeover: stale,
          cwd,
        });
        expect(joined.address).toBe("claude/d");
        yield* send("claude/d", "sent after");
        expect(bodies(yield* takeMail(bus, "claude/d", "sd"))).toEqual(["sent after"]);
        const [holder] = (yield* bus.peers).filter((peer) => peer.address === "claude/d");
        expect(holder?.presence.takeover).toBeUndefined();
      })
    ));

  test("ownership, private wake claims and unread mail survive a restart of the bus", async () => {
    const dir = tempDir();
    const file = join(dir, "ledger.jsonl");
    const layer = () =>
      busOn(layerJsonl(file).pipe(Layer.provide(platform))).pipe(Layer.provide(platform));
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          yield* bus.join({
            address: "codex/a",
            runtime: "codex",
            session: "synthetic-private-owner",
            codexThreadId: "synthetic-private-owner",
            topics: ["restart"],
            note: "public restart note",
            cwd,
          });
          yield* bus.join({ address: "claude/b", runtime: "claude", session: "sb", cwd });
          yield* bus.publish({
            from: "claude/b",
            session: "sb",
            to: ["codex/a"],
            body: "waiting",
          });
        }),
        layer()
      )
    );
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          const holder = (yield* bus.peers).find((peer) => peer.address === "codex/a");
          expect(holder?.presence).toMatchObject({
            session: "synthetic-private-owner",
            codexThreadId: "synthetic-private-owner",
            topics: ["restart"],
            note: "public restart note",
          });
          expect((yield* Effect.flip(takeMail(bus, "codex/a", "s2")))._tag).toBe("NotOwner");
          expect(bodies(yield* takeMail(bus, "codex/a", "synthetic-private-owner"))).toEqual([
            "waiting",
          ]);
        }),
        layer()
      )
    );
  });
});

describe("claude wake", () => {
  const run = <A, E>(effect: Effect.Effect<A, E, BusFixture | Ledger | QueryGateway>): Promise<A> =>
    Effect.runPromise(Effect.provide(effect, jsonl().layer));
  const a = sid("claude/a");
  const joinBoth = (bus: BusFixture["Service"]) =>
    Effect.gen(function* () {
      for (const [address, runtime] of [
        ["claude/a", "claude"],
        ["codex/b", "codex"],
      ] as const) {
        yield* bus.join({ address, runtime, session: sid(address), cwd: process.cwd() });
      }
    });
  const send = (bus: BusFixture["Service"], body: string, to = "claude/a") =>
    bus.publish({ from: "codex/b", session: sid("codex/b"), to: [to], body });
  const nothing = { addresses: [], owns: true, superseded: false };
  // The timeout bounds the whole call, its first look included: long enough for that look,
  // or short when nothing is expected.
  const soon = (bus: BusFixture["Service"], session: string) => bus.wake(session, 5);
  const quiet = (bus: BusFixture["Service"], session: string) => bus.wake(session, 0.3);

  test("ownership observation returns exact latest lifecycle holdings across runtimes and takeover", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        const cwd = process.cwd();
        expect(yield* bus.ownedAddresses("shared", "codex")).toEqual({ addresses: [] });
        for (const [address, runtime] of [
          ["z", "codex"],
          ["a", "codex"],
          ["other-runtime", "claude"],
        ] as const) {
          yield* bus.join({ address, runtime, session: "shared", cwd });
        }
        expect(yield* bus.ownedAddresses("shared", "codex")).toEqual({ addresses: ["a", "z"] });
        expect(yield* bus.ownedAddresses("shared", "claude")).toEqual({
          addresses: ["other-runtime"],
        });
        yield* bus.leave("a", "shared");
        expect(yield* bus.ownedAddresses("shared", "codex")).toEqual({ addresses: ["z"] });
        yield* bus.join({ address: "a", runtime: "codex", session: "shared", cwd });
        const holder = (yield* bus.peers).find((peer) => peer.address === "z");
        yield* bus.join({
          address: "z",
          runtime: "codex",
          session: "replacement",
          cwd,
          takeover: holder?.joinId,
        });
        expect(yield* bus.ownedAddresses("shared", "codex")).toEqual({ addresses: ["a"] });
        expect(yield* bus.ownedAddresses("replacement", "codex")).toEqual({ addresses: ["z"] });
      })
    ));

  test("ownership observation preserves durable state, activity, hook observation, wake marks and active waiter", () => {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = Number(probe.url.port);
    probe.stop(true);
    return run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        const ledger = yield* Ledger;
        const gateway = yield* QueryGateway;
        const environment = Layer.mergeAll(
          Layer.succeed(BusFixture)(bus),
          Layer.succeed(Ledger)(ledger),
          Layer.succeed(QueryGateway)(gateway)
        );
        const http = Serve.layerHttp({ port, version: "test" }).pipe(Layer.provide(environment));
        const observe = Client.call(`http://127.0.0.1:${port}/mcp`)(
          "bus_owned_addresses",
          OwnedAddresses,
          { session: a, runtime: "claude" }
        );
        yield* Effect.gen(function* () {
          yield* joinBoth(bus);
          const refused = () =>
            Effect.flip(
              bus.join({
                address: "claude/a",
                runtime: "claude",
                session: "intruder",
                cwd: process.cwd(),
              })
            );
          const before = yield* refused();
          const cursor = yield* mailboxPosition("claude/a");
          const head = yield* ledger.end;
          yield* Effect.sleep("10 millis");
          expect(yield* observe).toEqual({ addresses: ["claude/a"] });
          expect(yield* refused()).toEqual(before);
          expect(yield* mailboxPosition("claude/a")).toEqual(cursor);
          expect(yield* ledger.end).toBe(head);
          expect(
            (yield* bus.join({
              address: "claude/a",
              runtime: "claude",
              session: a,
              cwd: process.cwd(),
            })).hooked
          ).toBeUndefined();
          yield* send(bus, "one");
          expect((yield* soon(bus, a)).addresses).toEqual(["claude/a"]);
          yield* observe;
          expect(yield* quiet(bus, a)).toEqual(nothing);
          const pending = yield* Effect.forkChild(bus.wake(a, 10));
          yield* Effect.sleep("20 millis");
          yield* observe;
          yield* send(bus, "two");
          expect(yield* Fiber.join(pending)).toEqual({ ...nothing, addresses: ["claude/a"] });
          expect(bodies(yield* takeMail(bus, "claude/a", a))).toEqual(["one", "two"]);
        }).pipe(Effect.provide(Layer.merge(http, FetchHttpClient.layer)));
      })
    );
  });

  test("wakes once for unread mail and again only when it changes, marking nothing read", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        yield* joinBoth(bus);
        yield* send(bus, "one");
        expect(yield* soon(bus, a)).toEqual({ ...nothing, addresses: ["claude/a"] });
        // Mail left unread doesn't wake again, so an ignored wake isn't repeated.
        expect(yield* quiet(bus, a)).toEqual(nothing);
        yield* send(bus, "two");
        expect((yield* soon(bus, a)).addresses).toEqual(["claude/a"]);
        // A partial read changes what is unread, so the rest wakes it once more.
        expect(bodies(yield* takeMail(bus, "claude/a", a, 1))).toEqual(["one"]);
        expect((yield* soon(bus, a)).addresses).toEqual(["claude/a"]);
        expect(bodies(yield* takeMail(bus, "claude/a", a))).toEqual(["two"]);
        expect(yield* quiet(bus, a)).toEqual(nothing);
      })
    ));

  test("waits for mail; a session that owns nothing returns at once; a newer wait ends an older one", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        yield* joinBoth(bus);
        const waiting = yield* Effect.forkChild(bus.wake(a, 10));
        yield* Effect.sleep("100 millis");
        yield* send(bus, "later");
        expect((yield* Fiber.join(waiting)).addresses).toEqual(["claude/a"]);

        expect(yield* bus.wake(sid("claude/nobody"), 50)).toEqual({ ...nothing, owns: false });

        const older = yield* Effect.forkChild(bus.wake(a, 10));
        yield* Effect.sleep("100 millis");
        const newer = yield* Effect.forkChild(bus.wake(a, 10));
        expect(yield* Fiber.join(older)).toEqual({ ...nothing, superseded: true });
        yield* send(bus, "after");
        expect((yield* Fiber.join(newer)).addresses).toEqual(["claude/a"]);
        expect(bodies(yield* takeMail(bus, "claude/a", a))).toEqual(["later", "after"]);
      })
    ));

  test("compaction re-rings unchanged unread without moving its cursor; ordinary waits stay suppressed", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        yield* joinBoth(bus);
        yield* send(bus, "kept across compact");
        const cursor = yield* mailboxPosition("claude/a");
        expect((yield* soon(bus, a)).addresses).toEqual(["claude/a"]);
        expect(yield* quiet(bus, a)).toEqual(nothing);
        expect((yield* bus.wake(a, 5, true)).addresses).toEqual(["claude/a"]);
        expect(yield* quiet(bus, a)).toEqual(nothing);
        // Fresh is a hook-lifetime request, not a durable event id: another call may ring again.
        expect((yield* bus.wake(a, 5, true)).addresses).toEqual(["claude/a"]);
        expect(yield* bus.wake(a, 0.3, false)).toEqual(nothing);
        expect(yield* mailboxPosition("claude/a")).toEqual(cursor);
        expect(bodies(yield* takeMail(bus, "claude/a", a))).toEqual(["kept across compact"]);
      })
    ));

  test("compaction with no mail emits nothing; a new session cannot reset another owner's mark", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        yield* joinBoth(bus);
        // Complete an empty read first: no new irrelevant entries remain to pass over.
        expect(yield* takeMail(bus, "claude/a", a)).toEqual([]);
        const cursor = yield* mailboxPosition("claude/a");
        expect(yield* bus.wake(a, 0.3, true)).toEqual(nothing);
        expect(yield* bus.wake(a, 0.3, true)).toEqual(nothing);
        expect(yield* mailboxPosition("claude/a")).toEqual(cursor);
        yield* send(bus, "later");
        expect((yield* soon(bus, a)).addresses).toEqual(["claude/a"]);
        expect(yield* bus.wake("session:after-clear", 5, true)).toEqual({
          ...nothing,
          owns: false,
        });
        expect(yield* quiet(bus, a)).toEqual(nothing);
      })
    ));

  test("a compact hook recovers a lost nonempty response and emits once, leaving ordinary wakes quiet", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        yield* joinBoth(bus);
        yield* send(bus, "kept");
        const cursor = yield* mailboxPosition("claude/a");
        expect((yield* soon(bus, a)).addresses).toEqual(["claude/a"]);
        let calls = 0;
        const lost = yield* Deferred.make<void>();
        const call: HookCalls["wake"] = (args) =>
          Effect.gen(function* () {
            calls += 1;
            expect(args).toEqual({ session: a, fresh: true });
            const found = yield* bus.wake(a, 5, args.fresh === true).pipe(Effect.orDie);
            if (calls === 1) {
              expect(found.addresses).toEqual(["claude/a"]);
              yield* Deferred.succeed(lost, undefined);
              return yield* new BusCallError({ message: "response lost" });
            }
            return found;
          });
        const compact = JSON.stringify({
          session_id: a,
          hook_event_name: "SessionStart",
          source: "compact",
        });
        const hook = yield* Effect.forkChild(claudeWake(compact, call));
        yield* Deferred.await(lost);
        yield* TestClock.adjust("5 seconds");
        expect(yield* Fiber.join(hook)).toEqual(Option.some(formatWake("claude/a")));
        expect(calls).toBe(2);
        expect(yield* mailboxPosition("claude/a")).toEqual(cursor);
        // Use the test clock for the ordinary suppressed waiter too.
        const ordinary = yield* Effect.forkChild(quiet(bus, a));
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(ordinary)).toEqual(nothing);
        expect(calls).toBe(2);
        expect(bodies(yield* takeMail(bus, "claude/a", a))).toEqual(["kept"]);
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), FetchHttpClient.layer)))
    ));

  test(
    "mail that races a newer wait wakes exactly one of the two",
    () =>
      run(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          yield* joinBoth(bus);
          for (let round = 0; round < 12; round++) {
            const older = yield* Effect.forkChild(bus.wake(a, 5));
            yield* Effect.sleep(`${round * 3} millis`);
            yield* send(bus, `round ${round}`);
            const newer = yield* Effect.forkChild(bus.wake(a, 0.3));
            const woke = [yield* Fiber.join(older), yield* Fiber.join(newer)].filter(
              (found) => found.addresses.length > 0
            );
            expect([round, woke.length]).toEqual([round, 1]);
            yield* takeMail(bus, "claude/a", a);
          }
        })
      ),
    15_000
  );

  test("empty wake scans write nothing and do not touch its last acknowledged position", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        const ledger = yield* Ledger;
        yield* joinBoth(bus);
        yield* send(bus, "kept");
        expect((yield* soon(bus, a)).addresses).toEqual(["claude/a"]);
        yield* takeMail(bus, "claude/a", a);
        const position = yield* mailboxPosition("claude/a");
        yield* send(bus, "elsewhere", "codex/c");
        yield* bus.publish({ from: "claude/a", session: a, to: ["codex/b"], body: "own" });
        const head = yield* ledger.end;
        expect(yield* quiet(bus, a)).toEqual(nothing);
        expect(yield* mailboxPosition("claude/a")).toEqual(position);
        expect(yield* ledger.end).toBe(head);
      })
    ));

  test("wakes only Claude addresses joined from this machine", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        const ledger = yield* Ledger;
        yield* joinBoth(bus);
        // The same session holding an address joined on another machine, and a Codex one.
        for (const [address, runtime, installation] of [
          ["claude/far", "claude", "foreign-installation"],
          ["codex/same-id", "codex", "test-installation"],
        ] as const) {
          const entry = new Message({
            id: Bun.randomUUIDv7(),
            ts: new Date().toISOString(),
            from: address,
            to: ["*"],
            kind: "presence",
            body: `${address} joined`,
            origin: new Origin({ host: hostname() }),
            presence: new Presence({
              runtime,
              status: "joined",
              topics: [],
              session: a,
              installation,
            }),
          });
          const cut = (yield* ledger.presenceAt()).cut;
          const admitted = yield* ledger.admitWithStart(
            entry,
            {
              version: 1,
              kind: "start",
              operation: entry.id,
              address,
              run: entry.id,
              origin: "join",
              position: cut.head,
            },
            cut
          );
          expect(admitted.status).toBe("ADMITTED");
        }
        yield* send(bus, "far", "claude/far");
        yield* send(bus, "codex", "codex/same-id");
        yield* send(bus, "near");
        expect(yield* soon(bus, a)).toEqual({ ...nothing, addresses: ["claude/a"] });
      })
    ));

  test("a rejoin wakes again for mail still unread; after a takeover the old session owns nothing", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        yield* joinBoth(bus);
        yield* send(bus, "kept");
        expect((yield* soon(bus, a)).addresses).toEqual(["claude/a"]);
        yield* bus.join({ address: "claude/a", runtime: "claude", session: a, cwd: process.cwd() });
        expect((yield* soon(bus, a)).addresses).toEqual(["claude/a"]);

        const holder = (yield* bus.peers).find((peer) => peer.address === "claude/a");
        yield* bus.join({
          address: "claude/a",
          runtime: "claude",
          session: "session:replacement",
          takeover: holder?.joinId,
          cwd: process.cwd(),
        });
        expect(yield* soon(bus, a)).toEqual({ ...nothing, owns: false });
        expect((yield* soon(bus, "session:replacement")).addresses).toEqual(["claude/a"]);
        expect(bodies(yield* takeMail(bus, "claude/a", "session:replacement"))).toEqual(["kept"]);
      })
    ));

  test("a session's waiting hook counts as an open wait for anyone refused its address", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        yield* joinBoth(bus);
        const refusal = () =>
          Effect.flip(
            bus.join({
              address: "claude/a",
              runtime: "claude",
              session: "session:stranger",
              cwd: process.cwd(),
            })
          );
        expect((yield* refusal()).message).toContain("no wait open on this machine");
        const waiting = yield* Effect.forkChild(bus.wake(a, 10));
        yield* Effect.sleep("100 millis");
        expect((yield* refusal()).message).toContain("a wait open now");
        yield* Fiber.interrupt(waiting);
        expect((yield* refusal()).message).toContain("no wait open on this machine");
      })
    ));

  test("marks move only where no other wake moved them, and a lost result puts them back", () => {
    const mark = (...rung: Array<string>): Mark => ({
      joinId: "join",
      coverage: { rung, cursor: 0 },
    });
    const woken = new Map([["claude/b", mark("b1")]]);
    const moved: Array<Moved> = [];
    const found = [
      { address: "claude/a", previous: undefined, mark: mark("a1"), news: true },
      // Read before another wake moved claude/b's mark: stale, so skipped.
      { address: "claude/b", previous: undefined, mark: mark("b1", "b2"), news: true },
      { address: "claude/c", previous: undefined, mark: mark("c1"), news: true },
    ];
    expect(commitMarks(woken, found, moved)).toEqual(["claude/a", "claude/c"]);
    // Mail that is not news moves nothing.
    const again = {
      address: "claude/a",
      previous: woken.get("claude/a"),
      mark: mark("a1"),
      news: false,
    };
    expect(commitMarks(woken, [again], [])).toEqual([]);
    // claude/a's result was returned; claude/c's was lost, so its mark goes back.
    restoreMarks(woken, moved, ["claude/a"]);
    expect([...woken.keys()].sort()).toEqual(["claude/a", "claude/b"]);
    // A mark another wake has moved since is left alone.
    const later = [{ address: "claude/a", previous: undefined, mark: mark("a1"), news: true }];
    woken.set("claude/a", mark("a1", "a2"));
    restoreMarks(woken, later, []);
    expect(woken.get("claude/a")).toEqual(mark("a1", "a2"));
  });

  test("a join says whether this bus has seen the session's wake hook", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        const join = (address: string) =>
          bus.join({ address, runtime: "claude", session: a, cwd: process.cwd() });
        expect(yield* join("claude/a")).not.toHaveProperty("hooked");
        yield* quiet(bus, a);
        expect((yield* join("claude/a")).hooked).toBe(true);
        expect((yield* join("claude/a2")).hooked).toBe(true);
        // Only Claude addresses are woken, so only a Claude join is told whether its hook runs.
        expect(
          yield* bus.join({ address: "other/a", runtime: "other", session: a, cwd: process.cwd() })
        ).not.toHaveProperty("hooked");
        expect(
          yield* bus.join({
            address: "codex/b",
            runtime: "codex",
            session: sid("codex/b"),
            cwd: process.cwd(),
          })
        ).not.toHaveProperty("hooked");
      })
    ));

  /** A JSONL bus whose next reads can be planned: read, fail, or wait for a signal first. */
  const unreliable = () => {
    const dir = tempDir();
    const planned: Array<"read" | "fail" | Deferred.Deferred<void>> = [];
    const ledger = Layer.effect(
      Ledger,
      Effect.gen(function* () {
        const inner = yield* Ledger;
        return Ledger.of({
          ...inner,
          mailboxEvidenceAt: (from, cut) =>
            Effect.suspend(() => {
              const next = planned.shift() ?? "read";
              if (next === "read") return inner.mailboxEvidenceAt(from, cut);
              if (next === "fail") return Effect.fail(new LedgerError({ message: "store down" }));
              return Effect.andThen(Deferred.await(next), inner.mailboxEvidenceAt(from, cut));
            }),
        });
      })
    ).pipe(
      Layer.provide(layerJsonl(join(dir, "ledger.jsonl")).pipe(Layer.provide(platform))),
      Layer.merge(unavailableQueries)
    );
    return {
      layer: busOn(ledger).pipe(Layer.provide(platform)),
      plan: (...reads: typeof planned) => {
        planned.push(...reads);
      },
    };
  };

  test("a compact wake supersedes a stalled old scan without letting its cancellation undo the fresh ring", () => {
    const { layer, plan } = unreliable();
    return Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        yield* joinBoth(bus);
        yield* send(bus, "unread");
        expect((yield* soon(bus, a)).addresses).toEqual(["claude/a"]);
        const stall = yield* Deferred.make<void>();
        plan(stall);
        const older = yield* Effect.forkChild(bus.wake(a, 10));
        yield* Effect.sleep("50 millis");
        expect((yield* bus.wake(a, 5, true)).addresses).toEqual(["claude/a"]);
        expect(yield* Fiber.join(older)).toEqual({ ...nothing, superseded: true });
        yield* Deferred.succeed(stall, undefined);
        expect(yield* quiet(bus, a)).toEqual(nothing);
      }).pipe(Effect.provide(layer))
    );
  });

  test("a cancelled compact scan can retry fresh without changing ordinary suppression", () => {
    const { layer, plan } = unreliable();
    return Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        yield* joinBoth(bus);
        yield* send(bus, "unread");
        expect((yield* soon(bus, a)).addresses).toEqual(["claude/a"]);
        const stall = yield* Deferred.make<void>();
        plan(stall);
        const compacting = yield* Effect.forkChild(bus.wake(a, 10, true));
        yield* Effect.sleep("50 millis");
        yield* Fiber.interrupt(compacting);
        expect(yield* quiet(bus, a)).toEqual(nothing);
        yield* Deferred.succeed(stall, undefined);
        expect((yield* bus.wake(a, 5, true)).addresses).toEqual(["claude/a"]);
        expect(yield* quiet(bus, a)).toEqual(nothing);
      }).pipe(Effect.provide(layer))
    );
  });

  test("the latest compact waiter wins even when a prior compact scan is stalled", () => {
    const { layer, plan } = unreliable();
    return Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        yield* joinBoth(bus);
        yield* send(bus, "unread");
        expect((yield* soon(bus, a)).addresses).toEqual(["claude/a"]);
        const stall = yield* Deferred.make<void>();
        plan(stall);
        const first = yield* Effect.forkChild(bus.wake(a, 10, true));
        yield* Effect.sleep("50 millis");
        expect((yield* bus.wake(a, 5, true)).addresses).toEqual(["claude/a"]);
        expect(yield* Fiber.join(first)).toEqual({ ...nothing, superseded: true });
        yield* Deferred.succeed(stall, undefined);
        expect(yield* quiet(bus, a)).toEqual(nothing);
      }).pipe(Effect.provide(layer))
    );
  });

  test("a read that fails for a later address loses no earlier address's wake", () => {
    const { layer, plan } = unreliable();
    return Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        yield* joinBoth(bus);
        yield* bus.join({
          address: "claude/a2",
          runtime: "claude",
          session: a,
          cwd: process.cwd(),
        });
        yield* send(bus, "first");
        yield* send(bus, "second", "claude/a2");
        // claude/a is read, then claude/a2's read fails: claude/a wakes now, claude/a2 next pass.
        plan("read", "fail");
        expect((yield* soon(bus, a)).addresses).toEqual(["claude/a"]);
        expect((yield* soon(bus, a)).addresses).toEqual(["claude/a2"]);
      }).pipe(Effect.provide(layer))
    );
  });

  test.each([false, true])(
    "a scan outrun by a takeover preserves the new owner's mark (fresh=%s)",
    (fresh) => {
      const { layer, plan } = unreliable();
      return Effect.runPromise(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          yield* joinBoth(bus);
          yield* bus.join({
            address: "claude/a2",
            runtime: "claude",
            session: a,
            cwd: process.cwd(),
          });
          yield* send(bus, "first");
          yield* send(bus, "second", "claude/a2");
          // The old owner's scan reads claude/a, then stalls on claude/a2.
          const stall = yield* Deferred.make<void>();
          plan("read", stall);
          const old = yield* Effect.forkChild(bus.wake(a, 5, fresh));
          yield* Effect.sleep("50 millis");
          const holder = (yield* bus.peers).find((peer) => peer.address === "claude/a");
          yield* bus.join({
            address: "claude/a",
            runtime: "claude",
            session: "session:new",
            takeover: holder?.joinId,
            cwd: process.cwd(),
          });
          expect((yield* soon(bus, "session:new")).addresses).toEqual(["claude/a"]);
          yield* Deferred.succeed(stall, undefined);
          expect((yield* Fiber.join(old)).addresses).toEqual(["claude/a2"]);
          expect(yield* quiet(bus, "session:new")).toEqual(nothing);
        }).pipe(Effect.provide(layer))
      );
    }
  );

  test("a stalled read doesn't outlast the timeout or a newer wait, and moves no mark", () => {
    const { layer, plan } = unreliable();
    return Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        yield* joinBoth(bus);
        yield* send(bus, "held");
        const stall = yield* Deferred.make<void>();
        plan(stall);
        const started = Date.now();
        expect(yield* quiet(bus, a)).toEqual(nothing);
        expect(Date.now() - started).toBeLessThan(2_000);

        plan(stall);
        const older = yield* Effect.forkChild(bus.wake(a, 10));
        yield* Effect.sleep("50 millis");
        const newer = yield* Effect.forkChild(bus.wake(a, 10));
        expect(yield* Fiber.join(older)).toEqual({ ...nothing, superseded: true });
        expect((yield* Fiber.join(newer)).addresses).toEqual(["claude/a"]);
        yield* Deferred.succeed(stall, undefined);
      }).pipe(Effect.provide(layer))
    );
  });

  test("a wait without a usable session is refused", () =>
    run(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        for (const session of [undefined, "", "${CLAUDE_CODE_SESSION_ID}"]) {
          expect((yield* Effect.flip(bus.wake(session, 0)))._tag).toBe("NotOwner");
        }
      })
    ));
});

describe("claude wake hook", () => {
  /** A stand-in for the bus that answers each call with the next result, recording the calls. */
  const scripted = (results: ReadonlyArray<ReturnType<HookCalls["wake"]>>) => {
    const calls: Array<Parameters<HookCalls["wake"]>[0]> = [];
    const call: HookCalls["wake"] = (args) => {
      calls.push(args);
      return results[Math.min(calls.length, results.length) - 1]!;
    };
    return { call, calls };
  };
  const input = JSON.stringify({ session_id: sid("claude/a"), hook_event_name: "Stop" });
  const answer = (addresses: ReadonlyArray<string>, owns = true, superseded = false) =>
    Effect.succeed({ addresses, owns, superseded });
  const failure = Effect.fail(new BusCallError({ message: "no" }));
  const wake = (hookInput: string, call: HookCalls["wake"]) =>
    Effect.runPromise(claudeWake(hookInput, call));

  test("waits through empty answers, then nudges once per address, naming only the address", async () => {
    const { call, calls } = scripted([answer([]), answer(["claude/a", "claude/b"])]);
    expect(await wake(input, call)).toEqual(
      Option.some(`${formatWake("claude/a")}\n${formatWake("claude/b")}`)
    );
    expect(calls).toEqual([{ session: sid("claude/a") }, { session: sid("claude/a") }]);
    expect(formatWake("claude/a")).toStartWith(
      '[agent-bus] New messages for "claude/a". Use bus_read'
    );
  });

  test("wake text names only the owned inbox, how to read it, and what to do if the hint is stale", () => {
    for (const address of ["a", 'quoted "address"\nnext line'.repeat(6)]) {
      for (const { text, session, end } of [
        { text: formatWake(address), session: "$CLAUDE_CODE_SESSION_ID", end: "carry on" },
        { text: formatNudge(address), session: "$CODEX_THREAD_ID", end: "end this turn" },
      ]) {
        expect(text).toStartWith(
          `[agent-bus] New messages for ${JSON.stringify(address)}. Use bus_read unless your task requires keeping mail unread.`
        );
        expect(text).not.toContain("\n");
        expect(text.match(/\bbus_\w+/g)).toEqual(["bus_read"]);
        expect(text).toContain(`session=${session} (shell)`);
        expect(text).toEndWith(`Empty or not yours: ${end} quietly.`);
        const prior = `[agent-bus] New messages for ${JSON.stringify(address)}. Read with bus_read as this address, using session from ${session} in your shell. No mail, not joined, or another owner: ${end} quietly.`;
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(Buffer.byteLength(prior));
        expect(text).not.toMatch(/retry|rejoin|receipt|readId|peek/i);
      }
    }
  });

  test("ends without a wake when superseded, owning nothing, or given no session", async () => {
    for (const result of [answer([], true, true), answer([], false)]) {
      const { call } = scripted([result]);
      expect(await wake(input, call)).toEqual(Option.none());
    }
    for (const bad of ["{}", "not json", JSON.stringify({ session_id: "" })]) {
      const { call, calls } = scripted([answer(["claude/a"])]);
      expect(await wake(bad, call)).toEqual(Option.none());
      expect(calls).toEqual([]);
    }
  });

  test("only SessionStart compact requests fresh mail; empty retries end after one nonempty response", async () => {
    const compact = JSON.stringify({
      session_id: sid("claude/a"),
      hook_event_name: "SessionStart",
      source: "compact",
    });
    const { call, calls } = scripted([answer([]), answer(["claude/a"])]);
    expect(await wake(compact, call)).toEqual(Option.some(formatWake("claude/a")));
    expect(calls).toHaveLength(2);
    expect(calls).toEqual([
      { session: sid("claude/a"), fresh: true },
      { session: sid("claude/a"), fresh: true },
    ]);

    for (const [hook_event_name, source] of [
      ["SessionStart", "resume"],
      ["SessionStart", "clear"],
      ["SessionStart", "startup"],
      ["SessionStart", "fork"],
      ["Stop", "compact"],
      ["StopFailure", "compact"],
    ]) {
      const ordinary = scripted([answer([], false)]);
      expect(
        await wake(
          JSON.stringify({ session_id: sid("claude/a"), hook_event_name, source }),
          ordinary.call
        )
      ).toEqual(Option.none());
      expect(ordinary.calls).toEqual([{ session: sid("claude/a") }]);
    }
  });

  test("a compact hook stays fresh across transport errors and empty replies, then exits once", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const retried = scripted([failure, answer([]), answer(["claude/a"])]);
        const compact = JSON.stringify({
          session_id: sid("claude/a"),
          hook_event_name: "SessionStart",
          source: "compact",
        });
        const fiber = yield* Effect.forkChild(claudeWake(compact, retried.call));
        yield* TestClock.adjust("5 seconds");
        expect(yield* Fiber.join(fiber)).toEqual(Option.some(formatWake("claude/a")));
        expect(retried.calls).toHaveLength(3);
        expect(retried.calls[0]).toEqual({ session: sid("claude/a"), fresh: true });
        expect(retried.calls[1]).toEqual(retried.calls[0]);
        expect(retried.calls[2]).toEqual(retried.calls[0]);
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), FetchHttpClient.layer)))
    ));

  test("retries any failure every five seconds, and gives up after ten minutes of them", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        // Unreachable, then refused (a bus from before bus_wake, or its store down), then up.
        const retried = scripted([failure, failure, answer(["claude/a"])]);
        const fiber = yield* Effect.forkChild(claudeWake(input, retried.call));
        yield* TestClock.adjust("10 seconds");
        expect(yield* Fiber.join(fiber)).toEqual(Option.some(formatWake("claude/a")));

        const down = scripted([failure]);
        const giving = yield* Effect.forkChild(claudeWake(input, down.call, Duration.minutes(10)));
        yield* TestClock.adjust("10 minutes");
        expect(yield* Fiber.join(giving)).toEqual(Option.none());
        expect(down.calls.length).toBe(121);
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), FetchHttpClient.layer)))
    ));
});

describe("mcp over http", () => {
  // Each test gets its own server and port; Bun keeps a stopped server's port briefly.
  let nextPort = 19_000 + Math.floor(Math.random() * 500) * 4;
  const serve = (backing = jsonl().layer) => {
    const port = nextPort++;
    return {
      port,
      url: `http://127.0.0.1:${port}/mcp`,
      layer: Serve.layerHttp({ port, version: "test" }).pipe(Layer.provide(backing)),
    };
  };

  const initialize = (url: string, headers: Record<string, string>) =>
    fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      }),
    }).then((response) => response.status);

  for (const protocol of [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25]) {
    test(`sessions join, publish and read over ${protocol.protocolVersion}`, () => {
      const { url, layer } = serve();
      return Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* McpClient.McpClient;
          const tools = yield* client.listTools();
          const tool = (name: string) => {
            const found = tools.find((candidate) => candidate.name === name);
            if (found === undefined) throw new Error(`no ${name}`);
            return found;
          };
          for (const address of ["claude/a", "codex/b"]) {
            yield* client.callTool({
              tool: tool("bus_join"),
              schema: Joined,
              arguments: { address, runtime: "other", session: sid(address), cwd: process.cwd() },
            });
          }
          yield* client.callTool({
            tool: tool("bus_publish"),
            schema: Published,
            arguments: {
              from: "codex/b",
              session: sid("codex/b"),
              to: ["claude/a"],
              body: "over http",
            },
          });
          const { messages } = yield* client.callTool({
            tool: tool("bus_read"),
            schema: Messages,
            arguments: { address: "claude/a", session: sid("claude/a") },
          });
          expect(bodies(messages)).toEqual(["over http"]);
          expect(messages[0]).not.toHaveProperty("origin");

          const relative = yield* client.callTool({
            tool: tool("bus_join"),
            arguments: {
              address: "claude/c",
              runtime: "other",
              session: sid("claude/c"),
              cwd: "relative/dir",
            },
          });
          expect(relative.isError).toBe(true);
          // A caller from before sessions gets a refusal, which ends its retries, not a protocol error.
          const anonymous = yield* client.callTool({
            tool: tool("bus_read"),
            arguments: { address: "claude/a" },
          });
          expect(anonymous.isError).toBe(true);
          const left = yield* client.callTool({
            tool: tool("bus_leave"),
            schema: Left,
            arguments: { address: "codex/b", session: sid("codex/b") },
          });
          expect(left).toEqual({ address: "codex/b" });
        }).pipe(
          Effect.provide(
            McpClient.layerHttp({ name: "test", version: "1", url, protocol }).pipe(
              Layer.provide(FetchHttpClient.layer)
            )
          ),
          Effect.provide(layer)
        )
      );
    });
  }

  test("a Codex join returns its address, topics and cursor, with nothing about where the thread runs", () => {
    const { url, layer } = serve();
    return Effect.runPromise(
      Effect.gen(function* () {
        const call = Client.call(url);
        const join = (address: string, args: Record<string, string>) =>
          call("bus_join", Joined, { address, cwd: process.cwd(), ...args });
        const codex = (thread: string) => ({
          runtime: "codex",
          session: thread,
          codexThreadId: thread,
        });
        const joined = yield* join("codex/a", codex("t-1"));
        expect(Object.keys(joined).sort()).toEqual([
          "address",
          "associations",
          "cursor",
          "nextReadId",
          "topics",
        ]);
      }).pipe(Effect.provide(Layer.merge(layer, FetchHttpClient.layer)))
    );
  });

  test("refuses browser origins and foreign hosts", () => {
    const { port, url, layer } = serve();
    return Effect.runPromise(
      Effect.gen(function* () {
        for (const endpoint of [url, `${url}/v-test`]) {
          expect(yield* Effect.promise(() => initialize(endpoint, {}))).toBe(200);
          expect(
            yield* Effect.promise(() => initialize(endpoint, { origin: "https://example.com" }))
          ).toBe(403);
          expect(
            yield* Effect.promise(() => initialize(endpoint, { host: `rebound.example:${port}` }))
          ).toBe(403);
        }
        expect(yield* Effect.promise(() => initialize(`${url}/v-other`, {}))).toBe(404);
      }).pipe(Effect.provide(layer))
    );
  });

  test("actual compact CLI reads exact native holdings through MCP, never inherited env identity", () => {
    const { url, port, layer } = serve();
    return Effect.runPromise(
      Effect.gen(function* () {
        const call = Client.call(url);
        yield* call("bus_join", Joined, {
          address: "codex/compact-cli",
          runtime: "codex",
          session: "native-payload",
          cwd: process.cwd(),
        });
        const cli = (input: string) =>
          Effect.promise(async () => {
            const child = Bun.spawn(
              [
                process.execPath,
                "--no-env-file",
                join(import.meta.dir, "../apps/agent-bus/src/bin.ts"),
                "compact-context",
                "--runtime",
                "codex",
              ],
              {
                stdin: new Blob([input]),
                stdout: "pipe",
                stderr: "pipe",
                timeout: 10_000,
                env: {
                  ...process.env,
                  AGENT_BUS_PORT: String(port),
                  CODEX_THREAD_ID: "wrong-inherited",
                  CLAUDE_CODE_SESSION_ID: "also-wrong",
                },
              }
            );
            const [code, stdout, stderr] = await Promise.all([
              child.exited,
              new Response(child.stdout).text(),
              new Response(child.stderr).text(),
            ]);
            return { code, stdout, stderr };
          });
        const hook = {
          session_id: "native-payload",
          cwd: process.cwd(),
          hook_event_name: "SessionStart",
          source: "compact",
        };
        const result = yield* cli(JSON.stringify(hook));
        expect(result).toMatchObject({ code: 0, stderr: "" });
        expect(result.stdout).toStartWith("agent-bus: The hook observed these addresses: ");
        expect(result.stdout).toContain('["codex/compact-cli"]');
        expect(result.stdout).toContain(JSON.stringify({ cwd: process.cwd() }));
        expect(result.stdout).not.toContain("native-payload");
        expect(result.stdout).not.toContain("wrong-inherited");
        expect(yield* cli("{}")).toEqual({ code: 0, stdout: "", stderr: "" });
        expect(yield* cli(JSON.stringify({ ...hook, session_id: "no-holdings" }))).toEqual({
          code: 0,
          stdout: "",
          stderr: "",
        });
      }).pipe(Effect.provide(Layer.merge(layer, FetchHttpClient.layer)))
    );
  });

  test("the CLI looks up an address's runtime on the bus, and refuses one that hasn't joined", async () => {
    const { url, layer } = serve((await fluree()).layer);
    return Effect.runPromise(
      Effect.gen(function* () {
        yield* Client.call(url)("bus_join", Joined, {
          address: "claude/a",
          runtime: "claude",
          session: sid("claude/a"),
          cwd: process.cwd(),
        });
        const lookup = () =>
          Client.call(url)("bus_peers", Peers, {}).pipe(Effect.provide(FetchHttpClient.layer));
        expect(yield* runtimeOf(lookup, "claude/a")).toBe("claude");
        expect((yield* Effect.flip(runtimeOf(lookup, "claude/nobody")))._tag).toBe("BusCallError");
      }).pipe(Effect.provide(Layer.merge(layer, FetchHttpClient.layer)))
    );
  });

  test("the plugin's hook command runs the checkout through ~/.local/bin/agent-bus, with bun only in ~/.bun/bin", () => {
    const { url, port, layer } = serve();
    const marketplace = JSON.parse(
      readFileSync(join(import.meta.dir, "../.claude-plugin/marketplace.json"), "utf8")
    ) as { readonly plugins: ReadonlyArray<{ readonly source: string }> };
    expect(marketplace.plugins.map((plugin) => plugin.source)).toEqual(["./plugin"]);
    const manifest = JSON.parse(
      readFileSync(join(import.meta.dir, "../plugin/.claude-plugin/plugin.json"), "utf8")
    ) as {
      readonly hooks: Record<
        string,
        ReadonlyArray<{
          readonly hooks: ReadonlyArray<{
            readonly command: string;
            readonly asyncRewake?: boolean;
          }>;
        }>
      >;
    };
    const commands = new Set(
      Object.values(manifest.hooks).flatMap((matchers) =>
        matchers.flatMap((matcher) =>
          matcher.hooks.filter((hook) => hook.asyncRewake).map((hook) => hook.command)
        )
      )
    );
    expect(commands.size).toBe(1);
    // The cached plugin holds only the manifest, so the command names nothing inside it.
    const command = [...commands][0];
    expect(command).not.toContain("CLAUDE_PLUGIN_ROOT");
    // A home whose bun is ~/.bun/bin/bun and whose launcher links to this checkout; a PATH
    // whose own `bun` and `agent-bus` fail; another working directory, so the checkout's
    // dependencies come through the link.
    const home = tempDir();
    mkdirSync(join(home, ".bun", "bin"), { recursive: true });
    symlinkSync(process.execPath, join(home, ".bun", "bin", "bun"));
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    symlinkSync(
      join(import.meta.dir, "../apps/agent-bus/src/bin.ts"),
      join(home, ".local", "bin", "agent-bus")
    );
    const decoys = join(home, "decoys");
    mkdirSync(decoys);
    for (const name of ["bun", "agent-bus"]) {
      writeFileSync(join(decoys, name), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
    }
    return Effect.runPromise(
      Effect.gen(function* () {
        const call = Client.call(url);
        for (const [address, runtime] of [
          ["claude/a", "claude"],
          ["codex/b", "codex"],
        ]) {
          yield* call("bus_join", Joined, {
            address,
            runtime,
            session: sid(address ?? ""),
            cwd: process.cwd(),
          });
        }
        yield* call("bus_publish", Published, {
          from: "codex/b",
          session: sid("codex/b"),
          to: ["claude/a"],
          body: "wake",
        });
        const result = yield* Effect.promise(async () => {
          const child = Bun.spawn(["/bin/sh", "-c", command ?? ""], {
            cwd: home,
            timeout: 20_000,
            stdin: new Blob([JSON.stringify({ session_id: sid("claude/a") })]),
            stdout: "ignore",
            stderr: "pipe",
            env: { HOME: home, PATH: `${decoys}:/usr/bin:/bin`, AGENT_BUS_PORT: String(port) },
          });
          const [code, stderr] = await Promise.all([
            child.exited,
            new Response(child.stderr).text(),
          ]);
          return { code, stderr: stderr.trim() };
        });
        expect(result).toEqual({ code: 2, stderr: formatWake("claude/a") });
      }).pipe(Effect.provide(Layer.merge(layer, FetchHttpClient.layer)))
    );
  });

  test("the CLI echoes canonical topics, preserves them when omitted and rejects empty list items", () => {
    const { url, port, layer } = serve();
    const cli = (...args: Array<string>) =>
      Effect.promise(async () => {
        const child = Bun.spawn(
          [
            process.execPath,
            join(import.meta.dir, "../apps/agent-bus/src/bin.ts"),
            "join",
            "--address",
            "other/cli",
            "--runtime",
            "other",
            "--session",
            "cli",
            ...args,
          ],
          {
            timeout: 20_000,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            env: { ...process.env, AGENT_BUS_PORT: String(port) },
          }
        );
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        return { code, out: (stdout + stderr).trim() };
      });
    return Effect.runPromise(
      Effect.gen(function* () {
        const call = Client.call(url);
        const joined = { code: 0, out: 'joined as other/cli; topics: ["reviews"]' };
        expect(yield* cli("--topics", " #reviews ,reviews ")).toEqual(joined);
        yield* call("bus_join", Joined, {
          address: "other/sender",
          runtime: "other",
          session: "sender",
          cwd: process.cwd(),
        });
        yield* call("bus_publish", Published, {
          from: "other/sender",
          session: "sender",
          to: ["#reviews"],
          body: "CLI topic mail",
        });
        const refused = yield* cli("--topics", "reviews,,other");
        expect(refused.code).toBe(1);
        expect(refused.out).toContain("Each topic must have a non-empty name");
        expect(yield* cli()).toEqual(joined);
        const read = yield* call("bus_read", Messages, {
          address: "other/cli",
          session: "cli",
        });
        expect(bodies(read.messages)).toEqual(["CLI topic mail"]);
        expect(yield* cli("--topics", "")).toEqual({
          code: 0,
          out: "joined as other/cli; topics: []",
        });
      }).pipe(Effect.provide(Layer.merge(layer, FetchHttpClient.layer)))
    );
  });

  test("the CLI discovers association input and required echo on a fresh native connection", () => {
    const { url, port, layer } = serve();
    const cli = (...args: Array<string>) =>
      Effect.promise(async () => {
        const child = Bun.spawn(
          [
            process.execPath,
            join(import.meta.dir, "../apps/agent-bus/src/bin.ts"),
            "join",
            "--address",
            "other/associated-cli",
            "--runtime",
            "other",
            "--session",
            "cli",
            ...args,
          ],
          {
            timeout: 20_000,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            env: { ...process.env, AGENT_BUS_PORT: String(port) },
          }
        );
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        return { code, out: (stdout + stderr).trim() };
      });
    return Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* McpClient.McpClient;
        const tools = yield* client.listTools();
        const descriptor = tools.find((tool) => tool.name === "bus_join");
        expect(descriptor).toBeDefined();
        if (descriptor === undefined) throw new Error("missing join descriptor");
        expect(Client.supportsAssociations(descriptor)).toBe(true);
        const { outputSchema: _, ...withoutOutput } = descriptor;
        expect(Client.supportsAssociations(withoutOutput)).toBe(false);
        const result = yield* cli(
          "--associations",
          '[{"directory":"bus","concerns":["orientation","orientation"]}]'
        );
        expect(result).toEqual({
          code: 0,
          out: 'joined as other/associated-cli; topics: []; associations: [{"directory":"bus","concerns":["orientation"]}]',
        });
        const bad = yield* cli("--associations", "not-json");
        expect(bad.code).toBe(1);
        expect(bad.out).toContain("No join was sent");
      }).pipe(
        Effect.provide(
          McpClient.layerHttp({
            name: "native-probe",
            version: "1",
            url,
            protocol: McpProtocol.v2026_07_28,
          })
        ),
        Effect.provide(Layer.merge(layer, FetchHttpClient.layer))
      )
    );
  });

  test("the CLI trims topics for an older server without silently dropping blank list items", () => {
    const port = nextPort++;
    const legacy = legacyTopicServer(port);
    const address = "other/legacy-cli";
    const cli = (...args: Array<string>) =>
      Effect.promise(async () => {
        const child = Bun.spawn(
          [
            process.execPath,
            join(import.meta.dir, "../apps/agent-bus/src/bin.ts"),
            "join",
            "--address",
            address,
            "--runtime",
            "other",
            "--session",
            "legacy-cli",
            ...args,
          ],
          {
            timeout: 20_000,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            env: { ...process.env, AGENT_BUS_PORT: String(port) },
          }
        );
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        return { code, out: (stdout + stderr).trim() };
      });
    return Effect.runPromise(
      Effect.gen(function* () {
        const joined = { code: 0, out: `joined as ${address}` };
        expect(yield* cli("--topics", " reviews, ops ")).toEqual(joined);
        expect(legacy.topicsOf(address)).toEqual(["reviews", "ops"]);
        expect(legacy.recipients("#reviews")).toEqual([address]);
        expect(legacy.recipients("#ops")).toEqual([address]);
        expect(yield* cli()).toEqual(joined);
        expect(legacy.topicsOf(address)).toEqual(["reviews", "ops"]);
        // Keep empty items on the wire so a newer server can refuse atomically.
        // This older server stores them literally; it does not validate them.
        expect(yield* cli("--topics", "reviews, ,ops,")).toEqual(joined);
        expect(legacy.topicsOf(address)).toEqual(["reviews", "", "ops", ""]);
        expect(yield* cli("--topics", "")).toEqual(joined);
        expect(legacy.topicsOf(address)).toEqual([]);
        expect(legacy.recipients("#ops")).toEqual([]);
      }).pipe(Effect.provide(legacy.layer))
    );
  });

  test("the CLI refuses association joins before mutating an older server", () => {
    const port = nextPort++;
    const legacy = legacyTopicServer(port);
    const address = "other/legacy-associated";
    return Effect.runPromise(
      Effect.gen(function* () {
        const child = Bun.spawn(
          [
            process.execPath,
            join(import.meta.dir, "../apps/agent-bus/src/bin.ts"),
            "join",
            "--address",
            address,
            "--runtime",
            "other",
            "--session",
            "legacy",
            "--associations",
            '[{"directory":"bus","concerns":[]}]',
          ],
          {
            timeout: 20_000,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            env: { ...process.env, AGENT_BUS_PORT: String(port) },
          }
        );
        const [code, stdout, stderr] = yield* Effect.promise(() =>
          Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ])
        );
        expect(code).toBe(1);
        expect(stdout + stderr).toContain("no join was sent");
        expect(legacy.topicsOf(address)).toBeUndefined();
      }).pipe(Effect.provide(legacy.layer))
    );
  });

  test("the CLI takes an address over only with --takeover, through bus_takeover", () => {
    const { url, port, layer } = serve();
    const cli = (...args: Array<string>) =>
      Effect.promise(async () => {
        const child = Bun.spawn(
          [process.execPath, join(import.meta.dir, "../apps/agent-bus/src/bin.ts"), ...args],
          {
            timeout: 20_000,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            env: { ...process.env, AGENT_BUS_PORT: String(port) },
          }
        );
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        return { code, out: (stdout + stderr).trim() };
      });
    return Effect.runPromise(
      Effect.gen(function* () {
        yield* Client.call(url)("bus_join", Joined, {
          address: "claude/a",
          runtime: "claude",
          session: "old",
          cwd: process.cwd(),
        });
        const joining = [
          "join",
          "--address",
          "claude/a",
          "--runtime",
          "claude",
          "--session",
          "new",
        ];
        const refused = yield* cli(...joining);
        expect(refused.code).toBe(1);
        expect(refused.out).toContain("bus_takeover");
        const holder = /holder "([^"]+)"/.exec(refused.out)?.[1] ?? "";
        expect(yield* cli(...joining, "--takeover", holder)).toEqual({
          code: 0,
          out: "joined as claude/a; topics: []",
        });
      }).pipe(Effect.provide(Layer.merge(layer, FetchHttpClient.layer)))
    );
  });

  test("the Claude wake hook exits 2 with the nudge on stderr, marking nothing read, and 0 for a stranger", () => {
    const { url, port, layer } = serve();
    const hook = (session: string, source?: string) =>
      Effect.promise(async () => {
        const child = Bun.spawn(
          [process.execPath, join(import.meta.dir, "../apps/agent-bus/src/bin.ts"), "claude-wake"],
          {
            stdin: new Blob([
              JSON.stringify({
                session_id: session,
                hook_event_name: source === undefined ? "Stop" : "SessionStart",
                ...(source === undefined ? {} : { source }),
              }),
            ]),
            stdout: "ignore",
            stderr: "pipe",
            env: {
              ...process.env,
              AGENT_BUS_PORT: String(port),
              AGENT_BUS_DIR: join(tmpdir(), "no-agent-bus"),
            },
          }
        );
        const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
        return { code, stderr: stderr.trim() };
      });
    return Effect.runPromise(
      Effect.gen(function* () {
        const call = Client.call(url);
        for (const [address, runtime] of [
          ["claude/a", "claude"],
          ["codex/b", "codex"],
        ]) {
          yield* call("bus_join", Joined, {
            address,
            runtime,
            session: sid(address ?? ""),
            cwd: process.cwd(),
          });
        }
        yield* call("bus_publish", Published, {
          from: "codex/b",
          session: sid("codex/b"),
          to: ["claude/a"],
          body: "wake",
        });
        expect(yield* hook(sid("claude/a"))).toEqual({ code: 2, stderr: formatWake("claude/a") });
        expect(yield* hook(sid("claude/a"), "compact")).toEqual({
          code: 2,
          stderr: formatWake("claude/a"),
        });
        expect(yield* hook("session:nobody")).toEqual({ code: 0, stderr: "" });
        const { messages } = yield* call("bus_read", Messages, {
          address: "claude/a",
          session: sid("claude/a"),
        });
        expect(bodies(messages)).toEqual(["wake"]);
      }).pipe(Effect.provide(Layer.merge(layer, FetchHttpClient.layer)))
    );
  });
});
