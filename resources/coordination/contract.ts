import type { Bus } from "../../src/Bus.ts";
import type { Holds } from "../../src/codex.ts";
import type { QueryExecution } from "../../src/query-execution.ts";

/** All callers on an installation borrow the same writer and its address locks. */
export interface Coordination {
  readonly queries: QueryExecution;
  readonly holds: Holds;
  readonly bus: Bus["Service"];
}
