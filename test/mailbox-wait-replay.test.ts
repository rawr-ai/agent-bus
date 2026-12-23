import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Fiber, Layer, Stream } from "effect";
import { makeMailboxReader } from "../services/bus/src/service/modules/mailbox/model/policy/index.ts";
import { BusFixture } from "./bus-fixture.ts";
import { layerJsonl } from "./jsonl-ledger.ts";
import {
  acks,
  hold,
  ids,
  inbox,
  joinInbox,
  joinSender,
  machine,
  owner,
  platform,
  replayedReceipt,
  send,
} from "./read-contract-support.ts";

test("a notified wait queues behind the same writer's read and replays its single ACK", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-bus-wait-replay-"));
  const store = layerJsonl(join(root, "ledger.jsonl")).pipe(Layer.provide(platform));
  const notification = hold();
  const paused = hold();
  const written = hold();
  const runtime = machine(store, root, "installation-a", {
    changes: Stream.fromEffect(
      Deferred.succeed(notification.reached, undefined).pipe(
        Effect.andThen(Deferred.await(notification.release))
      )
    ),
    holdAck: paused,
    holdAfterAck: written,
  });
  try {
    const { nextReadId: readId } = await joinInbox(runtime);
    await joinSender(runtime);
    await runtime.runPromise(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        const input = { address: inbox, session: owner, readId };
        const attempted = yield* Deferred.make<void>();
        // Observe only the wait's second pass. Both readers use the writer's real permit.
        const waiter = makeMailboxReader({
          ...bus.mailbox,
          permits: {
            exclusive: (address) => (work) =>
              Effect.gen(function* () {
                const enter = bus.mailbox.permits.exclusive(address);
                if (!(yield* Deferred.isDone(notification.release))) return yield* enter(work);
                yield* Deferred.succeed(attempted, undefined);
                return yield* enter(
                  Effect.gen(function* () {
                    expect(yield* Deferred.isDone(written.release)).toBe(true);
                    return yield* work;
                  })
                );
              }),
          },
        });
        const waiting = yield* waiter.wait(input).pipe(Effect.forkChild);
        yield* Deferred.await(notification.reached);
        const mail = yield* Effect.promise(() => send(runtime, inbox, "one delivery"));
        const reading = yield* makeMailboxReader(bus.mailbox).read(input).pipe(Effect.forkChild);
        yield* Deferred.await(paused.reached);
        yield* Deferred.succeed(notification.release, undefined);
        yield* Deferred.await(attempted);
        yield* Deferred.succeed(paused.release, undefined);
        yield* Deferred.await(written.reached);
        expect(waiting.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(written.release, undefined);

        const served = yield* Fiber.join(reading);
        const replay = yield* Fiber.join(waiting);
        expect(ids(served)).toEqual([mail.id]);
        expect(served.receipt).toMatchObject({ readId, replayed: false });
        expect(ids(replay)).toEqual([mail.id]);
        expect(replay.receipt).toEqual(replayedReceipt(served.receipt));
      }).pipe(Effect.timeout("5 seconds"))
    );
    expect((await acks(runtime)).map(({ operation }) => operation)).toEqual([readId]);
  } finally {
    await runtime.dispose();
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);
