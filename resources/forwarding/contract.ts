import type * as Native from "@agent-bus/protocol/mcp";
import type {
  CheckWakeBindingRequest,
  ObserveWakeRequest,
  WakeBindingCheck,
  WakeObservation,
} from "@agent-bus/protocol/wake";
// Keep native result channels intact without a dependency on the protected HTTP host.
export interface ExchangeResult {
  readonly content: readonly Readonly<Record<string, unknown>>[];
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: boolean;
  readonly _meta?: Record<string, unknown>;
}

type NativeName = Extract<
  (typeof Native)[keyof typeof Native],
  { readonly name: `bus_${string}` }
>["name"];
export type Exchange = (
  name: NativeName | "bus_observe_wake" | "bus_check_wake_binding",
  args: Record<string, unknown>,
  signal?: AbortSignal,
  /** Require a compatible result before a consuming operation can be dispatched. */
  requirement?: "work-references"
) => Promise<ExchangeResult>;

export interface WakePort {
  readonly observe: (request: ObserveWakeRequest, signal: AbortSignal) => Promise<WakeObservation>;
  readonly check: (
    request: CheckWakeBindingRequest,
    signal: AbortSignal
  ) => Promise<WakeBindingCheck>;
}

export interface Forwarding {
  readonly exchange: Exchange;
  readonly wake: WakePort;
}
/**
 * The complete hosted read result, as its client receives it, stays within 4 MiB: the carrier
 * budget the Bus admits leaves 64 KiB for JSON-RPC framing, resultType and both servers' _meta.
 */
export const HOSTED_RESULT_BYTES = 4 * 1024 * 1024;
export const HOSTED_READ_BYTES = HOSTED_RESULT_BYTES - 64 * 1024;
export class BeforeDispatch extends Error {}

/** The native Bus did not report the exact version this bridge is bound to. */
export class VersionMismatch extends BeforeDispatch {
  /** False when the Bus reported no usable version, so a difference is not established. */
  readonly confirmed: boolean;
  constructor(confirmed: boolean) {
    super();
    this.confirmed = confirmed;
  }
}
