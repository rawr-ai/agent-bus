/** Disposable owner. The parent supplies enrollment separately from the command. */

import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DispatchReturn } from "@agent-bus/protocol/wake";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Exit, Fiber, FileSystem, Scope } from "effect";
import { recordsAt } from "../resources/installation/providers/files/index.ts";
import { CodexError, type DaemonIssue } from "../resources/native/contract.ts";
import { makeAdmission } from "../resources/native/providers/codex/admission.ts";
import {
  codexConnections,
  ordinaryConnections,
} from "../resources/native/providers/codex/connections.ts";
import { defaultCodex } from "../resources/native/providers/codex/helper.ts";
import { helperAdmissions } from "../resources/native/providers/codex/helper-admission.ts";
import {
  ordinaryStore,
  recoverOrdinaryStore,
  switchStore,
} from "../resources/native/providers/codex/switch-store.ts";
import {
  type HomeObservation,
  retireHome,
} from "../services/bus/src/service/modules/wake/model/policy";
import { residentSwitch } from "../services/bus/src/service/modules/wake/model/policy/switch.ts";
import type { Deps } from "../services/station/src/client.ts";

export const installation = "00000000-0000-4000-8000-000000000001";
export const openWriter = (
  root: string,
  generation: string,
  observe: () => HomeObservation | undefined,
  crash = false
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(BunFileSystem.layer));
      const files = recordsAt(root, fs);
      const gate = makeAdmission();
      const key = {
        installation,
        instanceId: "desk",
        oldGenerationId: generation,
        admission: gate.admission,
      };
      const decide = yield* retireHome(
        {
          ...files,
          publishHome: (slot, bytes) =>
            files.publishHome(slot, bytes).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (crash) process.kill(process.pid, "SIGKILL");
                })
              )
            ),
        },
        key,
        (use) => use(observe())
      );
      return { decide, gate, files };
    })
  );

export function helperDescriptor(state: string, instance: string, home: string) {
  const pin = (path: string) => {
    const { dev, ino, birthtimeNs } = lstatSync(path, { bigint: true });
    return { path, dev: String(dev), ino: String(ino), birthtimeNs: String(birthtimeNs) };
  };
  const lock = (name: string) => {
    const path = join(state, name);
    writeFileSync(path, "", { flag: "wx", mode: 0o600 });
    return pin(path);
  };
  return {
    protocol: 1,
    instance,
    home: pin(home),
    state: pin(state),
    gate: lock(instance + ".helpers.gate"),
    lifetime: lock(instance + ".helpers.lock"),
    intent: join(state, instance + ".switch.json"),
  };
}

// Independent open descriptions, never a lock upgrade. Darwin sys/fcntl.h defines
// O_SHLOCK and O_EXLOCK, which node:fs does not expose by name.
export function availableLock(path: string, kind: "shared" | "exclusive") {
  const flags = constants.O_RDWR | constants.O_NONBLOCK | (kind === "shared" ? 0x10 : 0x20);
  try {
    closeSync(openSync(path, flags));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EAGAIN") return false;
    throw error;
  }
}

/** A synthetic queue peer which can stay at a request barrier after its writer dies.
 * Its test owner controls that barrier independently of the writer's RPC pipes. */
