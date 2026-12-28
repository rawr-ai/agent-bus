import { Database, SQLiteError, constants as sqlite } from "bun:sqlite";
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { types } from "node:util";
import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Effect, Predicate } from "effect";
import {
  type InstallationDatabase,
  InstallationError,
  type InstallationTransaction,
} from "../../contract.ts";
import { databaseResource } from "../../runtime.ts";

const refused = (
  message = "Cannot verify the private Rex link database. Recover the original enrollment."
) => new InstallationError({ message });

const enrollmentUnverified = () =>
  refused(
    "Could not confirm Rex enrollment. Run rex inspect --topic <name> to check whether the enrollment is usable."
  );

const syncDirectory = (path: string) => {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

const entry = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const privateFile = (file: ReturnType<typeof entry>) => {
  if (
    !file?.isFile() ||
    file.nlink !== 1n ||
    (file.mode & 0o777n) !== 0o600n ||
    Number(file.uid) !== process.getuid?.()
  )
    throw refused();
  return file;
};

function locate(busDir: string, enroll: boolean) {
  const root = lstatSync(busDir);
  if (!root.isDirectory() || root.uid !== process.getuid?.() || root.mode & 0o022) throw refused();
  const directory = join(realpathSync(busDir), "rex");
  const path = join(directory, "links.sqlite");
  if (enroll) {
    // The directory is the durable first-use reservation, even if initialization fails.
    mkdirSync(directory, { mode: 0o700 });
    syncDirectory(busDir);
    closeSync(openSync(path, "wx", 0o600));
    syncDirectory(directory);
  } else if (!entry(directory)) {
    throw refused(
      "No Rex enrollment found. Enroll once on first use or recover the original directory."
    );
  }
  const identity = () => {
    const dir = entry(directory);
    if (
      !dir?.isDirectory() ||
      Number(dir.uid) !== process.getuid?.() ||
      (dir.mode & 0o777n) !== 0o700n ||
      entry(path + "-wal") ||
      entry(path + "-shm")
    )
      throw refused();
    const journal = entry(path + "-journal");
    if (journal) privateFile(journal);
    const file = privateFile(entry(path));
    if (!enroll && file.size === 0n) throw refused();
    return {
      key: `${dir.dev}:${dir.ino}:${dir.birthtimeNs}/${file.dev}:${file.ino}:${file.birthtimeNs}`,
      bytes: Number(file.size),
    };
  };
  const { key: file } = identity();
  return {
    path,
    file,
    check() {
      const current = identity();
      if (current.key !== file) throw refused();
      return current.bytes;
    },
  };
}

function transact<A>(
  root: string,
  mode: "enroll" | "read" | "write",
  use: (transaction: InstallationTransaction) => A
) {
  if (types.isAsyncFunction(use)) throw refused();
  const store = locate(root, mode === "enroll");
  let committing = false;
  try {
    // One synchronous owner. Closing also finalizes all cached statements on every exit.
    // SQLite needs write access to roll back a hot journal even for the first read.
    using db = new Database(store.path, sqlite.SQLITE_OPEN_READWRITE | sqlite.SQLITE_OPEN_NOFOLLOW);
    db.run(
      "PRAGMA busy_timeout=500; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON"
    );
    db.run(mode === "read" ? "PRAGMA query_only=ON; BEGIN" : "BEGIN EXCLUSIVE");
    try {
      if (
        db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").all()[0]?.journal_mode !==
          "delete" ||
        db.query<{ integrity_check: string }, []>("PRAGMA integrity_check(1)").all()[0]
          ?.integrity_check !== "ok"
      )
        throw refused();
      const statement = (sql: string, values: string[]) => {
        // Preparing a PRAGMA can disable query_only. Admit only service SELECTs before prepare.
        if (mode === "read" && !/^\s*SELECT\b/i.test(sql)) throw refused();
        const query = db.query<Record<string, unknown>, string[]>(sql);
        if (query.paramsCount !== values.length) throw refused();
        return query;
      };
      const tx: InstallationTransaction = {
        file: store.file,
        all: (sql, ...values) => statement(sql, values).all(...values),
        run: (sql, ...values) => {
          if (mode === "read") throw refused();
          return statement(sql, values).run(...values).changes;
        },
      };
      // SQLite's integrity check can ignore trailing data outside the recorded page count.
      const size =
        mode === "enroll"
          ? 0
          : tx.all(
              "SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size"
            )[0]?.bytes;
      if (store.check() !== size) throw refused();
      const value = use(tx);
      if (Predicate.isPromiseLike(value) || Effect.isEffect(value)) throw refused();
      store.check();
      committing = mode !== "read";
      db.run("COMMIT");
      store.check();
      return value;
    } finally {
      if (db.inTransaction) db.run("ROLLBACK");
    }
  } catch (error) {
    if (committing)
      throw mode === "enroll"
        ? enrollmentUnverified()
        : refused("Rex commit uncertain. Inspect by operation ID before retrying.");
    if (error instanceof SQLiteError && /^SQLITE_(BUSY|LOCKED)/.test(error.code ?? ""))
      throw refused("The Rex link database is busy. Wait for the current operation to finish.");
    throw error;
  }
}

export const databaseAt = (busDir: string): InstallationDatabase => ({
  transact: (mode, use) =>
    Effect.try({
      try: () => transact(busDir, mode, use),
      catch: (error) => {
        if (error instanceof InstallationError) return error;
        return mode === "enroll" ? enrollmentUnverified() : refused();
      },
    }),
});

export const databaseProvider = (busDir: string) =>
  defineRuntimeProvider({
    id: "bus.installation.sqlite",
    title: "Private Rex link database",
    provides: databaseResource,
    requires: [],
    build: () =>
      providerFx.acquireRelease({
        acquire: Effect.sync(() => databaseAt(busDir)),
        release: () => Effect.void,
      }),
  });
