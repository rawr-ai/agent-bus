import {
  InstallationError,
  type InstallationFiles,
  type MailboxBootstrapTarget,
} from "@agent-bus/installation-files/contract";
import { Effect } from "effect";

const cannotBootstrap = () =>
  new InstallationError({
    message:
      "Installation bootstrap evidence is incomplete or invalid; operator recovery is required.",
  });

/** Existing identities can only be checked. A new identity gets exactly one publication mode. */
export const initializeInstallation = (files: InstallationFiles, target?: MailboxBootstrapTarget) =>
  Effect.gen(function* () {
    const existing = yield* files.identity;
    if (existing !== undefined) {
      yield* files.checkIdentity(existing, target).pipe(Effect.mapError(cannotBootstrap));
      return;
    }
    yield* files.ensureDirectory;
    yield* (target === undefined ? files.linkIdentity : files.reserveIdentity(target)).pipe(
      Effect.mapError(cannotBootstrap)
    );
  });
