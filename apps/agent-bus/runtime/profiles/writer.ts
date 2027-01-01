import { memoryProvider } from "@agent-bus/coordination/providers/memory";
import { codexProvider } from "@agent-bus/native/providers/codex";
import { changesProvider, flureeProvider } from "@agent-bus/store/providers/fluree";
import { defineRuntimeProfile, providerSelection } from "@habitat-ai/sdk/runtime/profiles";
import type { Effect } from "effect";
import { telemetryProvider } from "../otlp";

export type WriterStore = Parameters<typeof flureeProvider>[0];

export type WriterCodex = Parameters<typeof codexProvider>[0];

export const writerProfile = (
  store: WriterStore,
  codex: WriterCodex,
  draining: Effect.Effect<void>
) =>
  defineRuntimeProfile({
    id: "writer",
    harnesses: ["mcp", "local"],
    configSources: [{ kind: "memory" }],
    providers: [
      telemetryProvider(),
      providerSelection({ provider: flureeProvider(store) }),
      providerSelection({ provider: changesProvider }),
      providerSelection({ provider: memoryProvider(draining) }),
      providerSelection({ provider: codexProvider(codex) }),
    ],
  });
