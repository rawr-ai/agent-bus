import { defined } from "@agent-bus/protocol/commands";
import { WorkReference } from "@agent-bus/protocol/messages";
import type { BusCallError } from "@agent-bus/upstream/contract";
import { Effect, Schema } from "effect";
import { runtimeOf, sessionFor } from "../model/policy";
import { module } from "../module";

const decodeReference = Schema.decodeUnknownEffect(Schema.fromJsonString(WorkReference), {
  onExcessProperty: "error",
});

export const publish = module.publish.effect(function* ({ input, context, errors }) {
  const reference = (flag: string, value: string | undefined) =>
    value === undefined
      ? Effect.succeed(undefined)
      : decodeReference(value).pipe(
          Effect.mapError(() =>
            errors.BUS_CALL({
              message: `${flag} must be a JSON object with a scoped namespace, id and optional HTTPS url. No publish was sent.`,
            })
          )
        );
  const issueRef = yield* reference("--issue-ref", input.issueRef);
  const prRef = yield* reference("--pr-ref", input.prRef);
  const refused = ({ message }: BusCallError) => errors.BUS_CALL({ message });
  // An explicit session never requires a lookup or another runtime's environment.
  const runtime =
    input.session !== undefined
      ? "other"
      : (input.runtime ??
        (yield* runtimeOf(context.upstream.peers, input.from).pipe(Effect.mapError(refused))));
  const session = yield* sessionFor(runtime, input.session).pipe(Effect.mapError(refused));
  return yield* context.upstream
    .publish({
      from: input.from,
      session,
      to: input.to
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
      body: input.body,
      ...defined({
        subject: input.subject,
        replyTo: input.replyTo,
        issueRef,
        prRef,
        operation: input.operation,
      }),
    })
    .pipe(Effect.mapError(refused));
});
