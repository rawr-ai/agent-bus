import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { CodexError, SWITCH_PROOF_BYTES, type SwitchStore } from "../../contract.ts";
import { openJournal } from "./journal.ts";

const invalid = () =>
  new CodexError({ method: "switch", message: "Cannot verify local Codex enrollment" });

function record(path: string, limit = 8192) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.size > limit
    )
      throw invalid();
    const bytes = readFileSync(fd);
    const after = lstatSync(path);
    if (
      bytes.length !== stat.size ||
      stat.dev !== after.dev ||
      stat.ino !== after.ino ||
      stat.mtimeMs !== after.mtimeMs
    )
      throw invalid();
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally {
    closeSync(fd);
  }
}

function claim(root: string, installation: string) {
  const directory = lstatSync(root);
  if (
    !directory.isDirectory() ||
    directory.uid !== process.getuid?.() ||
    (directory.mode & 0o777) !== 0o700
  )
    throw invalid();
  const file = join(root, "enrollment.json");
  const bytes = record(file);
  const enrollment: unknown = JSON.parse(bytes);
  const defaultHome = realpathSync.native(join(homedir(), ".codex"));
  const marker = join(root, "enrolled");
  const create = !lstatSync(marker, { throwIfNoEntry: false });
  // First use consumes the seed before any native work. Never recreate a lost database on restart.
  if (create) {
    const fd = openSync(marker, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      writeFileSync(fd, Bun.randomUUIDv7());
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const dir = openSync(root, constants.O_RDONLY);
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  }
  const seed = record(marker);
  const owned = () => {
    const dir = lstatSync(root);
    return (
      dir.dev === directory.dev &&
      dir.ino === directory.ino &&
      (dir.mode & 0o777) === 0o700 &&
      dir.uid === process.getuid?.() &&
      record(marker) === seed &&
      record(file) === bytes &&
      readFileSync(join(root, "..", "installation-id"), "utf8").trim() === installation
    );
  };
  if (!owned()) throw invalid();
  const binding = JSON.stringify(["switch-v1", installation, defaultHome, seed, bytes]);
  const db = openJournal(root, binding, create);
  const store: SwitchStore = {
    installation,
    enrollment,
    defaultHome,
    current: (home) => {
      try {
        return (
          db.journal.owned() &&
          owned() &&
          realpathSync.native(home) === home &&
          lstatSync(home).isDirectory() &&
          (home !== defaultHome || realpathSync.native(join(homedir(), ".codex")) === defaultHome)
        );
      } catch {
        return false;
      }
    },
    verified: (instance, generation) =>
      JSON.parse(record(join(root, `verified.${instance}.${generation}.json`), SWITCH_PROOF_BYTES)),
    read: db.entries,
    commit: (key, value) => db.commit(new Map([[key, value]]), owned),
  };
  return { store, close: db.close };
}

export const switchStore = (root: string, installation: string) =>
  Effect.acquireRelease(
    Effect.try({ try: () => claim(root, installation), catch: invalid }),
    ({ close }) => Effect.sync(close)
  ).pipe(Effect.map(({ store }) => store));
