import { type Commands, participantTopic } from "@agent-bus/plugin-participant";
import { type Entrypoint, startApp } from "@habitat-ai/sdk/app";
import type { LoweredCliCommand } from "@habitat-ai/sdk/runtime/harnesses";
import { Effect } from "effect";
import { BusCallError } from "../../../src/client.ts";
import { harness } from "../runtime/processes";

function refusal(error: unknown) {
  if (
    error instanceof Error &&
    "defined" in error &&
    error.defined === true &&
    "code" in error &&
    error.code === "BUS_CALL"
  ) {
    return new BusCallError({ message: error.message });
  }
  throw error;
}

// Effect CLI has already parsed the arguments. Bind only the selected command
// and keep the application alive through interruption and provider release.
export function invoke<K extends keyof Commands>(
  entrypoint: Entrypoint,
  command: K,
  input: Commands[K],
  appRoot: string
) {
  return Effect.suspend(() => {
    let selected: LoweredCliCommand | undefined;
    const start = () =>
      startApp(entrypoint, {
        sources: { appRoot },
        integrations: [
          {
            surface: "cli/commands",
            harness: {
              id: harness,
              roles: ["cli"],
              surfaces: ["cli/commands"],
              async mount({ mountReadyPayloads }) {
                const [mount] = mountReadyPayloads;
                if (
                  !mount ||
                  mountReadyPayloads.length !== 1 ||
                  mount.capability !== participantTopic.capability ||
                  mount.instance !== participantTopic.instance
                )
                  throw new Error("Unexpected participant topic.");
                const commands = mount.payload.filter(
                  (item) =>
                    item.ref.commandId === command && item.ref.ownerId === mount.pluginOwnerId
                );
                if (commands.length !== 1)
                  throw new Error("Missing or ambiguous participant command.");
                selected = commands[0];
                return {
                  stop: async () => {
                    selected = undefined;
                  },
                };
              },
            },
          },
        ],
        finalization: { policy: "waitForNativeStop", deadlineMs: 5000 },
      });
    return Effect.acquireUseRelease(
      Effect.promise(start),
      () =>
        Effect.tryPromise({
          try: (signal) => {
            if (!selected) throw new Error("No participant command mounted.");
            return selected.invoke(input, { signal });
          },
          catch: refusal,
        }).pipe(Effect.asVoid),
      (started) => Effect.promise(() => started.stop())
    );
  });
}
