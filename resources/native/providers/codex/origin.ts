import { homedir, hostname } from "node:os";
import { join, sep } from "node:path";
import { Origin } from "@agent-bus/protocol/messages";
import { Clock, Effect, Option, Semaphore } from "effect";

const GIT_TIMEOUT_MS = 250;
const RETRY_MS = [30_000, 300_000, 3_600_000] as const;

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.tryPromise(async (signal) => {
    const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "ignore", signal });
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    const text = out.trim();
    return code === 0 && text !== "" ? text : undefined;
  }).pipe(Effect.orElseSucceed(() => undefined));

/**
 * Killing Git bounds the write, but a macOS Documents approval may still occupy
 * a system worker. Share the probe and retry budget across that folder's repos
 * for this provider's lifetime. Never reuse a previous write's Git metadata.
 */
export const makeOriginFor = (
  hostOf = hostname,
  run = git,
  documents = process.platform === "darwin" ? join(homedir(), "Documents") : undefined
) => {
  const probe = Semaphore.makeUnsafe(1);
  let retryAt = 0;
  let stage = 0;
  // Only the exact last working directory may try during a shared pause. A
  // failure under an equivalent spelling must also revoke that allowance.
  let proven: string | undefined;
  const matches = (path: string) => proven !== undefined && join(proven, ".") === path;
  const pause = (path: string) =>
    Effect.gen(function* () {
      if (matches(path)) proven = undefined;
      retryAt = (yield* Clock.currentTimeMillis) + RETRY_MS[stage]!;
      stage = Math.min(stage + 1, RETRY_MS.length - 1);
    });

  return Effect.fn("Bus.originFor")(function* (cwd: string | undefined) {
    const host = hostOf();
    if (cwd === undefined) return new Origin({ host });
    const path = join(cwd, "."); // Normalize dot segments and trailing separators.
    const guarded =
      documents !== undefined && (path === documents || path.startsWith(documents + sep));

    const lookup = Effect.gen(function* () {
      const root = yield* Effect.timeoutOption(
        run(cwd, ["rev-parse", "--show-toplevel"]),
        GIT_TIMEOUT_MS
      );
      const repo = Option.getOrUndefined(root);
      const head =
        repo === undefined
          ? Option.some(undefined)
          : yield* Effect.timeoutOption(run(cwd, ["branch", "--show-current"]), GIT_TIMEOUT_MS);
      const branch = Option.getOrUndefined(head);
      if (Option.isNone(root) || Option.isNone(head)) {
        if (guarded) yield* pause(path);
        yield* Effect.annotateCurrentSpan("origin.git", "deadline");
      } else if (guarded && repo !== undefined) {
        // The same healthy sibling says nothing about recovery, even after expiry.
        if (!matches(path)) {
          stage = 0;
          retryAt = 0;
        }
        proven = cwd;
      } else if (guarded && matches(path)) {
        proven = undefined;
      }
      return new Origin({
        host,
        cwd,
        ...(repo === undefined ? {} : { repo }),
        ...(branch === undefined ? {} : { branch }),
      });
    });
    if (!guarded) return yield* lookup;
    const attempt = yield* Effect.gen(function* () {
      if (proven !== cwd && (yield* Clock.currentTimeMillis) < retryAt) {
        yield* Effect.annotateCurrentSpan("origin.git", "cooldown");
        return new Origin({ host, cwd });
      }
      return yield* lookup.pipe(Effect.onInterrupt(() => pause(path)));
    }).pipe(probe.withPermitsIfAvailable(1));
    if (Option.isSome(attempt)) return attempt.value;
    yield* Effect.annotateCurrentSpan("origin.git", "busy");
    return new Origin({ host, cwd });
  });
};
