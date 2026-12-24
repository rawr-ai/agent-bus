import {
  type Commands as InstallationCommands,
  installationTopic,
} from "@agent-bus/plugin-installation";
import { type Commands, participantTopic } from "@agent-bus/plugin-participant";
import { LedgerError } from "@agent-bus/protocol/errors";
import { BusCallError } from "@agent-bus/upstream/contract";
import { defineEntrypoint } from "@habitat-ai/sdk/app";
import { ORPCError } from "@orpc/client";
import { Effect, FileSystem } from "effect";
import { HttpClient } from "effect/http";
import { InstallationError } from "../../src/installation.ts";
import { NoStore } from "../../src/installation-store.ts";
import { app } from "./agent-bus.app";
import { processes } from "./runtime/processes";
import { type FirstUse, installationProfile } from "./runtime/profiles/installation";
import { invoke } from "./src/argv";

function refusal(error: unknown) {
  if (error instanceof ORPCError && error.defined && error.code === "BUS_CALL") {
    return new BusCallError({ message: error.message });
  }
  throw error;
}

export function run<K extends keyof Commands>(port: number, command: K, input: Commands[K]) {
  return Effect.gen(function* () {
    const { clientProfile } = yield* Effect.promise(() => import("./runtime/profiles/client"));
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
    return yield* invoke(
      entrypoint,
      participantTopic,
      command,
      input,
      import.meta.dir,
      refusal
    ).pipe(Effect.asVoid);
  });
}

export type { Commands };

function installationRefusal(error: unknown) {
  if (error instanceof ORPCError && error.defined) {
    const message = error.message;
    switch (error.code) {
      case "LedgerError":
        return new LedgerError({ message });
      case "InstallationError":
        return new InstallationError({ message });
      case "NoStore":
        return new NoStore({ message });
    }
  }
  throw error;
}
function launch(
  command: keyof InstallationCommands,
  input: InstallationCommands[keyof InstallationCommands],
  firstUse?: FirstUse
) {
  return Effect.gen(function* () {
    const profile = installationProfile(
      yield* FileSystem.FileSystem,
      yield* HttpClient.HttpClient,
      firstUse
    );
    const process = processes.installation;
    const entrypoint = defineEntrypoint({
      id: "cli",
      app,
      process,
      profile,
      identity: {
        app: app.id,
        process: process.id,
        entrypoint: "cli",
        deployment: "local",
        source: "cli",
      },
    });
    return yield* invoke(
      entrypoint,
      installationTopic,
      command,
      input,
      import.meta.dir,
      installationRefusal
    );
  });
}

export type OperatorCommands = Omit<InstallationCommands, "admit">;
export const runInstallation = <K extends keyof OperatorCommands>(
  command: K,
  input: OperatorCommands[K]
) => launch(command, input).pipe(Effect.asVoid);
export const admit = (firstUse: FirstUse) => launch("admit", {}, firstUse);
