import type { Context } from "effect";
import type { Ledger } from "../../src/Ledger.ts";
import type { QueryGateway } from "../../src/Query.ts";

/** The ledger and query gateway opened against one verified history. */
export interface Store {
  readonly installation: string;
  readonly context: Context.Context<Ledger | QueryGateway>;
}
