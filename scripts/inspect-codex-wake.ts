import { parseArgs } from "node:util";
import { Option, Schema } from "effect";

const MAX_BYTES = 16 * 1024;
const readInput = async () => {
  const reader = Bun.stdin.stream().getReader();
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0;
    let text = "";
    while (true) {
      const item = await reader.read();
      if (item.done) return text + decoder.decode();
      bytes += item.value.byteLength;
      if (bytes > MAX_BYTES) throw new Error("Input too large");
      text += decoder.decode(item.value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
};

const readThread = Schema.decodeUnknownOption(
  Schema.Struct({
    result: Schema.Struct({
      thread: Schema.Struct({
        id: Schema.String,
        status: Schema.Struct({
          type: Schema.String,
          activeFlags: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
      }),
    }),
  })
);
const terminalTurn = Schema.decodeUnknownOption(
  Schema.Struct({
    method: Schema.Literal("turn/completed"),
    params: Schema.Struct({
      threadId: Schema.String,
      turn: Schema.Struct({
        id: Schema.String,
        status: Schema.Literals(["completed", "interrupted", "failed"]),
        error: Schema.optionalKey(
          Schema.NullOr(Schema.Struct({ codexErrorInfo: Schema.optionalKey(Schema.Unknown) }))
        ),
      }),
    }),
  })
);

// Older captures omit timing fields. Check their event-specific shape when
// present, but only the submitted input contributes to the reference.
const timestamp = Schema.optionalKey(Schema.Int);
const envelope = {
  jsonrpc: Schema.optionalKey(Schema.Literal("2.0")),
  emittedAtMs: timestamp,
};
const itemScope = { threadId: Schema.NonEmptyString, turnId: Schema.NonEmptyString };
const userMessage = {
  type: Schema.Literal("userMessage"),
  id: Schema.optionalKey(Schema.NonEmptyString),
  clientId: Schema.String.check(Schema.isUUID(7), Schema.isLowercased()),
  startedAtMs: timestamp,
  content: Schema.Tuple([
    Schema.Struct({
      type: Schema.Literal("text"),
      text: Schema.NonEmptyString,
      text_elements: Schema.Tuple([]),
    }),
  ]),
};
const userItem = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({
      ...envelope,
      method: Schema.Literal("item/started"),
      params: Schema.Struct({
        ...itemScope,
        startedAtMs: timestamp,
        item: Schema.Struct({ ...userMessage, completedAtMs: Schema.optionalKey(Schema.Null) }),
      }),
    }),
    Schema.Struct({
      ...envelope,
      method: Schema.Literal("item/completed"),
      params: Schema.Struct({
        ...itemScope,
        completedAtMs: timestamp,
        contentTokenCount: Schema.optionalKey(
          Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
        ),
        item: Schema.Struct({ ...userMessage, completedAtMs: timestamp }),
      }),
    }),
    // A paginated rollout stores both identities on the completed item event.
    // A legacy user_message alone cannot identify its thread or turn.
    Schema.Struct({
      timestamp: Schema.String.check(
        Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
      ),
      ordinal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      type: Schema.Literal("event_msg"),
      payload: Schema.Struct({
        type: Schema.Literal("item_completed"),
        thread_id: Schema.NonEmptyString,
        turn_id: Schema.NonEmptyString,
        started_at_ms: Schema.Int,
        completed_at_ms: Schema.Int,
        item: Schema.Struct({
          type: Schema.Literal("UserMessage"),
          id: Schema.NonEmptyString,
          client_id: userMessage.clientId,
          content: userMessage.content,
        }),
      }),
    }),
  ]),
  { onExcessProperty: "error" }
);

// In valid JSON each colon outside a string marks one member. A duplicate
// (even an escaped spelling) disappears when JSON.parse keeps the last value.
const members = (json: string) => json.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length - 1;

const waitingFlags = new Set(["waitingOnApproval", "waitingOnUserInput"]);
const refusalCodes = new Set([
  "cyberPolicy",
  "bioPolicy",
  "misalignmentPolicyViolation",
  "inferenceHookDenied",
]);
const limitCodes = new Set([
  "usageLimitExceeded",
  "rateLimitExceeded",
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
]);

const errorClass = (code: unknown) => {
  if (typeof code !== "string") return "unverified";
  if (refusalCodes.has(code)) return "policy-refusal";
  if (limitCodes.has(code)) return "limit-reported";
  if (code === "sessionBudgetExceeded") return "session-budget";
  if (code === "modelNotFound") return "model-not-found";
  return "unverified";
};

function options() {
  try {
    return parseArgs({
      tokens: true,
      options: {
        thread: { type: "string" },
        turn: { type: "string" },
        owner: { type: "boolean" },
        synthetic: { type: "boolean" },
        match: { type: "string" },
      },
    });
  } catch {
    // Parser errors can include private arguments.
    return undefined;
  }
}

const args = options();
const argv = process.argv.slice(2);
const comparing = argv.some((arg) => arg === "--match" || arg.startsWith("--match="));
if (!comparing && !args?.values.thread) {
  console.error(
    "Usage: bun scripts/inspect-codex-wake.ts --thread ID [--turn ID] [--owner] [--synthetic] [--match HEX]"
  );
  process.exit(2);
}

// The operator, not this parser, binds the answering connection to the owner.
const values = args?.values ?? {
  owner: argv.includes("--owner"),
  synthetic: argv.includes("--synthetic"),
  thread: undefined,
  turn: undefined,
  match: undefined,
};
const scope = {
  observer: values.owner ? "owner-confirmed-by-operator" : "independent",
  synthetic: values.synthetic === true,
};
const emit = (result: Record<string, unknown>) =>
  console.log(JSON.stringify({ ...scope, ...result }));

function matchesInput(input: string, value: unknown) {
  if (
    !values.owner ||
    !values.match ||
    !/^[0-9a-f]{64}$/.test(values.match) ||
    args?.tokens.length !== Object.keys(values).length
  )
    return false;
  const found = userItem(value);
  if (Option.isNone(found) || members(input) !== members(JSON.stringify(value))) return false;
  const event = "params" in found.value ? found.value.params : found.value.payload;
  const thread = "threadId" in event ? event.threadId : event.thread_id;
  const turn = "turnId" in event ? event.turnId : event.turn_id;
  if (thread !== values.thread || turn !== values.turn) return false;
  const { item } = event;
  const client = "clientId" in item ? item.clientId : item.client_id;
  const bytes = JSON.stringify(["agent-bus.codex.add.v1", thread, client, item.content[0].text]);
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex") === values.match;
}

try {
  const input = await readInput();
  const value: unknown = input.trim() === "" ? undefined : JSON.parse(input);
  if (comparing) {
    emit({ nudgeInput: matchesInput(input, value) ? "matched" : "unverified" });
  } else if (values.turn !== undefined) {
    const found = terminalTurn(value);
    if (
      !values.owner ||
      Option.isNone(found) ||
      found.value.params.threadId !== values.thread ||
      found.value.params.turn.id !== values.turn
    ) {
      emit({ turn: "unverified" });
    } else {
      const { status, error } = found.value.params.turn;
      emit({
        turn: status,
        error: status === "completed" ? "none" : errorClass(error?.codexErrorInfo),
      });
    }
  } else {
    const found = readThread(value);
    if (Option.isNone(found) || found.value.result.thread.id !== values.thread) {
      emit({ runtime: "unverified" });
    } else {
      const { type, activeFlags } = found.value.result.thread.status;
      if (values.owner && type === "idle") {
        emit({ runtime: "idle" });
      } else if (
        values.owner &&
        type === "active" &&
        activeFlags !== undefined &&
        activeFlags.every((flag) => waitingFlags.has(flag))
      ) {
        emit(
          activeFlags.length === 0
            ? { runtime: "running" }
            : { runtime: "waiting", waitingFor: [...new Set(activeFlags)] }
        );
      } else {
        emit({ runtime: "unverified" });
      }
    }
  }
} catch {
  // Never print malformed input, Codex error text or schema diagnostics.
  if (comparing) emit({ nudgeInput: "unverified" });
  else emit(values.turn === undefined ? { runtime: "unverified" } : { turn: "unverified" });
}
