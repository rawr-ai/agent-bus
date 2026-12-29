import { Database } from "bun:sqlite";
import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import {
  CodexError,
  type SenderChange,
  type SenderJournal,
  type SenderStorage,
} from "../../contract.ts";

const unavailable = () =>
  new CodexError({ method: "sender journal", message: "Cannot establish exclusive sender state" });

const attempt = <A>(run: () => A) => Effect.try({ try: run, catch: unavailable });

// One private directory per enrolled generation, supplied by the owner. Never
// open a second handle to a claimed inode, including in this process.
const held = new Set<string>();
const identity = (path: string) => {
  const file = lstatSync(path);
  if (
    !file.isFile() ||
    file.nlink !== 1 ||
    (file.mode & 0o777) !== 0o600 ||
    file.uid !== process.getuid?.()
  )
    throw unavailable();
  return `${file.dev}:${file.ino}`;
};

export function openJournal(root: string, enrollment: string, create: boolean) {
  const dir = lstatSync(root);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0)
    throw unavailable();
  const path = join(root, "sender.sqlite");
  if (create) {
    for (const suffix of ["-shm", "-wal", "-journal"])
      if (lstatSync(path + suffix, { throwIfNoEntry: false })) throw unavailable();
    closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600));
  }
  const key = identity(path);
  if (held.has(key)) throw unavailable();
  held.add(key);
  let handle: Database | undefined;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      handle?.close();
    } finally {
      held.delete(key);
    }
  };
  const owned = () => {
    try {
      return !closed && identity(path) === key;
    } catch {
      return false;
    }
  };
  try {
    const db = new Database(path, { readwrite: true, create: false, strict: true });
    handle = db;
    // Keep the exclusive lock between transactions, including while waiting on Codex.
    db.exec("PRAGMA busy_timeout=0; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON");
    if (
      db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode !==
        "delete" ||
      db.query<{ locking_mode: string }, []>("PRAGMA locking_mode=EXCLUSIVE").get()
        ?.locking_mode !== "exclusive"
    )
      throw unavailable();
    db.exec("BEGIN EXCLUSIVE; COMMIT");
    if (create) {
      db.transaction(() => {
        db.exec(`CREATE TABLE owner (binding TEXT PRIMARY KEY, size INTEGER NOT NULL) STRICT;
                 CREATE TABLE records (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;`);
        db.query("INSERT INTO owner VALUES (?,0)").run(enrollment);
      }).immediate();
    }
    const metadata = db.query<{ binding: string; size: number; actual: number }, []>(
      "SELECT binding, size, (SELECT count(*) FROM records) AS actual FROM owner"
    );
    // Verify the retained record count once on acquisition. The exclusive
    // writer need not count the whole journal around each native request.
    const rows = metadata.all();
    const row = rows[0];
    if (
      !owned() ||
      rows.length !== 1 ||
      !row ||
      row.binding !== enrollment ||
      row.size !== row.actual
    )
      throw unavailable();
    const read = db.query<{ key: string; value: string }, []>("SELECT key, value FROM records");
    const insert = db.query("INSERT INTO records VALUES (?,?)");
    const update = db.query("UPDATE records SET value=? WHERE key=?");
    const remove = db.query("DELETE FROM records WHERE key=? AND value=?");
    const write = db.transaction(
      (changes: ReadonlyMap<string, SenderChange>, current?: () => boolean) => {
        if (!owned()) throw unavailable();
        let delta = 0;
        for (const [name, value] of changes) {
          if (typeof value !== "string") {
            if (remove.run(name, value.removeIfEqual).changes !== 1) throw unavailable();
            delta--;
          } else if (update.run(value, name).changes === 0) {
            insert.run(name, value);
            delta++;
          }
        }
        if (delta) db.query("UPDATE owner SET size=size+?").run(delta);
        // A read may have outlived its owner revision. Roll back before COMMIT in that case.
        if (current && !current()) throw unavailable();
      }
    );
    const entries = () => {
      if (!owned()) throw unavailable();
      return read.all();
    };
    const commit = (changes: ReadonlyMap<string, SenderChange>, current?: () => boolean) => {
      write.immediate(changes, current);
      if (!owned()) throw unavailable();
    };
    const journal: SenderJournal = {
      owned,
      read: attempt(entries),
      commit: (changes, current) => attempt(() => commit(changes, current)),
    };
    return { journal, close, entries, commit };
  } catch (error) {
    close();
    throw error;
  }
}

/** Provision once under explicit enrollment. Reopening never initializes a missing journal. */
export const senderStorage = (root: string): SenderStorage => ({
  provision: (enrollment) => attempt(() => openJournal(root, enrollment, true).close()),
  claim: (enrollment) =>
    Effect.acquireRelease(
      attempt(() => openJournal(root, enrollment, false)),
      ({ close }) => Effect.sync(close)
    ).pipe(Effect.map(({ journal }) => journal)),
});
