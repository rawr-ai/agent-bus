import type { Pages } from "@agent-bus/pages/contract";
import { pagesResource } from "@agent-bus/pages/runtime";
import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Effect } from "effect";

export const borrowed = (pages: Pages) =>
  defineRuntimeProvider({
    id: "bus.pages.borrowed",
    title: "Borrowed viewer connection",
    provides: pagesResource,
    requires: [],
    build: () =>
      providerFx.acquireRelease({
        acquire: Effect.succeed(pages),
        release: () => Effect.void,
      }),
  });
