import { hostname } from "node:os";
import { addressPermits } from "@agent-bus/coordination/providers/memory/permits";
import { Context, Effect, Layer } from "effect";
import { makeOwnership } from "../services/bus/src/service/model/policy/index.ts";
import { makeMembership } from "../services/bus/src/service/modules/membership/model/policy/index.ts";
import { Bus, makeBus, originFor } from "../src/Bus.ts";
import { Ledger } from "../src/Ledger.ts";
import { MAX_STORED_ENTRY_BYTES } from "../src/message-carrier.ts";
import { QueryGateway } from "../src/Query.ts";

export type { JoinInput } from "../services/bus/src/service/modules/membership/model/policy/index.ts";

/** Direct tests can exercise membership and the Bus engine under the same address locks. */
export class BusFixture extends Context.Service<
  BusFixture,
  Bus["Service"] & ReturnType<typeof makeMembership>
>()("agent-bus/test/BusFixture") {}

export const layerBus = (
  installation: string,
  hostOf = hostname,
  storedEntryBytes = MAX_STORED_ENTRY_BYTES
) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const ledger = yield* Ledger;
      const gateway = yield* QueryGateway;
      const permits = addressPermits();
      const ownership = makeOwnership(installation, ledger);
      const bus = makeBus(ownership, hostOf, storedEntryBytes)(ledger, gateway, permits);
      const membership = makeMembership(ownership, ledger, permits, (cwd) =>
        originFor(cwd, hostOf)
      );
      return Context.make(Bus, bus).pipe(Context.add(BusFixture, { ...bus, ...membership }));
    })
  );
