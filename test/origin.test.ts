import { expect, test } from "bun:test";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { makeOriginFor } from "../resources/native/providers/codex/origin.ts";

const documents = "/home/user/Documents";
const project = documents + "/one";
const other = documents + "/two";

test("a burst starts one stalled Documents probe and only new demand retries it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const starts: string[] = [];
      let stalled = true;
      let branch = "fresh";
      const started = yield* Deferred.make<void>();
      const locate = makeOriginFor(
        () => "fixture",
        (cwd, args) =>
          Effect.gen(function* () {
            starts.push(cwd);
            if (stalled && cwd === project) {
              yield* Deferred.succeed(started, undefined);
              return yield* Effect.never;
            }
            return args[0] === "rev-parse" ? cwd : branch;
          }),
        documents
      );
      const first = yield* Effect.forkChild(locate(project));
      yield* Deferred.await(started);
      expect(yield* locate(other)).toEqual({ host: "fixture", cwd: other });
      const independent = documents + "-old/repo";
      expect((yield* locate(independent)).branch).toBe("fresh");
      yield* TestClock.adjust(250);
      expect((yield* Fiber.join(first)).repo).toBeUndefined();
      const nested = documents + "//folder/../two";
      expect(yield* locate(nested)).toEqual({ host: "fixture", cwd: nested });
      yield* TestClock.adjust("30 seconds");
      expect(starts).toEqual([project, independent, independent]);
      const retry = yield* Effect.forkChild(locate(project));
      yield* TestClock.adjust("250 millis");
      expect((yield* Fiber.join(retry)).repo).toBeUndefined();
      stalled = false;
      yield* TestClock.adjust("4 minutes");
      expect((yield* locate(other)).repo).toBeUndefined();
      expect(starts.length).toBe(4);
      yield* TestClock.adjust("1 minute");
      expect((yield* locate(other)).branch).toBe("fresh");
      branch = "switched";
      expect((yield* locate(other)).branch).toBe("switched");
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("an interrupted lookup pauses retries, ordinary absence stays local and a branch timeout keeps the root", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const locate = makeOriginFor(
        () => "fixture",
        (cwd, args) =>
          Effect.gen(function* () {
            if (cwd === documents) {
              yield* Deferred.succeed(started, undefined);
              return yield* Effect.never;
            }
            if (cwd === other) return undefined;
            return args[0] === "rev-parse" ? project : yield* Effect.never;
          }),
        documents
      );
      const child = yield* Effect.forkChild(locate(documents));
      yield* Deferred.await(started);
      yield* Fiber.interrupt(child);
      const result = yield* Fiber.await(child);
      expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true);
      expect((yield* locate(project)).repo).toBeUndefined();
      yield* TestClock.adjust("30 seconds");
      expect((yield* locate(other)).repo).toBeUndefined();
      const read = yield* Effect.forkChild(locate(project));
      yield* TestClock.adjust(250);
      expect(yield* Fiber.join(read)).toEqual({ host: "fixture", cwd: project, repo: project });
      expect((yield* locate(project)).repo).toBeUndefined();
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("one proven directory gets fresh Git fields without resetting a sibling's delay", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const roots: string[] = [];
      let branch: string | undefined;
      let stall = false;
      let missingRoot = false;
      const locate = makeOriginFor(
        () => "fixture",
        (cwd, args) =>
          Effect.gen(function* () {
            if (args[0] === "branch") return branch;
            roots.push(cwd);
            if (cwd === other && missingRoot) return undefined;
            return stall ? yield* Effect.never : cwd;
          }),
        documents
      );
      const timeout = Effect.gen(function* () {
        stall = true;
        const child = yield* Effect.forkChild(locate(project));
        yield* TestClock.adjust(250);
        expect((yield* Fiber.join(child)).repo).toBeUndefined();
        stall = false;
      });
      expect(yield* locate(other)).toEqual({ host: "fixture", cwd: other, repo: other });
      yield* timeout;
      branch = "new";
      expect((yield* locate(other)).branch).toBe("new");
      expect((yield* locate(other + "/.")).repo).toBeUndefined();
      expect((yield* locate(project)).repo).toBeUndefined();
      yield* TestClock.adjust("30 seconds");
      branch = "switched";
      expect((yield* locate(other)).branch).toBe("switched");
      yield* timeout;
      yield* TestClock.adjust("4 minutes");
      expect((yield* locate(project)).repo).toBeUndefined();
      missingRoot = true;
      expect(yield* locate(other)).toEqual({ host: "fixture", cwd: other });
      missingRoot = false;
      expect(roots).toEqual([other, project, other, other, project, other]);

      // Losing the root revokes the exception without moving the five-minute retry.
      yield* TestClock.adjust(59_999);
      expect((yield* locate(other)).repo).toBeUndefined();
      expect((yield* locate(project)).repo).toBeUndefined();
      expect(roots).toHaveLength(6);
      yield* TestClock.adjust(1);
      expect((yield* locate(project)).repo).toBe(project);
      expect((yield* locate(other)).branch).toBe("switched");
    }).pipe(Effect.provide(TestClock.layer()))
  ));

for (const failure of ["deadline", "interrupt"] as const) {
  test(`a sibling ${failure} closes the exception for all Documents writes`, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const roots: string[] = [];
        let stalled = false;
        const locate = makeOriginFor(
          () => "fixture",
          (cwd, args) =>
            Effect.gen(function* () {
              if (args[0] === "branch") return undefined;
              roots.push(cwd);
              return stalled ? yield* Effect.never : cwd;
            }),
          documents
        );
        expect((yield* locate(other)).repo).toBe(other);
        stalled = true;
        const first = yield* Effect.forkChild(locate(project));
        yield* TestClock.adjust(250);
        yield* Fiber.join(first);
        const sibling = yield* Effect.forkChild(locate(other));
        yield* TestClock.adjust(1);
        expect(roots).toEqual([other, project, other]);
        expect((yield* locate(other)).repo).toBeUndefined();
        if (failure === "interrupt") yield* Fiber.interrupt(sibling);
        else {
          yield* TestClock.adjust(249);
          expect((yield* Fiber.join(sibling)).repo).toBeUndefined();
        }
        stalled = false;
        yield* TestClock.adjust("4 minutes");
        for (const cwd of [other, project, documents + "/three"]) {
          expect((yield* locate(cwd)).repo).toBeUndefined();
        }
        expect(roots).toHaveLength(3);
        yield* TestClock.adjust("1 minute");
        expect((yield* locate(other)).repo).toBe(other);
      }).pipe(Effect.provide(TestClock.layer()))
    ));
}

test("a failed equivalent spelling revokes an exact directory allowance", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const alias = documents + "//folder/../two/";
      const locate = makeOriginFor(
        () => "fixture",
        (cwd) => (cwd === alias ? Effect.never : Effect.succeed(cwd)),
        documents
      );
      expect((yield* locate(other)).repo).toBe(other);
      const child = yield* Effect.forkChild(locate(alias));
      yield* TestClock.adjust(250);
      yield* Fiber.join(child);
      expect((yield* locate(other)).repo).toBeUndefined();
    }).pipe(Effect.provide(TestClock.layer()))
  ));
