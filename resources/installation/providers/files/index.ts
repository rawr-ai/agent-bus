import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Effect, FileSystem } from "effect";
import { InstallationError, type InstallationFiles } from "../../contract.ts";
import { filesResource } from "../../runtime.ts";
import { persistServeBinding, readServeBinding } from "./binding.ts";
import {
  checkExistingMailboxBootstrap,
  claimStation,
  completeMailboxBootstrap,
  initializeIdentityOnly,
  initializeTargetedMailboxIdentity,
  inspectMailboxBootstrap,
  pendingStation,
  prepareStation,
  spendExistingAttachment,
  spendMailboxBootstrap,
} from "./bootstrap.ts";
import { readIdentity } from "./identity.ts";

import { publishHome, readHome } from "./records.ts";

export { loadInstallation } from "./identity.ts";

export function recordsAt(root: string, fs: FileSystem.FileSystem): InstallationFiles {
  const local = Effect.provideService(FileSystem.FileSystem, fs);
  return {
    identity: readIdentity(root).pipe(local),
    readHome: (slot) => readHome(root, slot),
    publishHome: (slot, bytes) => publishHome(root, slot, bytes),
    checkIdentity: (id, target) => checkExistingMailboxBootstrap(root, id, target),
    ensureDirectory: fs
      .makeDirectory(root, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.mapError(
          () => new InstallationError({ message: "Could not initialize installation-id." })
        )
      ),
    prepareStation: prepareStation(root),
    pendingStation: pendingStation(root),
    claimStation: (id) => claimStation(root, id).pipe(local),
    reserveIdentity: (target) => initializeTargetedMailboxIdentity(root, target).pipe(local),
    linkIdentity: initializeIdentityOnly(root).pipe(local),
    inspect: (id, target) => inspectMailboxBootstrap(root, id, target),
    readBinding: (id, target) => readServeBinding(root, id, target),
    spendAttachment: (id, target) => spendExistingAttachment(root, id, target),
    spendGrant: (id, target, exists) => spendMailboxBootstrap(root, id, target, exists),
    complete: (id, target, incarnation) => completeMailboxBootstrap(root, id, target, incarnation),
    persist: (binding) => persistServeBinding(root, binding),
  };
}
export const filesProvider = (root: string, fs: FileSystem.FileSystem) =>
  defineRuntimeProvider({
    id: "bus.installation.files",
    title: "Exclusive installation records",
    provides: filesResource,
    requires: [],
    build: () =>
      providerFx.acquireRelease({
        acquire: Effect.sync(() => recordsAt(root, fs)),
        release: () => Effect.void,
      }),
  });
