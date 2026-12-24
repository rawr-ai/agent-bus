import { sameWakeBinding, WakeBinding } from "@agent-bus/protocol/wake";
import {
  validWatchText,
  WATCH_EVENT,
  type WatchRecord,
  type WatchStore,
} from "@agent-bus/watches/contract";
import { Schema } from "effect";

const decodeBinding = Schema.decodeUnknownSync(WakeBinding, { onExcessProperty: "error" });
const unavailable = () => new Error("Watch authority unavailable.");
type Prepare = { readonly address: string; readonly principal: string; readonly session: string };
type Resolve = { readonly address: string; readonly principal: string; readonly ticket: string };

export function bindWatchAuthority(store: WatchStore, resource: string) {
  const inScope = (row: WatchRecord, principal: string) =>
    row.principal === principal && row.resource === resource && row.event === WATCH_EVENT;

  return {
    async prepare(
      { address, principal, session }: Prepare,
      observe: (signal: AbortSignal) => Promise<WakeBinding>,
      signal: AbortSignal
    ): Promise<{ ticket: string }> {
      try {
        if (![address, principal, session].every(validWatchText)) throw unavailable();
        return await store.update(address, signal, async (active) => {
          const binding = decodeBinding(await observe(active));
          if (
            binding.address !== address ||
            binding.session !== session ||
            binding.runtime !== "other" ||
            !Object.values(binding).every(validWatchText)
          )
            throw unavailable();
          return (current) => {
            if (current && inScope(current, principal) && sameWakeBinding(current.binding, binding))
              return { kind: "keep" };
            return {
              kind: "replace",
              record: { principal, resource, event: WATCH_EVENT, binding },
            };
          };
        });
      } catch {
        throw unavailable();
      }
    },
    async resolve(
      { address, principal, ticket }: Resolve,
      signal: AbortSignal
    ): Promise<WakeBinding> {
      try {
        if (!validWatchText(address) || !validWatchText(principal)) throw unavailable();
        const row = store.match(address, ticket, signal);
        if (!row || !inScope(row, principal)) throw unavailable();
        return row.binding;
      } catch {
        throw unavailable();
      }
    },
  };
}
export type WatchAuthority = ReturnType<typeof bindWatchAuthority>;
