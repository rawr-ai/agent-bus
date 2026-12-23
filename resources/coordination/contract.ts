import type { Effect, Semaphore } from "effect";

type Permit = (address: string) => Semaphore.Semaphore["withPermit"];

/** Ownership changes take claiming before exclusive. Sending only needs claiming. */
export interface AddressPermits {
  readonly claiming: Permit;
  readonly exclusive: Permit;
}

/** Process-local primitives shared by all invocations on this writer. */
export interface Coordination {
  readonly permits: AddressPermits;
  readonly pool: Semaphore.Semaphore;
  readonly draining: Effect.Effect<void>;
}
