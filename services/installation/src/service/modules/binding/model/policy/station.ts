import { InstallationError, type InstallationFiles } from "@agent-bus/installation-files/contract";
import { Effect } from "effect";
import type { Type } from "typebox";
import type { inputs } from "../dto";

/** The authenticated station check runs between pending and claim. An existing
 * identity is never a request to enroll, even if both launch files disappeared. */
export const stationIdentity = Effect.fnUntraced(function* (
  files: InstallationFiles,
  input: Type.Static<typeof inputs.station>
) {
  if ((yield* files.identity) !== undefined)
    return yield* new InstallationError({
      message: "This installation has an identity. Use its existing binding or recover it.",
    });
  switch (input.step) {
    case "prepare":
      yield* files.ensureDirectory;
      return yield* files.prepareStation;
    case "pending":
      return yield* files.pendingStation;
    case "claim":
      yield* files.claimStation(input.installation);
      return input.installation;
  }
});
