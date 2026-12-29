/** Disposable owner. The parent supplies enrollment separately from the command. */

import { join } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem } from "effect";
import { recordsAt } from "../resources/installation/providers/files/index.ts";
import { CodexError } from "../resources/native/contract.ts";
import { makeAdmission } from "../resources/native/providers/codex/admission.ts";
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

if (import.meta.main) {
  const [root, evidence, request] = process.argv.slice(2);
  if (!root || !evidence || !request) throw new Error("missing disposable writer input");
  if (evidence === "open-scope" || evidence === "recover-scope") {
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
