import type { Bus } from "../../src/Bus.ts";

/** All callers on an installation borrow the same writer and its address locks. */
export interface Coordination {
  readonly bus: Bus["Service"];
}
