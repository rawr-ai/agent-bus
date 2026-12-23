import { Effect } from "effect";
import * as Client from "../../../../../../../src/client.ts";
import { module } from "../module";

export const publish = module.publish.effect(function* ({ input, context, errors }) {
  const refused = ({ message }: Client.BusCallError) => errors.BUS_CALL({ message });
  // An explicit session never requires a lookup or another runtime's environment.
  const runtime =
    input.session !== undefined
      ? "other"
      : (input.runtime ??
        (yield* context.upstream.runtimeOf(input.from).pipe(Effect.mapError(refused))));
  const session = yield* Client.sessionFor(runtime, input.session).pipe(Effect.mapError(refused));
  return yield* context.upstream
    .publish({
      from: input.from,
      session,
      to: input.to
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
      body: input.body,
      ...Client.defined({
        subject: input.subject,
        replyTo: input.replyTo,
        operation: input.operation,
      }),
    })
    .pipe(Effect.mapError(refused));
});
