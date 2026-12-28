import type {
  InstallationDatabase,
  InstallationTransaction,
  ServeBinding,
} from "@agent-bus/installation-files/contract";
import type { RexEndpoint } from "@agent-bus/native/contract";
import {
  type Key,
  normalizeTopic,
  type Pair,
  refused,
  validOperation,
  validSession,
} from "../../model/policy";
import type { Link, RexDirectory } from "../../model/ports";

type Tx = InstallationTransaction;

const schema = [
  `CREATE TABLE enrollment (
    singleton INTEGER PRIMARY KEY CHECK (singleton=1),
    file TEXT NOT NULL, installation TEXT NOT NULL, incarnation TEXT NOT NULL,
    socket TEXT NOT NULL, executable TEXT NOT NULL, host TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE links (
    operation TEXT PRIMARY KEY, topic TEXT NOT NULL, session TEXT NOT NULL,
    instance TEXT NOT NULL, retired INTEGER NOT NULL CHECK (retired IN (0,1))
  ) STRICT`,
  "CREATE UNIQUE INDEX session_claim ON links(session) WHERE retired=0",
  "CREATE UNIQUE INDEX topic_claim ON links(topic) WHERE retired=0",
];

const damaged = () =>
  refused("Cannot verify the saved Rex enrollment or links. Recover the original store.");

function enrollStore(tx: Tx, binding: ServeBinding, endpoint: RexEndpoint) {
  for (const statement of schema) tx.run(statement);
  tx.run(
    "INSERT INTO enrollment VALUES (1,?,?,?,?,?,?)",
    tx.file,
    binding.installation,
    binding.incarnation,
    endpoint.socket,
    endpoint.executable,
    endpoint.host
  );
  openStore(tx, binding);
}

/** Run inside the transaction that reads or changes the claims. */
function openStore(tx: Tx, binding: ServeBinding) {
  const definitions = tx.all("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name");
  if (definitions.length !== schema.length || definitions.some((row, i) => row.sql !== schema[i]))
    throw damaged();
  const rows = tx.all("SELECT * FROM enrollment");
  const row = rows[0];
  if (
    !row ||
    rows.length !== 1 ||
    row.file !== tx.file ||
    row.installation !== binding.installation ||
    row.incarnation !== binding.incarnation
  )
    throw refused("The Rex directory does not match this installation, ledger or original file.");
  const { socket, executable, host } = row;
  if (
    typeof socket !== "string" ||
    !socket.startsWith("/") ||
    typeof executable !== "string" ||
    !executable.startsWith("/") ||
    typeof host !== "string" ||
    !host
  )
    throw damaged();
  return { file: tx.file, endpoint: { socket, executable, host } };
}

function lookup(tx: Tx, key: Key): Link | undefined {
  const rows =
    "operation" in key
      ? tx.all("SELECT * FROM links WHERE operation=?", key.operation)
      : "topic" in key
        ? tx.all("SELECT * FROM links WHERE topic=? AND retired=0", key.topic)
        : tx.all("SELECT * FROM links WHERE session=? AND retired=0", key.session);
  const row = rows[0];
  if (!row) return;
  const { operation, topic, session, instance, retired } = row;
  if (
    rows.length !== 1 ||
    typeof operation !== "string" ||
    !validOperation(operation) ||
    typeof topic !== "string" ||
    normalizeTopic(topic) !== topic ||
    typeof session !== "string" ||
    !validSession(session) ||
    typeof instance !== "string" ||
    !instance ||
    (retired !== 0 && retired !== 1)
  )
    throw damaged();
  return { operation, topic, session, instance, retired: retired === 1 };
}

function insert(tx: Tx, pair: Pair, instance: string) {
  if (
    tx.run(
      "INSERT INTO links VALUES (?,?,?,?,0)",
      pair.operation,
      pair.topic,
      pair.session,
      instance
    ) !== 1
  )
    throw damaged();
}

function release(tx: Tx, operation: string) {
  if (tx.run("UPDATE links SET retired=1 WHERE operation=? AND retired=0", operation) !== 1)
    throw damaged();
}

export function directory(database: InstallationDatabase): RexDirectory {
  const reader = (tx: Tx, binding: ServeBinding) => ({
    store: openStore(tx, binding),
    lookup: (key: Key) => lookup(tx, key),
  });
  return {
    enroll: (binding, endpoint) =>
      database.transact("enroll", (tx) => enrollStore(tx, binding, endpoint)),
    read: (binding, use) => database.transact("read", (tx) => use(reader(tx, binding))),
    write: (binding, use) =>
      database.transact("write", (tx) =>
        use({
          ...reader(tx, binding),
          insert: (pair, instance) => insert(tx, pair, instance),
          release: (operation) => release(tx, operation),
        })
      ),
  };
}
