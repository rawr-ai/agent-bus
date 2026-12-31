import type {
  DispatchDecision,
  DispatchKey,
  DispatchObservation,
  DispatchReturn,
  DispatchSettlement,
  WakeBinding,
} from "@agent-bus/protocol/wake";
import type { Effect } from "effect";

/** The host binds these operations to one authenticated authority link. */
export interface DispatchAuthority {
  readonly observe: (binding: WakeBinding, joinId: string) => Effect.Effect<DispatchObservation>;
  readonly decide: (key: DispatchKey) => Effect.Effect<DispatchDecision>;
  readonly retire: (terminal: DispatchReturn) => Effect.Effect<DispatchSettlement>;
}
