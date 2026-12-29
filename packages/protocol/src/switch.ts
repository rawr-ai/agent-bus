import { Schema } from "effect";

// Private Unix control only. Neither the caller nor a reply can carry a home path.
const id = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/));
const key = {
  instanceId: Schema.String.check(Schema.isPattern(/^(?!(?:local|all)$)[a-z][a-z0-9_-]{0,31}$/)),
  oldGenerationId: id,
  attemptId: id,
};
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const unresolved = { caseId: digest, cohortId: digest };
export const SwitchRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("hold"),
    ...key,
    settlement: Schema.optionalKey(Schema.Struct({ ...unresolved, challenge: digest })),
  }),
  Schema.Struct({ action: Schema.Literal("status"), ...key }),
  Schema.Struct({
    action: Schema.Literal("release"),
    ...key,
    receipt: id,
    replacementGenerationId: id,
  }),
]);

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const token = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/));
const pending = Schema.Struct({
  threadId: token,
  clientUserMessageId: token,
  queueId: token,
  input: digest,
});
const report = {
  inventory: Schema.Struct({
    acceptedPending: count,
    unknownAdds: count,
    activeExecution: Schema.NullOr(count),
    unknownExecution: count,
    unprovenRoutes: Schema.NullOr(count),
  }),
  unanswered: Schema.Struct({ adds: count, removals: count, resumes: count, helpers: count }),
};
export const SwitchResult = Schema.Union([
  Schema.Struct({ phase: Schema.Literal("unknown") }),
  Schema.Struct({ ...key, phase: Schema.Literal("unknown") }),
  Schema.Struct({ ...key, ...report, ...unresolved, phase: Schema.Literal("unknown") }),
  Schema.Struct({ ...key, ...report, phase: Schema.Literals(["unknown", "draining"]) }),
  Schema.Struct({
    ...key,
    ...report,
    phase: Schema.Literal("held"),
    receipt: id,
    pending: Schema.Array(pending).check(Schema.isMaxLength(256)),
  }),
  Schema.Struct({ ...key, phase: Schema.Literal("released"), replacementGenerationId: id }),
]);
