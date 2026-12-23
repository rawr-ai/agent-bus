import { Effect } from "effect";
import { module } from "../module";

export const deliver = module.deliver.effect(function* ({ input, context, errors }) {
  const { enqueue } = context;
  if (enqueue === undefined) return yield* Effect.fail(errors.QUEUE_UNAVAILABLE());

  let idle = false;
  const enqueued = yield* context
    .deliver(
      input.address,
      ({ subscriber, messages }) =>
        Effect.sync(() => {
          enqueue({ address: subscriber.address, messageIds: messages.map(({ id }) => id) });
          return true;
        }),
      {
        idle: () =>
          Effect.sync(() => {
            idle = true;
          }),
      }
    )
    .pipe(
      Effect.mapError(({ _tag, message }) =>
        _tag === "NotJoined" ? errors.NOT_JOINED({ message }) : errors.LEDGER_ERROR({ message })
      )
    );

  if (enqueued) return { status: "enqueued" };
  if (idle) return { status: "idle" };
  return { status: "skipped" };
});
