import { type FirstUse, filesProvider } from "@agent-bus/installation-files/providers/files";
import { defineRuntimeProfile, providerSelection } from "@habitat-ai/sdk/runtime/profiles";
import type { FileSystem } from "effect";
import type { HttpClient } from "effect/http";
import { fluree } from "../../src/ledger";
import { harness } from "../processes";

export const installationProfile = (
  fs: FileSystem.FileSystem,
  http: HttpClient.HttpClient,
  firstUse?: FirstUse
) =>
  defineRuntimeProfile({
    id: "installation",
    harnesses: [harness],
    providers: [providerSelection({ provider: filesProvider(fluree, fs, http, firstUse) })],
  });
export type { FirstUse };
