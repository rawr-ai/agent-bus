import type { WakeInput } from "@agent-bus/protocol/commands";
import { MAX_WAIT_SECONDS } from "@agent-bus/protocol/limits";
import type { ObserveWakeRequest } from "@agent-bus/protocol/wake";
import { withRequestOrigin } from "../../../../../../../../src/fluree-request-summary.ts";
import type { makeWakeObserver } from "./observation";
import type { makeSessionWake } from "./session";

export const wakeOperations = (
  wake: ReturnType<typeof makeSessionWake>,
  observer: ReturnType<typeof makeWakeObserver>
) => ({
  wake: ({ session, fresh }: typeof WakeInput.Type) =>
    wake(session, MAX_WAIT_SECONDS, fresh).pipe(withRequestOrigin("bus_wake")),
  observeWake: (params: typeof ObserveWakeRequest.Type) =>
    observer.observeWake(params).pipe(withRequestOrigin("bus_observe_wake")),
  checkWakeBinding: observer.checkWakeBinding,
});
