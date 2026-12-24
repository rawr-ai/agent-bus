import { constants } from "node:fs";
import { link, lstat, mkdtemp, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import {
  decodeBinding as decode,
  type MailboxBootstrapTarget,
  bindingRefused as refused,
  type ServeBinding,
} from "../../contract.ts";
import { readPrivateInstallationRecord } from "../../private-record.ts";
import { syncInstallationDirectory } from "./bootstrap.ts";

const file = ".serve-binding-v1";
export const readServeBinding = (
  root: string,
  installation: string,
  target: MailboxBootstrapTarget
) =>
  Effect.gen(function* () {
    const text = yield* Effect.tryPromise({
      try: async () => {
        if (!(await lstat(root)).isDirectory()) throw new Error();
        return await readPrivateInstallationRecord(join(root, file));
      },
      catch: refused,
    });
    if (text === undefined) return undefined;
    const value = yield* decode(text);
    if (
      value.installation !== installation ||
      value.url !== target.url ||
      value.ledger !== target.ledger
    )
      return yield* refused();
    return value;
  });

/** Publish a complete immutable record; the same bytes are safe to retry, different bytes are not. */
export const persistServeBinding = (root: string, binding: ServeBinding) =>
  Effect.gen(function* () {
    const bytes = JSON.stringify(binding);
    yield* decode(bytes);
    yield* Effect.tryPromise({
      try: async () => {
        if (!(await lstat(root)).isDirectory()) throw new Error();
        const temporary = await mkdtemp(join(root, ".serve-binding-"));
        try {
          const staged = join(temporary, "binding");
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
      catch: refused,
    });
    yield* syncInstallationDirectory(root).pipe(Effect.mapError(refused));
  });
