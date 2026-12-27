import { constants } from "node:fs";
import { link, lstat, mkdtemp, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { type HomeSlot, InstallationError } from "../../contract.ts";
import { limit, readPrivateInstallationRecord } from "../../private-record.ts";
import { syncInstallationDirectory } from "./bootstrap.ts";

/** Only publish fully written private files, without replacing an existing decision. */
export const publishRecord = (root: string, file: string, bytes: string) =>
  Effect.gen(function* () {
    if (Buffer.byteLength(bytes) > limit)
      return yield* new InstallationError({ message: "Record too large." });
    yield* Effect.tryPromise({
      try: async () => {
        if (!(await lstat(root)).isDirectory()) throw new Error();
        const temporary = await mkdtemp(join(root, ".record-"));
        try {
          const staged = join(temporary, "record");
          const handle = await open(
            staged,
            constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
            0o600
          );
          try {
            await handle.chmod(0o600);
            await handle.writeFile(bytes, "utf8");
            await handle.sync();
          } finally {
            await handle.close();
          }
          try {
            await link(staged, join(root, file));
          } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "EEXIST"))
              throw error;
          }
          if ((await readPrivateInstallationRecord(join(root, file))) !== bytes) throw new Error();
        } finally {
          await rm(temporary, { recursive: true, force: true });
        }
      },
      catch: () =>
        new InstallationError({ message: "Cannot publish private installation record." }),
    });
    yield* syncInstallationDirectory(root);
  });

const invalid = () => new InstallationError({ message: "Invalid local home record." });
const part = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const name = ({ instanceId, oldGenerationId, phase }: HomeSlot) =>
  typeof instanceId === "string" &&
  typeof oldGenerationId === "string" &&
  part.test(instanceId) &&
  part.test(oldGenerationId) &&
  ["closed", "bound", "released"].includes(phase)
    ? Effect.succeed(`.home-v1.${instanceId}.${oldGenerationId}.${phase}`)
    : Effect.fail(invalid());

export const readHome = (root: string, slot: HomeSlot) =>
  Effect.flatMap(name(slot), (file) =>
    Effect.tryPromise({
      try: async () => {
        if (!(await lstat(root)).isDirectory()) throw new Error();
        return readPrivateInstallationRecord(join(root, file));
      },
      catch: invalid,
    }).pipe(
      // A prior writer may have linked this file and died before syncing the directory.
      Effect.tap((bytes) => (bytes === undefined ? Effect.void : syncInstallationDirectory(root)))
    )
  );
export const publishHome = (root: string, slot: HomeSlot, bytes: string) =>
  Effect.flatMap(name(slot), (file) => publishRecord(root, file, bytes));
