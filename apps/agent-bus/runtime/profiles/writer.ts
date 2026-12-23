import { memoryProvider } from "@agent-bus/coordination/providers/memory";
import { codexProvider } from "@agent-bus/native/providers/codex";
import { flureeProvider } from "@agent-bus/store/providers/fluree";
import { defineRuntimeProfile, providerSelection } from "@habitat-ai/sdk/runtime/profiles";
import type { Effect } from "effect";

export type WriterStore = Parameters<typeof flureeProvider>[0];

export const writerProfile = (
  store: WriterStore,
  codex: string | undefined,
  draining: Effect.Effect<void>
) =>
  defineRuntimeProfile({
    id: "writer",
    harnesses: ["mcp", "local"],
    providers: [
      providerSelection({ provider: flureeProvider(store, draining) }),
      providerSelection({ provider: memoryProvider(draining) }),
      providerSelection({ provider: codexProvider(codex) }),
    ],
  });
