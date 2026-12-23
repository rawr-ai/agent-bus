import type { Commands } from "@agent-bus/plugin-participant";
import { defineEntrypoint } from "@habitat-ai/sdk/app";
import { app } from "./agent-bus.app";
import { processes } from "./runtime/processes";
import { clientProfile } from "./runtime/profiles/client";
import { invoke } from "./src/argv";

export function run<K extends keyof Commands>(port: number, command: K, input: Commands[K]) {
  const entrypoint = defineEntrypoint({
    id: "cli",
    app,
    process: processes.client,
    profile: clientProfile(port),
    identity: {
      app: app.id,
      process: processes.client.id,
      entrypoint: "cli",
      deployment: "local",
      source: "cli",
    },
  });
  return invoke(entrypoint, command, input, import.meta.dir);
}

export type { Commands };
