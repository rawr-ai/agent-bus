// One writer observes both the settlement of local sends and a periodic
// history sample. Neither observation authorizes delivery or advances a read.
export const RECENT_COMMITS = 64;

export function makeRecipientHints() {
  let through = 0;
  const direct = new Map<string, number>();
  const pending = new Set<string>();

  return {
    get through() {
      return through;
    },
    // The entry's own commit matters. The settlement head can include a later
    // message, even for this same address. Never advance the sample on a send.
    note(address: string, t: number) {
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
    take(): Iterable<string> {
      if (pending.size === 0) return pending;
      const batch = Array.from(pending);
      pending.clear();
      return batch;
    },
    // Called only after a successful sample. Remember direct hints across pass
    // boundaries so we can skip a delayed copy while its commit is still known.
    sampled(head: number, rows: ReadonlyArray<readonly [string, number]>) {
      if (head < through) {
        direct.clear();
        pending.clear();
      }
      through = head;
      return rows.filter(([to, t]) => t > (direct.get(to) ?? 0)).map(([to]) => to);
    },
  };
}
