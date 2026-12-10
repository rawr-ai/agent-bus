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

const { values } = parseArgs({
  options: {
    thread: { type: "string" },
    turn: { type: "string" },
    owner: { type: "boolean" },
    synthetic: { type: "boolean" },
  },
});

if (!values.thread) {
  console.error(
    "Usage: bun scripts/inspect-codex-wake.ts --thread ID [--turn ID] [--owner] [--synthetic]"
  );
  process.exit(2);
}

// The operator, not this parser, binds the answering connection to the owner.
const scope = {
  observer: values.owner ? "owner-confirmed-by-operator" : "independent",
  synthetic: values.synthetic === true,
};
const emit = (result: Record<string, unknown>) =>
  console.log(JSON.stringify({ ...scope, ...result }));

try {
  const input = await readInput();
  const value: unknown = input.trim() === "" ? undefined : JSON.parse(input);
  if (values.turn !== undefined) {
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
  emit(values.turn === undefined ? { runtime: "unverified" } : { turn: "unverified" });
}
