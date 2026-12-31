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
import { isAbsolute, join } from "node:path";
import { checkDesktopRoutes } from "@agent-bus/protocol/switch";
import { Effect } from "effect";
import {
  CodexError,
  type DesktopWakes,
  SWITCH_PROOF_BYTES,
  type SwitchStore,
} from "../../contract.ts";
import { openJournal } from "./journal.ts";
import { lifetime } from "./lifetime.ts";
import { retirement } from "./retirement.ts";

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

function privateDirectory(root: string) {
  const directory = lstatSync(root);
  if (
    !directory.isDirectory() ||
    directory.uid !== process.getuid?.() ||
    (directory.mode & 0o777) !== 0o700
  )
    throw invalid();
  return directory;
}

function canonicalHome(home: string) {
  try {
    return realpathSync.native(home) === home && lstatSync(home).isDirectory();
  } catch {
    return false;
  }
}

const readRoutes = (path: string): unknown => JSON.parse(record(path, 65_536));

/** Inspect the proposed files only. Even a first claim would consume the seed. */
export function checkDesktopRouteFiles(root: string, installation: string, path: string) {
  if (!isAbsolute(path)) return "Give --routes an absolute path.";
  let enrollment: unknown;
  try {
    privateDirectory(root);
    enrollment = JSON.parse(record(join(root, "enrollment.json")));
  } catch {
    return "Check the private codex-desktops directory (0700) and enrollment.json (0600, valid JSON).";
  }
  let routes: unknown;
  try {
    routes = readRoutes(path);
  } catch {
    return "Check that --routes names a private regular file (0600, valid JSON, at most 65536 bytes).";
  }
  return checkDesktopRoutes({ installation, enrollment, routes, currentHome: canonicalHome });
}

function claim(root: string, installation: string) {
  const directory = privateDirectory(root);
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
  // The old journal predates the lifetime witness. Establish a new witness only
  // where none was recorded. Old ambiguous scopes remain ineligible for settlement.
  const bind = () => {
    const id = db.entries().find(({ key }) => key === "@lifetime")?.value;
    const lock = lifetime(root, id === undefined);
    if (id === undefined) db.commit(new Map([["@lifetime", lock.identity]]), owned);
    else if (lock.identity !== id) throw invalid();
    return lock;
  };
  let lock;
  try {
    lock = bind();
  } catch (error) {
    db.close();
    throw error;
  }
  const pin = (enrollment as { helperSha256?: unknown } | null)?.helperSha256;
  const prefix = "@dispatch/";
  const active = new Set<string>();
  const store: SwitchStore = {
    dispatch: (address) => {
      const key = prefix + address;
      const read = () => db.entries().find((row) => row.key === key)?.value;
      const current = () => active.has(key) && owned() && lock.current();
      return Effect.acquireRelease(
        Effect.try({
          try: () => {
            if (active.has(key) || !owned() || !lock.current()) throw invalid();
            active.add(key);
            return {
              read,
              write: (value: string | undefined) => {
                const change = value ?? { removeIfEqual: read() ?? "" };
                db.commit(new Map([[key, change]]), current);
              },
            };
          },
          catch: invalid,
        }),
        () =>
          Effect.sync(() => {
            active.delete(key);
          })
      );
    },
    installation,
    enrollment,
    defaultHome,
    current: (home) => {
      try {
        return (
          db.journal.owned() &&
          lock.current() &&
          owned() &&
          canonicalHome(home) &&
          (home !== defaultHome || realpathSync.native(join(homedir(), ".codex")) === defaultHome)
        );
      } catch {
        return false;
      }
    },
    verified: (instance, generation) =>
      JSON.parse(record(join(root, `verified.${instance}.${generation}.json`), SWITCH_PROOF_BYTES)),
    read: () => db.entries().filter(({ key }) => key !== "@lifetime" && !key.startsWith(prefix)),
    commit: (changes, current) =>
      db.commit(changes, () => owned() && lock.current() && (!current || current())),
    shared: () => lock.acquire(false),
    exclusive: Effect.acquireRelease(
      Effect.try({ try: () => lock.acquire(true), catch: invalid }),
      (fd) => Effect.sync(() => closeSync(fd))
    ),
    retirement: (request) => retirement(root, request),
    verifyHelper: (codex) => {
      // A legacy override can still serve ordinary mail, but has no lifetime
      // contract. An explicit pin must match before either kind of launch.
      if (pin === undefined) return codex === undefined;
      if (
        !codex ||
        !isAbsolute(codex) ||
        new Bun.CryptoHasher("sha256").update(readFileSync(codex)).digest("hex") !== pin
      )
        throw invalid();
      return true;
    },
  };
  return { store, close: db.close };
}

export const switchStore = (root: string, installation: string) =>
  Effect.acquireRelease(
    Effect.try({ try: () => claim(root, installation), catch: invalid }),
    ({ close }) => Effect.sync(close)
  ).pipe(Effect.map(({ store }) => store));

/** The homes and their journal survive a writer restart. The operator can
 * replace the assignments separately. Replacement withdraws the old grants
 * immediately and only a fresh writer can admit the new set. */
export const desktopStore = (root: string, installation: string) =>
  Effect.gen(function* () {
    const store = yield* switchStore(root, installation);
    return yield* Effect.try({
      try: (): Omit<DesktopWakes, "connect" | "ordinary"> => {
        const path = join(root, "routes.json");
        const identity = () => {
          const stat = lstatSync(path, { bigint: true });
          return [stat.dev, stat.ino, stat.ctimeNs].join(":");
        };
        const before = identity();
        const routes = readRoutes(path);
        let active = true;
        const current = () => {
          if (!active) return false;
          try {
            active = identity() === before;
          } catch {
            active = false;
          }
          return active;
        };
        if (!current()) throw invalid();
        return { store, routes, current };
      },
      catch: invalid,
    });
  });
