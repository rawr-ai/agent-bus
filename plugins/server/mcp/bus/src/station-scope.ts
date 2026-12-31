import type { JoinInput } from "@agent-bus/protocol/commands";
import { MIN_READ_RESULT_BYTES, type ReadInput } from "@agent-bus/protocol/mailbox";

// The carrier includes both result channels. Reserve the rest of the 8 MiB
// transport budget for framing so a committed read can always be replayed.
const readLimit = 4 * 1024 * 1024;
export const manualJoin = "Use a manual bus_join with runtime other or human and no native wake.";
export const keyedRead = `Use a consuming bus_read with readId and maxResultBytes from ${MIN_READ_RESULT_BYTES} to ${readLimit}. Use nextReadId from your last result. On a lost reply retry with the same readId and allowance. Peek is unavailable.`;

export const acceptsJoin = (input: typeof JoinInput.Type) =>
  (input.runtime === "other" || input.runtime === "human") && input.codexThreadId === undefined;

export const acceptsRead = (input: typeof ReadInput.Type) =>
  !!input.readId &&
  !input.peek &&
  input.maxResultBytes !== undefined &&
  input.maxResultBytes <= readLimit;
