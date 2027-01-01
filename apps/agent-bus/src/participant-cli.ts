import { dirname } from "node:path";
import { type Commands, participantTopic } from "@agent-bus/plugin-participant";
import { BusCallError } from "@agent-bus/upstream/contract";
import { defineApp, defineEntrypoint, defineProcessCatalog } from "@habitat-ai/sdk/app";
import { ORPCError } from "@orpc/client";
import { Effect } from "effect";
import { clientProfile } from "../runtime/profiles/client";
import { harness, invoke } from "./argv";

// Both binaries mount just the participant topic for a client command. The
// writer and installation catalogues must stay out of the station bundle.
const app = defineApp({ id: "agent-bus", plugins: [participantTopic] });
const { client } = defineProcessCatalog({
  client: {
    id: "client",
    roles: ["cli"],
    harness,
    pluginIdentities: [{ pluginId: participantTopic.id }],
  },
});

function refusal(error: unknown) {
  if (error instanceof ORPCError && error.defined && error.code === "BUS_CALL") {
    return new BusCallError({ message: error.message });
  }
  throw error;
}

export function run<K extends keyof Commands>(port: number, command: K, input: Commands[K]) {
  const entrypoint = defineEntrypoint({
    id: "cli",
    app,
    process: client,
    profile: clientProfile(port),
    identity: {
      app: app.id,
      process: client.id,
      entrypoint: "cli",
      deployment: "local",
      source: "cli",
    },
  });
  return invoke(
    entrypoint,
    participantTopic,
    command,
    input,
    dirname(import.meta.dir),
    refusal
  ).pipe(Effect.asVoid);
}
