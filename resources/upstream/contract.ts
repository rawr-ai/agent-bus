import type { Runtime } from "@agent-bus/protocol/identity";
import type { Effect } from "effect";
import type { BusCallError, Sent } from "../../src/client.ts";
import type { OrientationResult, OrientRequest } from "../../src/orientation-model.ts";
import type { Joined, JoinInput, PublishInput } from "../../src/participant-operations-contract.ts";
import type { Peers } from "../../src/query-contract.ts";

type Call<A> = Effect.Effect<A, BusCallError>;
export interface Upstream {
  readonly join: (input: typeof JoinInput.Type, holder?: string) => Call<typeof Joined.Type>;
  readonly publish: (input: typeof PublishInput.Type) => Call<typeof Sent.Type>;
  readonly peers: () => Call<typeof Peers.Type>;
  readonly orient: (input: typeof OrientRequest.Type) => Call<typeof OrientationResult.Type>;
  readonly runtimeOf: (address: string) => Call<Runtime>;
}
