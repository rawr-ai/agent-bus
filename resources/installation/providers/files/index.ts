import { LedgerError } from "@agent-bus/protocol/errors";
import type { InstallationStore } from "@agent-bus/store/contract";
import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Effect, FileSystem } from "effect";
import { HttpClient } from "effect/http";
import { InstallationError, initializeInstallation } from "../../../../src/installation.ts";
import {
  admitFirstUse,
  attachExistingLedger,
  busDir,
  checkBinding,
  NoStore,
  type ServeInputs,
} from "../../../../src/installation-store.ts";
import type { InstallationFiles, Refusal } from "../../contract.ts";
import { filesResource } from "../../runtime.ts";

type Local = FileSystem.FileSystem | HttpClient.HttpClient;
export type FirstUse = ServeInputs;
function refusal(error: unknown): Refusal {
  if (
    error instanceof LedgerError ||
    error instanceof InstallationError ||
    error instanceof NoStore
  )
    return error;
  return new InstallationError({ message: "Could not read the local installation configuration." });
}

// Borrow the launcher's platform services. Merely selecting a profile performs no I/O.
export const filesProvider = (
  store: InstallationStore,
  fs: FileSystem.FileSystem,
  http: HttpClient.HttpClient,
  firstUse?: FirstUse
) => {
  const local = <A, E>(operation: Effect.Effect<A, E, Local>) =>
    operation.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.mapError(refusal)
    );
  const files: InstallationFiles = {
    initialize: (target) => local(initializeInstallation(busDir, target)),
    verify: (allow, recovery) => local(checkBinding(store, allow, recovery)),
    attach: (pin) => local(attachExistingLedger(store, pin)),
    ...(firstUse
      ? {
          admit: local(admitFirstUse(store, firstUse)).pipe(
            Effect.map((binding) => binding.incarnation)
          ),
        }
      : {}),
  };
  return defineRuntimeProvider({
    id: "bus.installation.files",
    title: "Installation records and existing history",
    provides: filesResource,
    requires: [],
    build: () =>
      providerFx.acquireRelease({ acquire: Effect.succeed(files), release: () => Effect.void }),
  });
};
