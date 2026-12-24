import type { Effect, Scope } from "effect";
import type { LedgerError } from "../../src/domain.ts";
import type { Ledger } from "../../src/Ledger.ts";
import type { QueryGateway } from "../../src/Query.ts";

/** The writer's dependencies all come from one admitted history. Only the
 * serving installation has a listener, scoped to its mounted local host. */
export interface Store {
  readonly installation: string;
  readonly ledger: Ledger["Service"];
  readonly gateway: QueryGateway["Service"];
  readonly listen?: Effect.Effect<void, LedgerError, Scope.Scope>;
}