export function installQueuePeer(
  root: string,
  journey?: { busDir: string; interrupted: readonly string[] }
) {
  const script = `#!${process.execPath}
import { appendFileSync, existsSync, fstatSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const root = ${JSON.stringify(root)};
const log = (event) => appendFileSync(join(root, "events"), event + "\\n");
log("launch");
const inherited = fstatSync(3, { bigint: true });
const managed = join(root, "Library/Application Support/CodexInstanceManager", "desk.helpers.lock");
const journey = ${JSON.stringify(journey ?? null)};
const station = journey || existsSync(join(root, "codex-ordinary"));
const mode = journey ? "journey" : station ? readFileSync(join(root, "mode"), "utf8") : "";
const posted = join(root, "posted");
const lock = statSync(existsSync(managed) ? managed : join(journey?.busDir ?? root, station ? "codex-ordinary" : "codex-switch", "helper.lock"), { bigint: true });
if (lock.dev !== inherited.dev || lock.ino !== inherited.ino || process.argv[2] !== "app-server") process.exit(2);
for await (const line of console) {
  if (!line.trim()) continue;
  if (mode.startsWith("partial") && line.endsWith('"params":')) {
    log("partial " + JSON.parse(line + 'null}').method);
    process.exit(0);
  }
  const { id, method, params } = JSON.parse(line);
  log(method);
  if (method === "initialized") continue;
  let result;
  if (method === "initialize") result = { codexHome: process.env.CODEX_HOME };
  else if (journey) {
    appendFileSync(join(root, "requests"), JSON.stringify({ pid: process.pid, id, method, params }) + "\\n");
    const threadId = params.threadId;
    if (!threadId || typeof threadId !== "string") process.exit(6);
    const name = encodeURIComponent(threadId);
    const file = join(root, "items-" + name);
    const items = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    const save = (next) => {
      const pending = file + "." + process.pid;
      writeFileSync(pending, JSON.stringify(next));
      renameSync(pending, file);
    };
    if (method === "thread/read") {
      const path = join(root, ".codex", "rollout-" + name + ".jsonl");
      const status = journey.interrupted.includes(threadId)
        ? { type: "turn_aborted", reason: "interrupted" } : { type: "task_complete" };
      writeFileSync(path, [
        { type: "session_meta", payload: { id: threadId } },
        { type: "event_msg", payload: { type: "thread_settings_applied", thread_id: threadId,
          thread_settings: { approval_policy: "never", collaboration_mode: { mode: "default" },
            active_permission_profile: { id: ":read-only" } } } },
        { type: "event_msg", payload: status },
      ].map((row) => JSON.stringify(row)).join("\\n") + "\\n");
      result = { thread: { id: threadId, path, historyMode: "legacy" } };
    } else if (method === "thread/queue/list") {
      result = { data: items, nextCursor: null };
    } else if (method === "thread/queue/add") {
      const queuedSubmission = { id: Bun.randomUUIDv7(), input: params.input, clientUserMessageId: params.clientUserMessageId };
      save([...items, queuedSubmission]);
      result = { queuedSubmission };
    } else if (method === "thread/queue/delete") {
      const next = items.filter((item) => item.id !== params.queuedSubmissionId);
      if (next.length !== items.length - 1) process.exit(7);
      save(next);
      result = { deleted: true };
    } else process.exit(6);
  } else if (method === "thread/queue/list" && station) {
    result = { data: existsSync(posted) ? [JSON.parse(readFileSync(posted, "utf8"))] : [], nextCursor: null };
  } else if (method === "thread/queue/list" || (station && method === "thread/queue/add")) {
    if ((!station || mode === "orphan") && !existsSync(join(root, "finish"))) {
      writeFileSync(join(root, "paused"), String(process.pid), { flag: "wx" });
      const deadline = Date.now() + 15000;
      while (!existsSync(join(root, "finish"))) {
        // The test owner outlives the deliberately killed writer. Its own
        // death must end this helper even if the barrier is never opened.
        try { process.kill(${process.pid}, 0); } catch { process.exit(4); }
        if (Date.now() >= deadline) process.exit(5);
        await Bun.sleep(10);
      }
      if (!station) process.exit(0);
    }
    if (station) {
      const queuedSubmission = { id: "native-item", input: params.input, clientUserMessageId: params.clientUserMessageId };
      writeFileSync(posted, JSON.stringify(queuedSubmission), { flag: "wx" });
      if (mode === "silent" || mode === "orphan") process.exit(0);
      result = { queuedSubmission };
    } else result = { data: [], nextCursor: null };
  } else if (station && method === "thread/queue/delete") {
    if (params.queuedSubmissionId !== "native-item") process.exit(7);
    unlinkSync(posted);
    result = { deleted: true };
  } else process.exit(6);
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
`;
  writeFileSync(join(root, "codex"), script, { flag: "wx", mode: 0o700 });
  return new Bun.CryptoHasher("sha256").update(script).digest("hex");
}

