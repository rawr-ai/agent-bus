import { type Entrypoint, startApp } from "@habitat-ai/sdk/app";
import type { LoweredCliCommand } from "@habitat-ai/sdk/runtime/harnesses";
import { Effect } from "effect";
import { harness } from "../runtime/processes";

// Effect CLI has already parsed the arguments. Bind only the selected command
// and keep the application alive through interruption and provider release.
export function invoke<E>(
  entrypoint: Entrypoint,
  topic: { readonly capability: string; readonly instance?: string | undefined },
  command: string,
  input: unknown,
  appRoot: string,
  refusal: (error: unknown) => E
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
                  mount.capability !== topic.capability ||
                  mount.instance !== topic.instance
                )
                  throw new Error("Unexpected CLI topic.");
                const commands = mount.payload.filter(
                  (item) =>
                    item.ref.commandId === command && item.ref.ownerId === mount.pluginOwnerId
                );
                if (commands.length !== 1) throw new Error("Missing or ambiguous CLI command.");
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
            if (!selected) throw new Error("No CLI command mounted.");
            return selected.invoke(input, { signal });
          },
          catch: refusal,
        }),
      (started) => Effect.promise(() => started.stop())
    );
  });
}
