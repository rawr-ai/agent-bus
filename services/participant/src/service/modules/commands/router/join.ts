import { defined } from "@agent-bus/protocol/commands";
import { Association } from "@agent-bus/protocol/identity";
import type { BusCallError } from "@agent-bus/upstream/contract";
import { Effect, Schema } from "effect";
import { sessionFor } from "../model/policy";
import { module } from "../module";

const associationsJson = Schema.fromJsonString(Schema.Array(Association));
export const join = module.join.effect(function* ({ input, context, errors }) {
  const associations =
    input.associations === undefined
      ? undefined
      : yield* Schema.decodeUnknownEffect(associationsJson)(input.associations).pipe(
          Effect.mapError(() =>
            errors.BUS_CALL({
              message:
                "--associations must be a JSON array of directory and concern ids. No join was sent.",
            })
          )
        );
  const refused = ({ message }: BusCallError) => errors.BUS_CALL({ message });
  const session = yield* sessionFor(input.runtime, input.session).pipe(Effect.mapError(refused));
  const topics =
    input.topics === undefined
      ? undefined
      : input.topics === ""
        ? []
        : input.topics.split(",").map((topic) => topic.trim());
  return yield* context.upstream
    .join(
      {
        address: input.address,
        runtime: input.runtime,
        session,
        cwd: input.cwd,
        replay: input.replay,
        ...(input.orient ? { orient: true } : {}),
        ...defined({
          associations,
          topics,
          codexThreadId: input.codexThread,
          note: input.note,
        }),
      },
      input.takeover
    )
    .pipe(Effect.mapError(refused));
});