/** The test owns a fresh short HOME and the relocated application. No daemon
 * request consumes a queued item implicitly. Stop the socket before removing HOME. */
export async function stationCodexPeer(
  home: string,
  busDir: string,
  interrupted: readonly string[] = []
) {
  const { daemonFixture } = await import("./delivery.ts");
  const root = realpathSync.native(home);
  if (root === realpathSync.native(homedir())) throw new Error("Expected a disposable HOME");
  const codex = join(root, ".codex");
  const control = join(codex, "app-server-control");
  mkdirSync(control, { recursive: true, mode: 0o700 });
  installQueuePeer(root, { busDir, interrupted });
  const requests = join(root, "requests");
  const { standIn, ok } = daemonFixture(() => codex);
  const daemon = standIn(ok, join(control, "app-server-control.sock"));
  return {
    daemon,
    executable: join(root, "codex"),
    queue: (): Array<{
      pid: number;
      id: number;
      method: string;
      params: {
        threadId: string;
        clientUserMessageId?: string;
        queuedSubmissionId?: string;
        input?: { text: string }[];
      };
    }> =>
      existsSync(requests)
        ? readFileSync(requests, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [],
    items: (
      threadId: string
    ): Array<{ id: string; clientUserMessageId: string; input: { text: string }[] }> => {
      const file = join(root, "items-" + encodeURIComponent(threadId));
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    },
  };
}

// Only the disposable writer sees this fault. Let a real prefix reach the
// helper, then throw synchronously before the rest of the frame can be sent.
function partialFrame(executable: string, method: string) {
  Bun.spawn = new Proxy(Bun.spawn, {
    apply(spawn, receiver, args) {
      const child = Reflect.apply(spawn, receiver, args);
      if (args[0][0] === executable) {
        const sink = child.stdin;
        const write = sink.write.bind(sink);
        Object.defineProperty(sink, "write", {
          value: (line: string) => {
            if (!line.includes(JSON.stringify(method))) return write(line);
            write(line.slice(0, line.indexOf('"params":') + 9));
            sink.flush();
            throw new Error("partial fixture write");
          },
        });
      }
      return child;
    },
  });
}

export const ordinaryThread = "018ff9a0-ae34-73a0-8a5a-27f03dc0ab27";

function dispatchWriter(root: string, mode: string) {
  return Effect.scoped(
    Effect.gen(function* () {
      const { createClient } = yield* Effect.promise(
        () => import("../services/station/src/client.ts")
      );
      const folder = join(root, "codex-ordinary");
      const executable = join(root, "codex");
      const retired: DispatchReturn[] = [];
      const retire = (terminal: DispatchReturn) =>
        Effect.sync(() => {
          retired.push(terminal);
          if (mode === "lost-retirement") return { status: "UNKNOWN" as const };
          return { status: "CLOSED" as const };
        });
      if (mode === "recover") {
        const opened = yield* Effect.result(recoverOrdinaryStore(folder, installation));
        if (opened._tag === "Failure") return { status: "unavailable" };
        const { dispatch } = createClient({ store: opened.success, authority: { retire } });
        const remaining = yield* Effect.promise(() => dispatch.outstanding());
        if (remaining.status !== "ok" || !remaining.actions[0]) return remaining;
        const action = remaining.actions[0];
        const result = yield* Effect.promise(() => dispatch.retire(action));
        return { result, action, retired };
      }
      const store = yield* ordinaryStore(
        folder,
        installation,
        readFileSync(join(root, "pin"), "utf8")
      );
      writeFileSync(join(root, "mode"), mode);
      if (mode.startsWith("partial"))
        partialFrame(
          executable,
          mode === "partial-delete" ? "thread/queue/delete" : "thread/queue/add"
        );
      const native = ordinaryConnections(
        store,
        executable,
        yield* Effect.scope,
        mode === "orphan" ? undefined : "example"
      );
      if (!native.admission || native.enrolled) throw new Error("expected ordinary provider");
      let action: "add" | "remove" = "add";
      let decisions = 0;
      const marks = () => (action === "add" ? ["a".repeat(64)] : []);
      const authority: Deps["authority"] = {
        observe: () => Effect.succeed({ status: "ACTION", action, marks: marks(), prior: null }),
        decide: (key) =>
          Effect.sync(() => {
            decisions++;
            writeFileSync(join(root, "grant"), JSON.stringify(key));
            return { status: "GRANTED", key, marks: marks() };
          }),
        retire,
      };
      let issue: DaemonIssue | undefined;
      const { dispatch } = createClient({
        authority,
        attachIssue: (callback) => {
          issue = callback;
        },
        route: {
          kind: "ordinary",
          store,
          native,
          binding: {
            address: "codex/ordinary",
            session: ordinaryThread,
            installation,
            runtime: "codex",
            run: Bun.randomUUIDv7(),
            incarnation: "test",
          },
          joinId: Bun.randomUUIDv7(),
          threadId: ordinaryThread,
          current: () => true,
          generation: "boot",
        },
      });
      if (mode === "lost-retirement") {
        if (!issue) throw new Error("Missing ordinary daemon issue");
        const result = yield* Effect.result(native.daemon.borrow(ordinaryThread, issue));
        return {
          result: result._tag === "Failure" ? result.failure.method : result.success,
          decisions,
          retired,
        };
      }
      const add = yield* Effect.promise(() => dispatch.dispatch());
      action = "remove";
      const remove =
        mode === "confirmed" || mode === "partial-delete"
          ? yield* Effect.promise(() => dispatch.dispatch())
          : undefined;
      yield* native.admission.close;
      return { add, remove, drained: yield* native.admission.drained, retired };
    })
  );
}

function inspectWriter(root: string, mode: string, request: unknown) {
  return Effect.scoped(
    Effect.gen(function* () {
      const folder = join(root, "codex-switch");
      const executable = join(root, "codex");
      if (mode === "helper-managed") {
        const select = helperAdmissions(JSON.parse(readFileSync(join(root, "selection"), "utf8")));
        if (!select) throw new Error("Missing fixture admission");
        const defaultHome = join(root, ".codex");
        const native = codexConnections(executable, yield* Effect.scope, {
          defaultHome,
          status: undefined,
          helper: select(defaultHome, "desk"),
        });
        const result = yield* Effect.result(
          Effect.flatMap(native.openQueue, (queue) => queue.list("thread"))
        );
        return {
          outcome: result._tag,
          deferred: result._tag === "Failure" ? result.failure.helperDeferred : undefined,
        };
      }
      const opened = yield* Effect.result(switchStore(folder, installation));
      if (opened._tag === "Failure") return { outcome: "unavailable" };
      const writer = residentSwitch(opened.success);
      const scope = yield* Effect.scope;
      writer.control.attach((activity) => codexConnections(executable, scope, undefined, activity));
      if (mode === "helper-hold") return yield* writer.handle(request);
      const inspect = Effect.scoped(
        Effect.flatMap(writer.control.current().openQueue, (queue) => queue.list("thread"))
      );
      if (mode === "helper-lock" || mode === "helper-executable") {
        // Exercise the same, already-admitted provider before and after replacement.
        yield* inspect;
        const lock = mode === "helper-lock";
        const file = lock ? join(folder, "helper.lock") : executable;
        const contents = readFileSync(file, "utf8");
        renameSync(file, file + ".old");
        writeFileSync(file, lock ? contents : contents + "\n// changed executable\n", {
          flag: "wx",
          mode: lock ? 0o600 : 0o700,
        });
      }
      const result = yield* Effect.result(inspect);
      return { outcome: result._tag };
    })
  );
}

// Only this disposable process can substitute the stand-in for the selected package.
const stationLifetime = Effect.fnUntraced(function* (root: string, interrupted: string) {
  const { openOrdinaryNative } = yield* Effect.promise(
    () => import("../resources/native/providers/codex/index.ts")
  );
  const helper = defaultCodex();
  Bun.spawn = new Proxy(Bun.spawn, {
    apply(spawn, receiver, args) {
      if (args[0][0] !== helper || args[0][1] !== "app-server")
        throw new Error("Unexpected executable");
      return Reflect.apply(spawn, receiver, [[join(root, "codex"), ...args[0].slice(1)], args[1]]);
    },
  });
  const open = openOrdinaryNative(root, installation);
  const rejected = Effect.scoped(open).pipe(
    Effect.result,
    Effect.map((r) => r._tag === "Failure")
  );
  process.env.CODEX_HOME = root;
  const wrongHome = yield* rejected;
  delete process.env.CODEX_HOME;
  const conflict = join(root, "codex-switch", "enrolled");
  mkdirSync(join(root, "codex-switch"));
  writeFileSync(conflict, "");
  const enrolled = yield* rejected;
  unlinkSync(conflict);
  const owner = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void)
  );
  const { store, native } = yield* Scope.provide(open, owner);
  const admission = native.admission;
  if (!admission) throw new Error("Missing admission");
  const caller = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void)
  );
  const queue = yield* Scope.provide(native.openQueue, caller);
  if (!queue.ordinary?.boundTo(store)) throw new Error("Mismatched ordinary queue");
  yield* queue.list(ordinaryThread);
  const eligible = yield* (yield* queue.rollout(ordinaryThread)).inspect;
  const stopped = yield* (yield* queue.rollout(interrupted)).inspect;
  const borrowed = yield* native.daemon.borrow(ordinaryThread, () => Effect.succeed(() => true));
  const closing = yield* Effect.forkChild(Scope.close(owner, Exit.void), {
    startImmediately: true,
  });
  while (!admission.isClosed()) yield* Effect.yieldNow;
  const draining = !admission.isDrained() && store.current(store.defaultHome) && (yield* rejected);
  const late = yield* Effect.result(Effect.scoped(native.openQueue));
  yield* Scope.close(caller, Exit.void);
  yield* Fiber.join(closing);
  const released = admission.isDrained() && !store.current(store.defaultHome);
  const reopened = yield* open;
  return {
    wrongHome,
    enrolled,
    eligible,
    stopped,
    borrowed,
    draining,
    late: late._tag,
    released,
    sameOriginal: reopened.store.identity === store.identity,
  };
}, Effect.scoped);

