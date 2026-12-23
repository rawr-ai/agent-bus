import { Effect } from "effect";
import { withRequestOrigin } from "../../../../../../../../src/fluree-request-summary.ts";
import type {
  JoinInput,
  LeaveInput,
  OwnedInput,
  TakeoverInput,
} from "../../../../../../../../src/participant-operations-contract.ts";
import type { makeMembership } from "./membership";
import { enrichJoin } from "./orientation";

export function membershipOperations(
  membership: ReturnType<typeof makeMembership>,
  timedOrient: Parameters<typeof enrichJoin>[0]
) {
  const withOrientation = enrichJoin(timedOrient);
  const join = ({ orient: requested, ...params }: typeof JoinInput.Type, holder?: string) =>
    membership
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
      membership.ownedAddresses(session, runtime),
    leave: ({ address, session }: typeof LeaveInput.Type) =>
      membership
        .leave(address, session)
        .pipe(Effect.as({ address }), withRequestOrigin("bus_write")),
  };
}
