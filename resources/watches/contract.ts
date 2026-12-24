import type { WakeBinding } from "@agent-bus/protocol/wake";

export const WATCH_EVENT = "mail.wake";
export const MAX_WATCH_ROW_BYTES = 16_384;
export const validWatchText = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  Buffer.byteLength(value, "utf8") <= MAX_WATCH_ROW_BYTES &&
  Buffer.from(value, "utf8").toString("utf8") === value;

export interface WatchRecord {
  readonly principal: string;
  readonly resource: string;
  readonly event: string;
  readonly binding: WakeBinding;
}

export type WatchChange = (
  current: WatchRecord | undefined
) => { readonly kind: "keep" } | { readonly kind: "replace"; readonly record: WatchRecord };

export interface WatchStore {
  /** Serialize preparation outside the write transaction. Apply its decision
   * synchronously against the same revision. Return a new ticket only after commit. */
  update(
    address: string,
    signal: AbortSignal,
    prepare: (signal: AbortSignal) => Promise<WatchChange>
  ): Promise<{ ticket: string }>;
  /** Compare the canonical ticket in constant time. The caller must still check scope. */
  match(address: string, ticket: string, signal: AbortSignal): WatchRecord | undefined;
}
