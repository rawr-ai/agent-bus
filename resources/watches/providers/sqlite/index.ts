import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Effect } from "effect";
import { watchesResource } from "../../runtime.ts";
import { SqliteWatchStore } from "./store";

export {
  initializeWatchAuthority,
  MAX_WATCH_DB_BYTES,
  MAX_WATCH_ROWS,
  SqliteWatchStore,
  watchAuthorityPath,
} from "./store";

export const watchProvider = (options: ConstructorParameters<typeof SqliteWatchStore>[0]) =>
  defineRuntimeProvider({
    id: "bus.watches.sqlite",
    title: "Existing watch authority",
    provides: watchesResource,
    requires: [],
    build: () =>
      providerFx.acquireRelease({
        acquire: Effect.try(() => new SqliteWatchStore(options)),
        release: (watch) => Effect.promise(() => watch.close()),
      }),
  });
