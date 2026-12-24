import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
export const limit = 8192;
const absent = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";
const info = async (path: string) => {
  try {
    return await lstat(path);
  } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
};

/** Reads only a stable, bounded, private regular file; no following the final component. */
export const readPrivateInstallationRecord = async (path: string) => {
  const original = await info(path);
  if (original === undefined) return undefined;
  if (!original.isFile() || (original.mode & 0o777) !== 0o600 || original.size > limit)
    throw new Error();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (
      !before.isFile() ||
      (before.mode & 0o777) !== 0o600 ||
      before.size > limit ||
      before.ino !== original.ino ||
      before.dev !== original.dev
    )
      throw new Error();
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const part = await file.read(bytes, size, bytes.length - size, null);
      if (part.bytesRead === 0) break;
      size += part.bytesRead;
    }
    const after = await file.stat();
    if (
      size > limit ||
      size !== before.size ||
      after.size !== size ||
      after.mtimeMs !== before.mtimeMs
    )
      throw new Error();
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
  } finally {
    await file.close();
  }
};
