/** Disposable owner. The parent supplies enrollment separately from the command. */

import { closeSync, constants, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem } from "effect";
import { recordsAt } from "../resources/installation/providers/files/index.ts";
import { CodexError } from "../resources/native/contract.ts";
import { makeAdmission } from "../resources/native/providers/codex/admission.ts";
import { codexConnections } from "../resources/native/providers/codex/connections.ts";
import { switchStore } from "../resources/native/providers/codex/switch-store.ts";
import {
  type HomeObservation,
  retireHome,
} from "../services/bus/src/service/modules/wake/model/policy";
import { residentSwitch } from "../services/bus/src/service/modules/wake/model/policy/switch.ts";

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

// Independent open descriptions, never a lock upgrade. Darwin sys/fcntl.h defines
// O_SHLOCK and O_EXLOCK, which node:fs does not expose by name.
export function availableLock(root: string, kind: "shared" | "exclusive") {
  const flags = constants.O_RDWR | constants.O_NONBLOCK | (kind === "shared" ? 0x10 : 0x20);
  try {
    closeSync(openSync(join(root, "codex-switch", "helper.lock"), flags));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EAGAIN") return false;
    throw error;
  }
}

/** A synthetic queue peer which can stay at a list barrier after its writer dies.
 * Its test owner controls that barrier independently of the writer's RPC pipes. */
export function installQueuePeer(root: string) {
  const script = `#!${process.execPath}
import { appendFileSync, existsSync, fstatSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const root = ${JSON.stringify(root)};
const log = (event) => appendFileSync(join(root, "events"), event + "\\n");
log("launch");
const inherited = fstatSync(3, { bigint: true });
const lock = statSync(join(root, "codex-switch", "helper.lock"), { bigint: true });
if (lock.dev !== inherited.dev || lock.ino !== inherited.ino || process.argv[2] !== "app-server") process.exit(2);
for await (const line of console) {
  if (!line.trim()) continue;
  const { id, method } = JSON.parse(line);
  log(method);
  if (method === "initialized") continue;
  let result;
  if (method === "initialize") result = { codexHome: process.env.CODEX_HOME };
  else if (method === "thread/queue/list") {
    if (!existsSync(join(root, "finish"))) {
      writeFileSync(join(root, "paused"), String(process.pid), { flag: "wx" });
      const deadline = Date.now() + 15000;
      while (!existsSync(join(root, "finish"))) {
        // The test owner outlives the deliberately killed writer. Its own
        // death must end this helper even if the barrier is never opened.
        try { process.kill(${process.pid}, 0); } catch { process.exit(4); }
        if (Date.now() >= deadline) process.exit(5);
        await Bun.sleep(10);
      }
      process.exit(0);
    }
    result = { data: [], nextCursor: null };
  } else process.exit(6);
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
`;
  writeFileSync(join(root, "codex"), script, { flag: "wx", mode: 0o700 });
  return new Bun.CryptoHasher("sha256").update(script).digest("hex");
}

function inspectWriter(root: string, mode: string, request: unknown) {
  return Effect.scoped(
    Effect.gen(function* () {
      const folder = join(root, "codex-switch");
      const executable = join(root, "codex");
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

if (import.meta.main) {
  const [root, evidence, request] = process.argv.slice(2);
  if (!root || !evidence || !request) throw new Error("missing disposable writer input");
  if (evidence === "ordinary-home" || evidence === "ordinary-with-status") {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Effect.scope;
          const executable = join(root, "codex");
          const status =
            evidence === "ordinary-with-status" ? { instance: "desk", executable } : undefined;
          const native = codexConnections(executable, scope, { defaultHome: request, status });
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
