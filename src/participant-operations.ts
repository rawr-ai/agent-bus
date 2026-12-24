import { Context, Effect, type Semaphore } from "effect";
import type { Bus } from "./Bus.ts";
import { withRequestOrigin } from "./fluree-request-summary.ts";
import type { Ledger } from "./Ledger.ts";
import { updateBulletin, updateDirectory } from "./Orientation.ts";
import { orient } from "./OrientationView.ts";
import type { BulletinUpdate, DirectoryUpdate, OrientRequest } from "./orientation-model.ts";
import { QueryGateway } from "./Query.ts";

export const orientationReader =
  (gateway: QueryGateway["Service"], pool: Semaphore.Semaphore) =>
  (input: typeof OrientRequest.Type, budget?: number) =>
    orient(input, budget, pool).pipe(Effect.provideService(QueryGateway, gateway));

type Environment = Context.Context<Bus | Ledger | QueryGateway>;
export function orientationOperations(environment: Environment, pool: Semaphore.Semaphore) {
  const timedOrient = orientationReader(Context.get(environment, QueryGateway), pool);
  return {
    timedOrient,
    directory: (params: typeof DirectoryUpdate.Type) =>
      updateDirectory(params).pipe(Effect.provide(environment), withRequestOrigin("bus_write")),
    bulletin: (params: typeof BulletinUpdate.Type) =>
      updateBulletin(params).pipe(Effect.provide(environment), withRequestOrigin("bus_write")),
    orient: (params: typeof OrientRequest.Type) =>
      timedOrient(params).pipe(withRequestOrigin("bus_orientation")),
  };
}
