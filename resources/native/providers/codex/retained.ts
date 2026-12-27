import { Effect, Schema } from "effect";
import {
  CodexError,
  type CodexTurn,
  type ReservedQueue,
  type RetainedCodex,
} from "../../contract.ts";
import { makeAdmission } from "./admission.ts";
import { codexInput, queuedItem } from "./connections.ts";
import { QUEUE_PAGE_SIZE } from "./limits.ts";

type Method = "thread/queue/list" | "thread/queue/add" | "thread/turns/list";

/** The original owner authenticates the link and its assignments. Call admit synchronously
 * at the write, never retry, and account for outstanding native calls even after abort. */
export interface OriginalConnection {
  /** Authenticated writer identity of this link, independent of enrollment or request data. */
  readonly ownerId: string;
  readonly assigned: (threadId: string) => boolean;
  readonly request: (
    method: Method,
    params: { readonly threadId: string } & Readonly<Record<string, unknown>>,
    admit: () => boolean,
    signal: AbortSignal
  ) => Promise<unknown>;
}

const unavailable = (method: Method) =>
  new CodexError({ method, message: "No complete answer from the original Codex connection" });

// A cursor is not a snapshot. Do not join pages sampled at different positions.
const submission = Schema.Struct({
  id: Schema.NonEmptyString,
  clientUserMessageId: Schema.NonEmptyString,
  input: Schema.Array(Schema.Unknown),
  responsesapiClientMetadata: Schema.optionalKey(Schema.Unknown),
});
const added = Schema.decodeUnknownEffect(Schema.Struct({ queuedSubmission: submission }));
const pending = Schema.decodeUnknownEffect(
  Schema.Struct({ data: Schema.Array(submission), nextCursor: Schema.Null })
);
const turns = Schema.decodeUnknownEffect(
  Schema.Struct({
    nextCursor: Schema.Null,
    data: Schema.Array(
      Schema.Struct({
        id: Schema.NonEmptyString,
        itemsView: Schema.Literal("full"),
        status: Schema.Literals(["completed", "inProgress", "interrupted", "failed"]),
        completedAt: Schema.NullOr(Schema.Number),
        items: Schema.Array(
          Schema.Struct({
            type: Schema.NonEmptyString,
            id: Schema.NonEmptyString,
            clientId: Schema.optionalKey(Schema.NullOr(Schema.String)),
            content: Schema.optionalKey(Schema.Unknown),
          })
        ),
      })
    ),
  })
);

/** Borrow only the owner's request capability. This provider cannot start or replace a helper,
 * resume a thread, remove a queue item or close the independently owned connection. */
export function retainedCodex(original: OriginalConnection): RetainedCodex {
  const gate = makeAdmission();
  const writable = () => !gate.admission.isClosed();
  const call = (method: Method, threadId: string, params: object, permitted: () => boolean) =>
    Effect.tryPromise({
      try: async (signal) => {
        let active = true;
        let issued = false;
        const admit = () => {
          if (!active || issued || signal.aborted || !original.assigned(threadId) || !permitted())
            return false;
          issued = true;
          return true;
        };
        try {
          if (!original.assigned(threadId)) throw unavailable(method);
          const reply = await original.request(method, { ...params, threadId }, admit, signal);
          if (!issued) throw unavailable(method);
          return reply;
        } finally {
          active = false;
        }
      },
      catch: () => unavailable(method),
    });

  const page = { cursor: null, limit: QUEUE_PAGE_SIZE };
  const list = (threadId: string, permitted: () => boolean) =>
    call("thread/queue/list", threadId, page, permitted).pipe(
      Effect.flatMap(pending),
      Effect.map(({ data }) => data.map(queuedItem)),
      Effect.mapError(() => unavailable("thread/queue/list"))
    );
  const queue: ReservedQueue = {
    list: (threadId) => list(threadId, writable),
    addReserved: (threadId, text, reservation) =>
      call(
        "thread/queue/add",
        threadId,
        {
          clientUserMessageId: reservation.clientUserMessageId,
          input: [{ type: "text", text, text_elements: [] }],
        },
        () => writable() && reservation.admit()
      ).pipe(
        Effect.flatMap(added),
        Effect.map((response) => queuedItem(response.queuedSubmission)),
        Effect.mapError(() => unavailable("thread/queue/add"))
      ),
  };

  return {
    ownerId: original.ownerId,
    admission: gate.admission,
    openQueue: Effect.as(gate.acquire, queue),
    inspect: (threadId, current) =>
      Effect.gen(function* () {
        const pending = yield* list(threadId, current);
        const response = yield* call(
          "thread/turns/list",
          threadId,
          { ...page, itemsView: "full", sortDirection: "desc" },
          current
        ).pipe(
          Effect.flatMap(turns),
          Effect.mapError(() => unavailable("thread/turns/list"))
        );
        const history: CodexTurn[] = [];
        for (const turn of response.data) {
          const users: Array<CodexTurn["users"][number]> = [];
          for (const item of turn.items) {
            if (item.type !== "userMessage") continue;
            if (!Array.isArray(item.content)) return yield* unavailable("thread/turns/list");
            users.push({
              itemId: item.id,
              clientId: item.clientId ?? undefined,
              ...codexInput(item.content),
            });
          }
          history.push({
            turnId: turn.id,
            status: turn.status,
            completedAt: turn.completedAt,
            users,
          });
        }
        return { pending, turns: history };
      }),
  };
}
