import { Effect } from "effect";
import { withRequestOrigin } from "../../../../../../../../src/fluree-request-summary.ts";
import type {
  ActivityInput,
  PublishInput,
} from "../../../../../../../../src/participant-operations-contract.ts";
import type { makeMessaging } from "./messaging";

export const messagingOperations = (messaging: ReturnType<typeof makeMessaging>) => ({
  publish: (params: typeof PublishInput.Type) =>
    messaging.publish({ ...params, session: params.session }).pipe(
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
    messaging.activity({ ...params, session: params.session }).pipe(withRequestOrigin("bus_write")),
});
