import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Effect } from "effect";
import { WatchAuthority } from "../../../../src/private-web/watch-authority.ts";
import { watchesResource } from "../../runtime.ts";

export const watchProvider = (options: ConstructorParameters<typeof WatchAuthority>[0]) =>
  defineRuntimeProvider({
    id: "bus.watches.sqlite",
    title: "Existing watch authority",
    provides: watchesResource,
    requires: [],
    build: () =>
      providerFx.acquireRelease({
        acquire: Effect.try(() => new WatchAuthority(options)),
        release: (watch) => Effect.promise(() => watch.close()),
      }),
  });