// Keep the socket and shutdown barriers in one disposable process. A forced
// close leaves the visitor joined so the borrower's abandonment timer cannot help.
const stationHandback = Effect.fnUntraced(function* (root: string, late: boolean) {
  const { openOrdinaryNative } = yield* Effect.promise(
    () => import("../resources/native/providers/codex/index.ts")
  );
  const { daemonFixture } = yield* Effect.promise(() => import("./delivery.ts"));
  const home = join(root, ".codex");
  const control = join(home, "app-server-control");
  mkdirSync(control);
  const sent = Promise.withResolvers<void>();
  const handback = Promise.withResolvers<void>();
  const { standIn } = daemonFixture(() => home);
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      standIn(
        (method) => {
          if (method === "thread/resume") sent.resolve();
          if (method === "thread/unsubscribe") handback.resolve();
          return "silent";
        },
        join(control, "app-server-control.sock")
      )
    ),
    (peer) => Effect.promise(() => peer.stop())
  );
  const owner = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void)
  );
  const open = openOrdinaryNative(root, installation);
  const { store, native } = yield* Scope.provide(open, owner);
  const admission = native.admission;
  if (!admission) throw new Error("Missing admission");
  const visitor = yield* Effect.forkChild(
    native.daemon.borrow(ordinaryThread, (action) =>
      action === "resume" ? Effect.succeed(() => true) : Effect.die("Unexpected start")
    )
  );
  yield* Effect.promise(() => sent.promise).pipe(Effect.timeout("2 seconds"));
  if (late) yield* Fiber.interrupt(visitor);
  const closing = yield* Effect.forkChild(Scope.close(owner, Exit.void), {
    startImmediately: true,
  });
  while (!admission.isClosed()) yield* Effect.yieldNow;
  if (late) {
    server.late[0]!();
    yield* Effect.promise(() => handback.promise).pipe(Effect.timeout("2 seconds"));
    if (
      closing.pollUnsafe() ||
      !store.current(home) ||
      (yield* Effect.result(Effect.scoped(open)))._tag !== "Failure"
    )
      throw new Error("Journal released before unsubscribe");
    server.late[1]!();
  }
  yield* Fiber.join(closing).pipe(Effect.timeout("8 seconds"));
  yield* server.disconnected;
  const resumed = (yield* admission.drained).resumes;
  const reopened = yield* open;
  return {
    methods: server.frames
      .filter((r) => r.params?.threadId)
      .map((r) => [r.method, r.params?.threadId]),
    unanswered: resumed,
    released: !store.current(home),
    sameOriginal: reopened.store.identity === store.identity,
  };
}, Effect.scoped);

