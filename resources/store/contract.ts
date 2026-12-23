import type { Context } from "effect";
import type { Ledger } from "../../src/Ledger.ts";
import type { QueryGateway } from "../../src/Query.ts";

/** The ledger and query gateway opened against one verified history. */
export interface Store {
  readonly installation: string;
  readonly context: Context.Context<Ledger | QueryGateway>;
}

// No provider catalogue exists when startup fails. Preserve a failed close
// across startApp's promise boundary without exposing the underlying cause.
export class StoreReleaseFailure extends Error {
  constructor() {
    super("Writer resource cleanup failed.");
  }
}
