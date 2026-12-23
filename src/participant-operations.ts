import { Context, Effect, type Semaphore } from "effect";
import { Bus, ORIENTATION_JOIN_TOO_LARGE } from "./Bus.ts";
import { InvalidQuery, type Runtime, validSession } from "./domain.ts";
import { withRequestOrigin } from "./fluree-request-summary.ts";
import { Ledger } from "./Ledger.ts";
import { updateBulletin, updateDirectory } from "./Orientation.ts";
import { orient } from "./OrientationView.ts";
import type { BulletinUpdate, DirectoryUpdate, OrientRequest } from "./orientation-model.ts";
import type {
  ActivityInput,
  JoinInput,
  LeaveInput,
  OwnedInput,
  PublishInput,
  TakeoverInput,
  WakeInput,
} from "./participant-operations-contract.ts";
import { QueryGateway } from "./Query.ts";
import { MAX_ENVELOPE_BYTES } from "./query-contract.ts";
import { MAX_WAIT_SECONDS } from "./timing.ts";
import type { CheckWakeBindingRequest, ObserveWakeRequest } from "./wake-observation.ts";

/** Ownership observation deliberately bypasses Bus.owned, which records activity. */
export const ownedAddresses = Effect.fn("Mcp.ownedAddresses")(function* (
  session: string | undefined,
  runtime: Runtime
) {
  if (!validSession(session)) {
    return yield* new InvalidQuery({
      message: "Pass your runtime's own usable session id as session.",
    });
  }
  const bus = yield* Bus;
  const peers = yield* bus.peers;
  return {
    addresses: peers
      .filter((peer) => peer.presence.session === session && peer.presence.runtime === runtime)
      .map((peer) => peer.address)
      .sort(),
  };
});

type Environment = Context.Context<Bus | Ledger | QueryGateway>;
export function orientationOperations(environment: Environment, pool: Semaphore.Semaphore) {
  const gateway = Context.get(environment, QueryGateway);
  const timedOrient = (input: typeof OrientRequest.Type, budget?: number) =>
    orient(input, budget, pool).pipe(Effect.provideService(QueryGateway, gateway));
  const withOrientation = <T extends object>(joined: T, cwd: string) => {
    const fallback = {
      status: "UNAVAILABLE" as const,
      reason: "INADMISSIBLE" as const,
      section: "result" as const,
      message: ORIENTATION_JOIN_TOO_LARGE,
      recovery: { tool: "bus_orient" as const, input: { cwd } },
    };
    const occupied = Buffer.byteLength(JSON.stringify({ ...joined, orientation: null }), "utf8");
    const remaining = Math.max(0, MAX_ENVELOPE_BYTES - occupied + 4);
    return timedOrient({ cwd }, remaining).pipe(
      Effect.catchTag("InvalidQuery", () => Effect.succeed(fallback)),
      Effect.map((orientation) => ({
        ...joined,
        orientation:
          Buffer.byteLength(JSON.stringify({ ...joined, orientation }), "utf8") <=
          MAX_ENVELOPE_BYTES
            ? orientation
            : fallback,
      }))
    );
  };

  return {
    withOrientation,
    directory: (params: typeof DirectoryUpdate.Type) =>
      updateDirectory(params).pipe(Effect.provide(environment), withRequestOrigin("bus_write")),
    bulletin: (params: typeof BulletinUpdate.Type) =>
      updateBulletin(params).pipe(Effect.provide(environment), withRequestOrigin("bus_write")),
    orient: (params: typeof OrientRequest.Type) =>
      timedOrient(params).pipe(withRequestOrigin("bus_orientation")),
  };
}

export function membershipOperations(
  bus: Bus["Service"],
  withOrientation: ReturnType<typeof orientationOperations>["withOrientation"]
) {
  const join = ({ orient: requested, ...params }: typeof JoinInput.Type, holder?: string) =>
    bus
      .join({
        address: params.address,
        runtime: params.runtime,
        session: params.session,
        cwd: params.cwd,
        topics: params.topics,
        associations: params.associations,
        orient: requested,
        codexThreadId: params.codexThreadId,
        note: params.note,
        replay: params.replay,
        takeover: holder,
      })
      .pipe(
        Effect.flatMap((joined) =>
          requested !== true ? Effect.succeed(joined) : withOrientation(joined, params.cwd)
        ),
        withRequestOrigin("bus_write")
      );
  return {
    join: (params: typeof JoinInput.Type) => join(params),
    takeover: ({ holder, ...params }: typeof TakeoverInput.Type) => join(params, holder),
    ownedAddresses: ({ session, runtime }: typeof OwnedInput.Type) =>
      ownedAddresses(session, runtime).pipe(Effect.provideService(Bus, bus)),
    leave: ({ address, session }: typeof LeaveInput.Type) =>
      bus.leave(address, session).pipe(Effect.as({ address }), withRequestOrigin("bus_write")),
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
