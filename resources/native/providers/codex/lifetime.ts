import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { CodexError } from "../../contract.ts";

// Darwin sys/fcntl.h. Bun's node:fs constants omit these open-time locks.
const O_SHLOCK = 0x10;
const O_EXLOCK = 0x20;
const flags = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
export const openShared = (path: string) => openSync(path, flags | O_SHLOCK);
const invalid = () =>
  new CodexError({ method: "switch", message: "Cannot verify Codex helper lifetime" });

/** The journal pins this identity at enrollment. Never replace or truncate it.
 * Each participant takes a separate open. Close the parent's descriptor without
 * unlocking the open file description inherited by the direct helper. */
export function lifetime(root: string, create: boolean) {
  if (process.platform !== "darwin") throw invalid();
  const dir = lstatSync(root);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o777) !== 0o700)
    throw invalid();
  const path = join(root, "helper.lock");
  const identify = (fd: number) => {
    const file = fstatSync(fd, { bigint: true });
    const nonce = Buffer.alloc(36);
    if (
      !file.isFile() ||
      file.nlink !== 1n ||
      file.uid !== BigInt(dir.uid) ||
      (file.mode & 0o7777n) !== 0o600n ||
      file.size !== BigInt(nonce.length) ||
      readSync(fd, nonce, 0, nonce.length, 0) !== nonce.length
    )
      throw invalid();
    const named = lstatSync(path, { bigint: true });
    if (named.dev !== file.dev || named.ino !== file.ino) throw invalid();
    return [file.dev, file.ino, file.birthtimeNs, nonce.toString("hex")].join(":");
  };
  const fd = openSync(path, flags | (create ? constants.O_CREAT | constants.O_EXCL : 0), 0o600);
  let identity: string;
  try {
    if (create) {
      writeFileSync(fd, Bun.randomUUIDv7());
      fsyncSync(fd);
      const parent = openSync(root, constants.O_RDONLY);
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
    }
    identity = identify(fd);
  } finally {
    closeSync(fd);
  }

  const current = () => {
    try {
      const check = openSync(path, flags);
      try {
        return identify(check) === identity;
      } finally {
        closeSync(check);
      }
    } catch {
      return false;
    }
  };
  const acquire = (exclusive: boolean) => {
    const locked = exclusive ? openSync(path, flags | O_EXLOCK) : openShared(path);
    try {
      if (identify(locked) !== identity) throw invalid();
      return locked;
    } catch (error) {
      closeSync(locked);
      throw error;
    }
  };
  return { identity, current, acquire };
}
