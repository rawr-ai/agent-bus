import type { Bus } from "../../../../../../../../src/Bus.ts";
import { withRequestOrigin } from "../../../../../../../../src/fluree-request-summary.ts";
import type { WakeInput } from "../../../../../../../../src/participant-operations-contract.ts";
import { MAX_WAIT_SECONDS } from "../../../../../../../../src/timing.ts";
import type { ObserveWakeRequest } from "../../../../../../../../src/wake-observation.ts";
import type { makeWakeObserver } from "./observation";

export const wakeOperations = (
  wake: Bus["Service"]["wake"],
  observer: ReturnType<typeof makeWakeObserver>
) => ({
  wake: ({ session, fresh }: typeof WakeInput.Type) =>
    wake(session, MAX_WAIT_SECONDS, fresh).pipe(withRequestOrigin("bus_wake")),
  observeWake: (params: typeof ObserveWakeRequest.Type) =>
    observer.observeWake(params).pipe(withRequestOrigin("bus_observe_wake")),
  checkWakeBinding: observer.checkWakeBinding,
});
