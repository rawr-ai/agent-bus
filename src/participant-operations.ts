import { Context, Effect, type Semaphore } from "effect";
import type { Bus } from "./Bus.ts";
import { withRequestOrigin } from "./fluree-request-summary.ts";
import type { Ledger } from "./Ledger.ts";
import { updateBulletin, updateDirectory } from "./Orientation.ts";
import { orient } from "./OrientationView.ts";
import type { BulletinUpdate, DirectoryUpdate, OrientRequest } from "./orientation-model.ts";
import type { ActivityInput, PublishInput, WakeInput } from "./participant-operations-contract.ts";
import { QueryGateway } from "./Query.ts";
import { MAX_WAIT_SECONDS } from "./timing.ts";
import type { CheckWakeBindingRequest, ObserveWakeRequest } from "./wake-observation.ts";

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

export const messagingOperations = (bus: Bus["Service"]) => ({
  publish: (params: typeof PublishInput.Type) =>
    bus.publish({ ...params, session: params.session }).pipe(
      Effect.map((sent) =>
        "status" in sent
          ? sent
          : {
              id: sent.message.id,
              ts: sent.message.ts,
              ...(sent.wake === undefined ? {} : { wake: sent.wake }),
              ...(sent.replayed === true ? { replayed: true as const } : {}),
            }
      ),
      withRequestOrigin("bus_write")
    ),
  activity: (params: typeof ActivityInput.Type) =>
    bus.activity({ ...params, session: params.session }).pipe(withRequestOrigin("bus_write")),
});

export const wakeOperations = (bus: Bus["Service"]) => ({
  wake: ({ session, fresh }: typeof WakeInput.Type) =>
    bus.wake(session, MAX_WAIT_SECONDS, fresh).pipe(withRequestOrigin("bus_wake")),
  observeWake: (params: typeof ObserveWakeRequest.Type) =>
    bus.observeWake(params).pipe(withRequestOrigin("bus_observe_wake")),
  checkWakeBinding: (params: typeof CheckWakeBindingRequest.Type) => bus.checkWakeBinding(params),
});
