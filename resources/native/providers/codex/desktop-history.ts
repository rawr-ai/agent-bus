import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { CodexError, type CodexTurn } from "../../contract.ts";
import { MAX_FIRST_LINE } from "./limits.ts";

const invalid = () =>
  new CodexError({
    method: "desktop-history",
    message: "cannot confirm a complete fixed Desktop history",
  });

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

const identity = (path: string) => {
  const stat = statSync(path, { bigint: true });
  if (!stat.isFile()) throw invalid();
  return { id: [stat.dev, stat.ino, stat.size, stat.ctimeNs].join(":"), size: Number(stat.size) };
};

/** Read one original, including older client sightings that a recent page cannot exclude.
 * Keep only the target user item and its turn. The journal checks the exact input and any
 * previously observed execution. An item completion never proves the turn ended. */
export function desktopHistory(
  home: string,
  path: string,
  threadId: string,
  clientId: string,
  input: (content: unknown) => { text: string; plainText: boolean }
) {
  return Effect.tryPromise({
    try: async (signal) => {
      if (!path.startsWith(join(home, "sessions") + "/") || realpathSync.native(path) !== path)
        throw invalid();
      const before = identity(path);
      let ordinal = 0;
      // Bound the entire uniqueness index even if every record starts another turn.
      let remainingIdBytes = MAX_FIRST_LINE;
      const starts = new Set<string>();
      let active: string | undefined;
      let match: CodexTurn | undefined;
      const record = (line: string) => {
        if (Buffer.byteLength(line) > MAX_FIRST_LINE) throw invalid();
        const row: unknown = JSON.parse(line);
        const payload = field(row, "payload");
        const type = field(row, "type");
        if (field(row, "ordinal") !== ordinal++ || typeof type !== "string" || !payload)
          throw invalid();
        if (ordinal === 1) {
          if (
            type !== "session_meta" ||
            field(payload, "id") !== threadId ||
            field(payload, "history_mode") !== "paginated" ||
            field(payload, "history_base") != null
          )
            throw invalid();
          return;
        }
        if (type === "session_meta") throw invalid();
        if (type !== "event_msg") return;
        const kind = field(payload, "type");
        const turnId = field(payload, "turn_id");
        if (typeof kind !== "string" || kind === "thread_rolled_back") throw invalid();
        const owner = field(payload, "thread_id");
        if (kind === "task_started") {
          if (owner !== undefined && owner !== threadId) throw invalid();
          if (typeof turnId !== "string" || !turnId || starts.has(turnId)) throw invalid();
          remainingIdBytes -= Buffer.byteLength(turnId);
          if (remainingIdBytes < 0) throw invalid();
          starts.add(turnId);
          active = turnId;
        } else if (kind === "item_completed") {
          const item = field(payload, "item");
          if (typeof field(item, "type") !== "string") throw invalid();
          const client = field(item, "client_id");
          if (client != null && typeof client !== "string") throw invalid();
          if (client !== clientId) return;
          const itemId = field(item, "id");
          if (
            match ||
            !active ||
            active !== turnId ||
            owner !== threadId ||
            field(item, "type") !== "UserMessage" ||
            typeof itemId !== "string" ||
            !itemId
          )
            throw invalid();
          match = {
            turnId: active,
            status: "inProgress",
            completedAt: null,
            users: [{ itemId, clientId, ...input(field(item, "content")) }],
          };
        } else if (kind === "task_complete" || kind === "turn_aborted") {
          if (match && match.turnId === turnId) {
            if (owner !== undefined && owner !== threadId) throw invalid();
            const at = field(payload, "completed_at");
            if (turnId !== active || typeof at !== "number" || !Number.isSafeInteger(at) || at <= 0)
              throw invalid();
            match = {
              ...match,
              status:
                kind === "turn_aborted"
                  ? "interrupted"
                  : field(payload, "error") != null
                    ? "failed"
                    : "completed",
              completedAt: at,
            };
          }
          if (active === turnId) active = undefined;
        }
      };
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let pending = "";
      let read = 0;
      for await (const bytes of Bun.file(path).stream()) {
        read += bytes.byteLength;
        if (signal.aborted || read > before.size) throw invalid();
        const lines = (pending + decoder.decode(bytes, { stream: true })).split("\n");
        pending = lines.pop() ?? "";
        if (Buffer.byteLength(pending) > MAX_FIRST_LINE) throw invalid();
        for (const line of lines) record(line);
      }
      if (read !== before.size || !ordinal || pending || decoder.decode()) throw invalid();
      return {
        turns: match ? [match] : [],
        // Check after relisting the queue. A new visit can retry a changing file.
        verify: Effect.try({
          try: () => {
            if (realpathSync.native(path) !== path || identity(path).id !== before.id)
              throw invalid();
          },
          catch: invalid,
        }),
      };
    },
    catch: invalid,
  });
}
