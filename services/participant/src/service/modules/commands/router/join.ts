import { Effect, Schema } from "effect";
import * as Client from "../../../../../../../src/client.ts";
import { Association } from "../../../../../../../src/domain.ts";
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
  const refused = ({ message }: Client.BusCallError) => errors.BUS_CALL({ message });
  const session = yield* Client.sessionFor(input.runtime, input.session).pipe(
    Effect.mapError(refused)
  );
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
        ...Client.defined({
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
