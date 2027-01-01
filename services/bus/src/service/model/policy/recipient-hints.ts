import type { Ledger } from "@agent-bus/store/contract";
import { Effect, Semaphore } from "effect";

// Send settlement and a periodic history sample can suggest a visit.
// Neither observation authorizes delivery or advances a read.
export const RECENT_COMMITS = 64;
const MAX_RECIPIENTS = 512;

function buffer() {
  const direct = new Map<string, number>();
  const pending = new Set<string>();
  const sampled = new Set<string>();
  const take = (addresses: Set<string>) => {
    const batch = Array.from(addresses);
    addresses.clear();
    return batch;
  };
  return {
    direct,
    pending,
    sampled,
    take: () => take(pending),
    takeSample: () => take(sampled),
  };
}

export function makeRecipientHints(resident = "") {
  let through = 0;
  const local = buffer();
  const stations = new Map([[resident, local]]);
  const sampling = Semaphore.makeUnsafe(1);
  let generation = 0;

  return {
    get through() {
      return through;
    },
    // Only the resident and authenticated sweep callers register a buffer.
    // A recipient's presence alone must never allocate one.
    forStation(installation: string, sample: Ledger["Service"]["recentRecipients"]) {
      const station = stations.get(installation) ?? buffer();
      stations.set(installation, station);
      return {
        take: station.take,
        recentRecipients:
          sample &&
          Effect.gen(function* () {
            // A concurrent reader waits for the same sample. A failed sample
            // leaves the cursor and any earlier suggestions intact.
            const before = generation;
            yield* sampling.withPermit(
              Effect.suspend(() => (before === generation ? sample : Effect.void))
            );
            return station.takeSample();
          }),
      };
    },
    // The entry's own commit matters. The settlement head can include a later
    // message, even for this same address. Never advance the sample on a send.
    note(address: string, t: number, installation = resident) {
      const station = stations.get(installation);
      if (!station) return;
      const { direct, pending } = station;
      if (t <= through || t <= (direct.get(address) ?? 0)) return;
      direct.set(address, t);
      pending.add(address);
      // Fast sweeps may finish without a sample. Bound both collections even then.
      if (direct.size > RECENT_COMMITS) {
        // Two concurrent sends can settle in the opposite order from their commits.
        let oldest = address;
        let first = t;
        for (const [peer, commit] of direct) {
          if (commit < first) {
            oldest = peer;
            first = commit;
          }
        }
        direct.delete(oldest);
        pending.delete(oldest);
      }
    },
    take: local.take,
    // The sample has no installation column. Each sweep filters by its own
    // direct evidence and roster, keeping first-hint order between samples.
    sampled(head: number, rows: ReadonlyArray<readonly [string, number]>) {
      const residentRows: string[] = [];
      for (const station of stations.values()) {
        const { direct, pending, sampled } = station;
        if (head < through) {
          direct.clear();
          pending.clear();
          sampled.clear();
        }
        for (const [address, t] of rows) {
          if (t <= (direct.get(address) ?? 0)) continue;
          if (station === local) residentRows.push(address);
          sampled.add(address);
          if (sampled.size > MAX_RECIPIENTS) {
            const oldest = sampled.values().next().value;
            if (oldest !== undefined) sampled.delete(oldest);
          }
        }
      }
      generation++;
      through = head;
      return residentRows;
    },
  };
}
