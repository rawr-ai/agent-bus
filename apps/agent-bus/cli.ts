import { InstallationError, NoStore } from "@agent-bus/installation-files/contract";
import {
  type Commands as InstallationCommands,
  installationTopic,
} from "@agent-bus/plugin-installation";
import { LedgerError } from "@agent-bus/protocol/errors";
import { defineEntrypoint } from "@habitat-ai/sdk/app";
import { ORPCError } from "@orpc/client";
import { Effect, FileSystem } from "effect";
import { HttpClient } from "effect/http";
import { app } from "./agent-bus.app";
import { processes } from "./runtime/processes";
import { type FirstUse, installationProfile } from "./runtime/profiles/installation";
import { invoke } from "./src/argv";

export type { Commands } from "@agent-bus/plugin-participant";
export { run } from "./src/participant-cli";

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

// The installer can request preparation or activation. It cannot choose the ID
// or skip the private check by calling the claim step through the CLI.
export const stationInstallation = Effect.fnUntraced(function* (action: "prepare" | "claim") {
  const id = yield* launch("station", { step: action === "prepare" ? "prepare" : "pending" });
  if (typeof id !== "string" || id.length === 0)
    return yield* new InstallationError({ message: "Missing station reservation." });
  if (action === "claim") {
    const { verifyPendingStation } = yield* Effect.promise(() => import("./src/station-startup"));
    yield* verifyPendingStation(id).pipe(
      Effect.mapError(
        () => new InstallationError({ message: "Cannot admit the reserved manual station." })
      )
    );
    yield* launch("station", { step: "claim", installation: id });
  }
  return id;
});

export type OperatorCommands = Omit<InstallationCommands, "admit" | "station">;
export const runInstallation = <K extends keyof OperatorCommands>(
  command: K,
  input: OperatorCommands[K]
) => launch(command, input).pipe(Effect.asVoid);
export const admit = (firstUse: FirstUse) => launch("admit", {}, firstUse);
