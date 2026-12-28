import { filesProvider } from "@agent-bus/installation-files/providers/files";
import { databaseProvider } from "@agent-bus/installation-files/providers/sqlite";
import { rexProvider } from "@agent-bus/native/providers/rex";
import { historyProvider } from "@agent-bus/store/providers/fluree";
import { defineRuntimeProfile, providerSelection } from "@habitat-ai/sdk/runtime/profiles";
import { Effect, FileSystem } from "effect";
import type { HttpClient } from "effect/http";
import { busDir, type ServeInputs, selectedSource, serveInputs } from "../../src/installation";
import { fluree } from "../../src/ledger";
import { harness } from "../processes";

export type FirstUse = ServeInputs;
export const installationProfile = (
  fs: FileSystem.FileSystem,
  http: HttpClient.HttpClient,
  firstUse?: FirstUse
) =>
  defineRuntimeProfile({
    id: "installation",
    harnesses: [harness],
    providers: [
      providerSelection({ provider: filesProvider(busDir, fs) }),
      providerSelection({ provider: databaseProvider(busDir) }),
      providerSelection({ provider: rexProvider() }),
      providerSelection({
        provider: historyProvider(
          fluree,
          http,
          serveInputs.pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.map((input) => selectedSource(fs, input))
          ),
          firstUse && selectedSource(fs, firstUse)
        ),
      }),
    ],
  });
