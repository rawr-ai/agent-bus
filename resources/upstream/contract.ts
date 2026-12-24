import {
  type Joined,
  type JoinInput,
  type OwnedAddresses,
  Published,
  type PublishInput,
  type WakeInput,
  type Woken,
} from "@agent-bus/protocol/commands";
import type { OrientationResult, OrientRequest } from "@agent-bus/protocol/orientation";
import type { Peers } from "@agent-bus/protocol/query";
import { type Effect, Schema } from "effect";

/** A failed call to the machine's bus process. */
export class BusCallError extends Schema.TaggedError<BusCallError>()("BusCallError", {
  message: Schema.String,
}) {}

/**
 * What the CLI reads back from bus_publish. The message is already stored when this decodes, so a
 * standing a newer serve adds still prints instead of failing a send that would invite a resend.
 */
export const Sent = Schema.Struct({
  id: Published.fields.id,
  replayed: Schema.optionalKey(Schema.Boolean),
  wake: Schema.optionalKey(
    Schema.Struct({
      t: Schema.Int,
      lacking: Schema.Array(Schema.Struct({ address: Schema.String, standing: Schema.String })),
      unlisted: Schema.optionalKey(Schema.Int),
    })
  ),
});

type Call<A> = Effect.Effect<A, BusCallError>;
export interface Upstream {
  readonly join: (input: typeof JoinInput.Type, holder?: string) => Call<typeof Joined.Type>;
  readonly publish: (input: typeof PublishInput.Type) => Call<typeof Sent.Type>;
  readonly peers: () => Call<typeof Peers.Type>;
  readonly orient: (input: typeof OrientRequest.Type) => Call<typeof OrientationResult.Type>;
}

/** Hooks can wait for their own session or observe its addresses. Neither call consumes mail. */
export interface HookCalls {
  readonly wake: (input: typeof WakeInput.Type) => Call<typeof Woken.Type>;
  readonly ownedAddresses: (
    session: string,
    runtime: "claude" | "codex"
  ) => Call<typeof OwnedAddresses.Type>;
}
