import { carrierBytes } from "@agent-bus/protocol/carrier";
import {
  CheckWakeBindingRequest,
  MAX_WAKE_OBSERVATION_BYTES,
  ObserveWakeRequest,
  sameWakeBinding,
  WakeBindingCheck,
  WakeObservation,
} from "@agent-bus/protocol/wake";
import { Schema } from "effect";
import type { Exchange, WakePort } from "../../contract.ts";

const canonicalTimestamp = (value: string) => {
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3})(\d*)Z$/.exec(value);
  const millis = Date.parse(value);
  return (
    parts !== null &&
    !parts[2]?.endsWith("0") &&
    Number.isFinite(millis) &&
    new Date(millis).toISOString() === `${parts[1]}Z`
  );
};

/** Internal wake calls are never added to the hosted tools catalogue. */
export const wakePort = (exchange: Exchange): WakePort => ({
  observe: async (request: ObserveWakeRequest, signal: AbortSignal): Promise<WakeObservation> => {
    const input = Schema.decodeUnknownSync(ObserveWakeRequest, { onExcessProperty: "error" })(
      request
    );
    const result = await exchange("bus_observe_wake", { ...input }, signal);
    if (signal.aborted || result.isError || result.structuredContent === undefined)
      throw new Error("Wake observation unavailable.");
    const observation = Schema.decodeUnknownSync(WakeObservation, { onExcessProperty: "error" })(
      result.structuredContent
    );
    const coverage = observation.nextCoverage;
    if (
      observation.binding.address !== input.address ||
      observation.binding.session !== input.session ||
      observation.binding.runtime !== "other" ||
      observation.observationCut.incarnation !== observation.binding.incarnation ||
      !Number.isSafeInteger(observation.observationCut.head) ||
      (input.expectedBinding !== undefined &&
        !sameWakeBinding(input.expectedBinding, observation.binding)) ||
      (coverage !== undefined &&
        (!sameWakeBinding(coverage.binding, observation.binding) ||
          !Number.isSafeInteger(coverage.cursor) ||
          new Set(coverage.rung).size !== coverage.rung.length)) ||
      observation.ready !== (observation.latestEligibleAt !== undefined) ||
      (observation.latestEligibleAt !== undefined &&
        !canonicalTimestamp(observation.latestEligibleAt)) ||
      (observation.news && (!observation.ready || coverage === undefined)) ||
      (input.previousCoverage !== undefined &&
        coverage !== undefined &&
        coverage.cursor < input.previousCoverage.cursor) ||
      carrierBytes(observation) > MAX_WAKE_OBSERVATION_BYTES
    )
      throw new Error("Invalid wake observation.");
    return observation;
  },
  check: async (
    request: CheckWakeBindingRequest,
    signal: AbortSignal
  ): Promise<WakeBindingCheck> => {
    const input = Schema.decodeUnknownSync(CheckWakeBindingRequest, { onExcessProperty: "error" })(
      request
    );
    const result = await exchange("bus_check_wake_binding", { ...input }, signal);
    if (signal.aborted || result.isError || result.structuredContent === undefined)
      throw new Error("Wake binding unavailable.");
    const checked = Schema.decodeUnknownSync(WakeBindingCheck, { onExcessProperty: "error" })(
      result.structuredContent
    );
    if (
      !sameWakeBinding(checked.binding, input.expectedBinding) ||
      checked.binding.address !== input.address ||
      checked.binding.session !== input.session ||
      checked.binding.runtime !== "other" ||
      checked.observationCut.incarnation !== checked.binding.incarnation ||
      !Number.isSafeInteger(checked.observationCut.head) ||
      carrierBytes(checked) > MAX_WAKE_OBSERVATION_BYTES
    )
      throw new Error("Invalid wake binding.");
    return checked;
  },
});
