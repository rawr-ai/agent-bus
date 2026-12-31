import type { JoinInput } from "@agent-bus/protocol/commands";
import { MIN_READ_RESULT_BYTES, type ReadInput } from "@agent-bus/protocol/mailbox";

export const stationNames: ReadonlySet<string> = new Set([
  "bus_join",
  "bus_read",
  "bus_orient",
  "bus_peers",
  "bus_queries",
  "bus_run_query",
]);

export const savedQueries =
  "Use bus_queries to discover saved queries and bus_run_query to page through them. Raw SPARQL is available only to resident clients.";

// The carrier includes both result channels. Reserve the rest of the 8 MiB
// transport budget for framing so a committed read can always be replayed.
export const readLimit = 4 * 1024 * 1024;
export const manualJoin =
  "Use bus_join with your own address and session and runtime other or human. This station has no native wake. Set orient to true for current guidance.";
export const keyedRead = `Use bus_read to mark returned mail read. Pass readId and maxResultBytes from ${MIN_READ_RESULT_BYTES} to ${readLimit}. Use nextReadId from your last join or read. On a lost reply retry with the same readId and allowance. Peek is unavailable. For past mail use the history saved query.`;

export const acceptsJoin = (input: typeof JoinInput.Type) =>
  (input.runtime === "other" || input.runtime === "human") && input.codexThreadId === undefined;

export const acceptsRead = (input: typeof ReadInput.Type) =>
  !!input.readId &&
  !input.peek &&
  input.maxResultBytes !== undefined &&
  input.maxResultBytes <= readLimit;
