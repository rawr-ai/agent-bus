import type { Effect, Scope } from "effect";
import type { LedgerError, Message } from "../../src/domain.ts";
import type { Ledger } from "../../src/Ledger.ts";
import type { Pin, QueryGateway } from "../../src/Query.ts";

export type Route = {
  readonly end: number;
  readonly message: Pick<Message, "id" | "ts" | "to" | "pierce">;
};
export type WakeScanInput = {
  readonly from: number;
  readonly cut: Pin;
  readonly address: string;
  readonly topics: readonly string[];
};
export type WakeScanResult = {
  readonly routes: ReadonlyArray<Route>;
  /** Greatest typed subject in the closed windows, or empty if none. Absent if reuse is unsafe. */
  readonly upper?: string;
};

export type WakeScanHandler = (
  range: WakeScanInput,
  commit: string
) => Effect.Effect<WakeScanResult, LedgerError>;

/** The writer's dependencies all come from one admitted history. Only the
 * serving installation has a listener, scoped to its mounted local host. */
export interface Store {
  readonly installation: string;
  readonly ledger: Ledger["Service"];
  readonly gateway: QueryGateway["Service"];
  readonly listen?: (scan: WakeScanHandler) => Effect.Effect<void, LedgerError, Scope.Scope>;
}
