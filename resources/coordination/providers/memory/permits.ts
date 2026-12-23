import { Semaphore } from "effect";
import type { AddressPermits } from "../../contract.ts";

const keyed = () => {
  const locks = new Map<string, Semaphore.Semaphore>();
  return (address: string) => {
    let lock = locks.get(address);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(address, lock);
    }
    return lock.withPermit;
  };
};

export const addressPermits = (): AddressPermits => ({
  claiming: keyed(),
  exclusive: keyed(),
});

/** One pool per writer across all query operations, including presets. */
export const queryPool = () => Semaphore.makeUnsafe(4);
