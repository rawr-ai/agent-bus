import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import {
  decodeBinding as decode,
  type MailboxBootstrapTarget,
  bindingRefused as refused,
  type ServeBinding,
} from "../../contract.ts";
import { readPrivateInstallationRecord } from "../../private-record.ts";
import { publishRecord } from "./records.ts";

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
    yield* publishRecord(root, file, bytes).pipe(Effect.mapError(refused));
  });
