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
import { checkDesktopRoutes, decodeHomeEnrollment } from "@agent-bus/protocol/switch";
import { Effect } from "effect";
import {
  CodexError,
  type DesktopWakes,
  type DispatchStore,
  type OrdinaryStore,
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

const prefix = "@dispatch/";
const isPrivate = (key: string) => key === "@lifetime" || key.startsWith("@dispatch");

function directAddress(address: string) {
  if (
    !address ||
    address.trim() !== address ||
    address.startsWith("#") ||
    address === "*" ||
    address.includes("\0") ||
    Buffer.from(address).toString() !== address
  )
    throw invalid();
  return address;
}

type Mode = "open" | "recover";

function journalOwner(
  root: string,
  installation: string,
  mode: Mode,
  defaultHome: string,
  options: {
    marker: "enrolled" | "ordinary";
    seed: () => string;
    current: () => boolean;
    binding: (seed: string) => string;
    pin: (seed: string) => unknown;
  }
) {
  const directory = privateDirectory(root);
  const marker = join(root, options.marker);
  const create = mode === "open" && !lstatSync(marker, { throwIfNoEntry: false });
  // First use consumes the seed before any native work. Never recreate a lost database on restart.
  if (create) {
    const fd = openSync(marker, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      writeFileSync(fd, options.seed());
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
      options.current() &&
      readFileSync(join(root, "..", "installation-id"), "utf8").trim() === installation
    );
  };
  if (!owned()) throw invalid();
  const binding = options.binding(seed);
  const pin = options.pin(seed);
  const db = openJournal(root, binding, create);
  // The old journal predates the lifetime witness. Establish a new witness only
  // where none was recorded. Old ambiguous scopes remain ineligible for settlement.
  const bind = () => {
    const id = db.entries().find(({ key }) => key === "@lifetime")?.value;
    if (id === undefined && (mode === "recover" || (!create && options.marker !== "enrolled")))
      throw invalid();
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
  const active = new Set<string>();
  const store: DispatchStore = {
    dispatchAddresses: () => {
      try {
        if (!owned() || !lock.current()) throw invalid();
        const addresses: string[] = [];
        for (const { key } of db.entries()) {
          if (!key.startsWith("@dispatch")) continue;
          if (!key.startsWith(prefix)) throw invalid();
          addresses.push(directAddress(key.slice(prefix.length)));
        }
        return addresses.sort();
      } catch {
        throw invalid();
      }
    },
    dispatch: (address) => {
      const key = prefix + address;
      const read = () => db.entries().find((row) => row.key === key)?.value;
      const current = () => active.has(key) && owned() && lock.current();
      return Effect.acquireRelease(
        Effect.try({
          try: () => {
            directAddress(address);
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
    shared: () => lock.acquire(false),
    exclusive: Effect.acquireRelease(
      Effect.try({ try: () => lock.acquire(true), catch: invalid }),
      (fd) => Effect.sync(() => closeSync(fd))
    ),
  };
  return { store, db, owned, lock, seed };
}

function claim(root: string, installation: string, mode: Mode) {
  privateDirectory(root);
  const file = join(root, "enrollment.json");
  const bytes = record(file);
  const enrollment: unknown = JSON.parse(bytes);
  const defaultHome = realpathSync.native(join(homedir(), ".codex"));
  if (
    mode === "recover" &&
    typeof decodeHomeEnrollment({ installation, enrollment, currentHome: canonicalHome }) ===
      "string"
  )
    throw invalid();
  const {
    store: owner,
    db,
    owned,
    lock,
  } = journalOwner(root, installation, mode, defaultHome, {
    marker: "enrolled",
    seed: () => Bun.randomUUIDv7(),
    current: () => record(file) === bytes,
    binding: (seed) => JSON.stringify(["switch-v1", installation, defaultHome, seed, bytes]),
    pin: () => (enrollment as { helperSha256?: unknown } | null)?.helperSha256,
  });
  const store: SwitchStore = {
    ...owner,
    enrollment,
    verified: (instance, generation) =>
      JSON.parse(record(join(root, `verified.${instance}.${generation}.json`), SWITCH_PROOF_BYTES)),
    read: () => db.entries().filter(({ key }) => !isPrivate(key)),
    commit: (changes, current) => {
      for (const key of changes.keys()) if (isPrivate(key)) throw invalid();
      db.commit(changes, () => owned() && lock.current() && (!current || current()));
    },
    retirement: (request) => retirement(root, request),
  };
  return { store, close: db.close };
}

// Ordinary dispatch has a single original home. Replacing its directory at
// the same path cannot transfer an outstanding action to the replacement.
function ordinaryOwner(root: string, installation: string, mode: Mode, helperSha256?: string) {
  if (helperSha256 !== undefined && !/^[a-f0-9]{64}$/.test(helperSha256)) throw invalid();
  const path = join(homedir(), ".codex");
  const home = realpathSync.native(path);
  const identityOf = () => {
    const stat = lstatSync(home, { bigint: true });
    if (
      !stat.isDirectory() ||
      Number(stat.uid) !== process.getuid?.() ||
      realpathSync.native(path) !== home
    )
      throw invalid();
    return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
  };
  const original = identityOf();
  const { store, db, seed } = journalOwner(root, installation, mode, home, {
    marker: "ordinary",
    seed: () => JSON.stringify([Bun.randomUUIDv7(), helperSha256 ?? null]),
    current: () => identityOf() === original,
    binding: (seed) => JSON.stringify(["ordinary-v1", installation, home, original, seed]),
    pin: (seed) => {
      const [id, pin] = JSON.parse(seed);
      if (
        typeof id !== "string" ||
        !id ||
        JSON.stringify([id, pin]) !== seed ||
        (pin !== null && (typeof pin !== "string" || !/^[a-f0-9]{64}$/.test(pin))) ||
        (mode === "open" && (helperSha256 ?? null) !== pin)
      )
        throw invalid();
      return pin ?? undefined;
    },
  });
  const ordinary: OrdinaryStore = {
    ...store,
    kind: "ordinary",
    identity: JSON.parse(seed)[0],
    verifyHelper: (codex) => {
      try {
        return mode === "open" && store.verifyHelper(codex);
      } catch {
        return false;
      }
    },
    current: (candidate) => candidate === home && store.current(candidate),
  };
  return { store: ordinary, close: db.close };
}

const scopedOrdinary = (root: string, installation: string, mode: Mode, helperSha256?: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => ordinaryOwner(root, installation, mode, helperSha256),
      catch: invalid,
    }),
    ({ close }) => Effect.sync(close)
  ).pipe(Effect.map(({ store }) => store));

export const ordinaryStore = (root: string, installation: string, helperSha256?: string) =>
  scopedOrdinary(root, installation, "open", helperSha256);

export const recoverOrdinaryStore = (root: string, installation: string) =>
  scopedOrdinary(root, installation, "recover");

const scopedStore = (root: string, installation: string, mode: Mode) =>
  Effect.acquireRelease(
    Effect.try({ try: () => claim(root, installation, mode), catch: invalid }),
    ({ close }) => Effect.sync(close)
  ).pipe(Effect.map(({ store }) => store));

export const switchStore = (root: string, installation: string) =>
  scopedStore(root, installation, "open");

/** Require the original journal and lifetime witness even when all routes have been withdrawn. */
export const recoverDesktopStore = (root: string, installation: string) =>
  scopedStore(root, installation, "recover");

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
