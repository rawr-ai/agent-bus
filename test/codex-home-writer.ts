/** Disposable owner. The parent supplies enrollment separately from the command. */
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem } from "effect";
import { recordsAt } from "../resources/installation/providers/files/index.ts";
import { makeAdmission } from "../resources/native/providers/codex/admission.ts";
import {
  type HomeObservation,
  retireHome,
} from "../services/bus/src/service/modules/wake/model/policy";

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
  const proof: HomeObservation = JSON.parse(evidence);
  const { decide } = await openWriter(root, proof.oldGenerationId, () => proof, true);
  await Effect.runPromise(decide(JSON.parse(request)));
  throw new Error("expected process death before reply");
}