if (import.meta.main) {
  const [root, evidence, request] = process.argv.slice(2);
  if (!root || !evidence || !request) throw new Error("missing disposable writer input");
  if (
    evidence === "ordinary-home" ||
    evidence === "ordinary-with-status" ||
    evidence === "ordinary-sibling"
  ) {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Effect.scope;
          const executable = join(root, "codex");
          const status =
            evidence === "ordinary-with-status" ? { instance: "desk", executable } : undefined;
          const selection =
            evidence === "ordinary-sibling"
              ? helperAdmissions(JSON.parse(readFileSync(join(root, "selection"), "utf8")))
              : undefined;
          if (evidence === "ordinary-sibling" && !selection)
            throw new Error("Missing sibling selection");
          const native = codexConnections(executable, scope, {
            defaultHome: request,
            status,
            helper: selection?.(request, undefined),
          });
          const queue = yield* Effect.result(native.openQueue);
          const daemon = yield* Effect.result(native.daemon.borrow("t-1"));
          return [
            queue._tag === "Failure" ? queue.failure.method : "open",
            daemon._tag === "Failure" ? daemon.failure.method : daemon.success,
          ];
        })
      )
    );
    console.log(JSON.stringify(result));
  } else if (evidence === "station-lifetime") {
    console.log(JSON.stringify(await Effect.runPromise(stationLifetime(root, request))));
  } else if (evidence === "helper-station-late" || evidence === "helper-station-forced") {
    console.log(
      JSON.stringify(
        await Effect.runPromise(stationHandback(root, evidence === "helper-station-late"))
      )
    );
  } else if (evidence.startsWith("helper-dispatch-")) {
    console.log(
      JSON.stringify(
        await Effect.runPromise(dispatchWriter(root, evidence.slice("helper-dispatch-".length)))
      )
    );
  } else if (evidence.startsWith("helper-")) {
    console.log(
      JSON.stringify(await Effect.runPromise(inspectWriter(root, evidence, JSON.parse(request))))
    );
  } else if (evidence === "open-scope" || evidence === "recover-scope") {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* switchStore(join(root, "codex-switch"), installation);
          const writer = residentSwitch(store);
          writer.control.attach((activity) => {
            const denied = Effect.fail(
              new CodexError({ method: "fixture", message: "No native calls" })
            );
            const gate = makeAdmission(activity);
            if (evidence === "open-scope" && !activity.enter())
              throw new Error("admission unexpectedly refused");
            if (evidence === "recover-scope" && !gate.admission.isClosed())
              throw new Error("lost the predecessor fence");
            return {
              admission: gate.admission,
              openQueue: denied,
              daemon: { borrow: () => denied },
            };
          });
          const result = yield* writer.handle(JSON.parse(request));
          if (evidence === "open-scope" && result.phase === "draining")
            process.kill(process.pid, "SIGKILL");
          return result;
        })
      )
    );
    console.log(JSON.stringify(result));
  } else {
    const proof: HomeObservation = JSON.parse(evidence);
    const { decide } = await openWriter(root, proof.oldGenerationId, () => proof, true);
    await Effect.runPromise(decide(JSON.parse(request)));
    throw new Error("expected process death before reply");
  }
}
