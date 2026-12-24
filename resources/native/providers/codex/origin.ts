import { hostname } from "node:os";
import { Origin } from "@agent-bus/protocol/messages";
import { Duration, Effect } from "effect";

/** Optional origin metadata must not hold the address lock for seconds
 * when the OS stalls Git while opening a working directory. */
const GIT_TIMEOUT = Duration.millis(250);

/**
 * Runs git in a directory, or returns undefined when it is not a repo, no
 * longer exists, or takes longer than GIT_TIMEOUT.
 */
const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.tryPromise(async (signal) => {
    const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "ignore", signal });
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    const text = out.trim();
    return code === 0 && text !== "" ? text : undefined;
  }).pipe(
    Effect.timeout(GIT_TIMEOUT),
    Effect.orElseSucceed(() => undefined)
  );

/**
 * Where an entry was written: this machine, and the session's directory with
 * its repo and branch. They are optional metadata for queries: a branch can't
 * be recovered once its worktree or branch is gone.
 */
export const originFor = Effect.fn("Bus.originFor")(function* (
  cwd: string | undefined,
  hostOf = hostname
) {
  if (cwd === undefined) return new Origin({ host: hostOf() });
  const repo = yield* git(cwd, ["rev-parse", "--show-toplevel"]);
  const branch = repo === undefined ? undefined : yield* git(cwd, ["branch", "--show-current"]);
  return new Origin({
    host: hostOf(),
    cwd,
    ...(repo === undefined ? {} : { repo }),
    ...(branch === undefined ? {} : { branch }),
  });
});
