import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Deferred, Effect, Schema, type Scope } from "effect";
import { CodexError, type RetirementGuard, type RetirementRequest } from "../../contract.ts";

const limit = 8192;
const refused = () =>
  new CodexError({ method: "retirement", message: "Cannot verify the current CIM guard" });

const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    phase: Schema.Literals(["guarded", "commit"]),
    caseId: digest,
    cohortId: digest,
  }),
  { onExcessProperty: "error" }
);

function identity(unix: string) {
  const file = lstatSync(unix);
  if (
    !file.isSocket() ||
    file.nlink !== 1 ||
    file.uid !== process.getuid?.() ||
    (file.mode & 0o777) !== 0o600
  )
    throw refused();
  return `${file.dev}:${file.ino}`;
}

function open(root: string, request: RetirementRequest) {
  const unix = join(root, "retirement.sock");
  if (!isAbsolute(root) || Buffer.byteLength(unix) > 103) throw refused();
  const original = identity(unix);
  const {
    installation,
    home,
    instanceId,
    oldGenerationId,
    attemptId,
    caseId,
    cohortId,
    challenge,
  } = request;
  const key = { caseId, cohortId };
  const begin = {
    version: 1,
    action: "begin",
    installation,
    home,
    instanceId,
    oldGenerationId,
    attemptId,
    ...key,
    challenge,
  };
  const guarded = Deferred.makeUnsafe<void, CodexError>();
  const commit = Deferred.makeUnsafe<void, CodexError>();
  let phase: "begin" | "guarded" | "ready" | "commit" | "closed" = "begin";
  let socket: Bun.Socket | undefined;
  const deadline = performance.now() + 15_000;
  const close = () => {
    if (phase === "closed") return;
    phase = "closed";
    clearTimeout(timer);
    socket?.terminate();
    Deferred.doneUnsafe(guarded, Effect.fail(refused()));
    Deferred.doneUnsafe(commit, Effect.fail(refused()));
  };
  const timer = setTimeout(close, 15_000);

  function current() {
    try {
      if (
        phase !== "closed" &&
        socket?.readyState === 1 &&
        performance.now() < deadline &&
        identity(unix) === original
      )
        return true;
    } catch {
      // Losing the named supervisor also invalidates a still-open connection.
    }
    close();
    return false;
  }

  function send(message: object) {
    try {
      const frame = Buffer.from(`${JSON.stringify(message)}\n`);
      if (current() && frame.length <= limit && socket?.write(frame) === frame.length) return;
    } catch {
      // Never retry a partial write or report the request contents.
    }
    close();
  }

  const frame = Buffer.alloc(limit);
  let size = 0;
  function receive(bytes: Buffer) {
    if ((phase !== "begin" && phase !== "ready") || !socket || size + bytes.length > limit)
      return close();
    const end = bytes.indexOf(10);
    bytes.copy(frame, size);
    size += bytes.length;
    if (end < 0) return size === limit ? close() : undefined;
    if (end !== bytes.length - 1) return close();
    try {
      const line = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        frame.subarray(0, size - 1)
      );
      size = 0;
      const reply = decode(JSON.parse(line));
      // Three identifier fields only. A fourth separator betrays a duplicate key.
      if (
        line.split(":").length !== 4 ||
        reply.phase !== (phase === "begin" ? "guarded" : "commit") ||
        reply.caseId !== caseId ||
        reply.cohortId !== cohortId ||
        !current()
      )
        return close();
      phase = reply.phase;
      // Give a queued FIN or an unsolicited second frame a chance to revoke the
      // reply before the writer acts on it. CIM retains exclusion across loss.
      const replyReady = phase === "guarded" ? guarded : commit;
      setTimeout(() => {
        if (current()) Deferred.doneUnsafe(replyReady, Effect.void);
      }, 0);
    } catch {
      close();
    }
  }

  void Bun.connect({
    unix,
    socket: {
      open(client) {
        if (phase === "closed") return client.terminate();
        socket = client;
        send(begin);
      },
      data: (_, bytes) => receive(bytes),
      end: close,
      error: close,
      close,
    },
  }).catch(close);

  const guard: RetirementGuard = {
    current,
    authorize: Effect.gen(function* () {
      if (phase !== "guarded") return yield* Effect.fail(refused());
      phase = "ready";
      send({ action: "ready", ...key });
      yield* Deferred.await(commit);
      if (!current()) return yield* Effect.fail(refused());
    }),
    done: Effect.sync(() => {
      if (phase === "commit") send({ action: "done", ...key });
      close();
    }),
  };
  return { close, guard, guarded };
}

/** Keep the same private supervisor connection through inspection and synchronous commit. */
export function retirement(
  root: string,
  request: RetirementRequest
): Effect.Effect<RetirementGuard, CodexError, Scope.Scope> {
  return Effect.gen(function* () {
    const session = yield* Effect.acquireRelease(
      Effect.try({ try: () => open(root, request), catch: refused }),
      ({ close }) => Effect.sync(close)
    );
    yield* Deferred.await(session.guarded);
    if (!session.guard.current()) return yield* Effect.fail(refused());
    return session.guard;
  });
}
