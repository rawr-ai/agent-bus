import { expect, test } from "bun:test";
import { join } from "node:path";
import { Ledger } from "@agent-bus/store/contract";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { Cause, Context, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Stream } from "effect";
import { BusFixture, layerBus } from "./bus-fixture.ts";
import { layerJsonl } from "./jsonl-ledger.ts";

// Pause the end of a successful scan, after it found mail but before the wait can return.
const gate = () => {
  const closing = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  return {
    feed: Stream.never.pipe(
      Stream.ensuring(Effect.andThen(Deferred.succeed(closing, undefined), Deferred.await(release)))
    ),
    closing: Deferred.await(closing).pipe(Effect.timeout("2 seconds")),
    release: Deferred.succeed(release, undefined),
  };
};

test("a cancelled compact wake cannot restore a superseded wait's unreturned mark", () => {
  const ordinary = gate();
  const compact = gate();
  const feeds = [ordinary.feed, compact.feed];
  const changes = Stream.unwrap(Effect.sync(() => feeds.shift() ?? Stream.empty));
  const address = "claude/inbox";
  const session = "session:inbox";
  const quiet = { addresses: [], owns: true, superseded: false };
  return Effect.runPromise(
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const writer = layerBus("test-installation").pipe(
        Layer.updateService(Ledger, (ledger) => ({ ...ledger, changes })),
        Layer.provide(layerJsonl(join(dir, "ledger.jsonl")))
      );
      const bus = Context.get(yield* Layer.build(writer), BusFixture);
      yield* bus.join({ address, session, runtime: "claude", cwd: dir });
      const sender = { address: "codex/sender", session: "session:sender" };
      yield* bus.join({ ...sender, runtime: "codex", cwd: dir });
      yield* bus.publish({
        from: sender.address,
        session: sender.session,
        to: [address],
        body: "hi",
      });

      const first = yield* Effect.forkChild(bus.wake(session, 5));
      yield* ordinary.closing;
      const fresh = yield* Effect.forkChild(bus.wake(session, 5, true));
      yield* compact.closing;
      yield* ordinary.release;
      expect(yield* Fiber.join(first)).toEqual({ ...quiet, superseded: true });

      const cancelling = yield* Effect.forkChild(Fiber.interrupt(fresh), {
        startImmediately: true,
      });
      yield* compact.release;
      yield* Fiber.join(cancelling);
      const exit = yield* Fiber.await(fresh);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);

      // Neither scan returned the address. The next ordinary wait must ring exactly once.
      expect(yield* bus.wake(session, 5)).toEqual({ ...quiet, addresses: [address] });
      expect(yield* bus.wake(session, 5)).toEqual(quiet);
    }).pipe(
      Effect.ensuring(Effect.andThen(ordinary.release, compact.release)),
      Effect.scoped,
      Effect.provide(Layer.merge(BunFileSystem.layer, BunPath.layer))
    )
  );
});
