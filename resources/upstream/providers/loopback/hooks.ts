import { OwnedAddresses, Woken } from "@agent-bus/protocol/commands";
import { MAX_WAIT_SECONDS } from "@agent-bus/protocol/limits";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import type { HookCalls } from "../../contract.ts";
import { call } from "./transport.ts";

/** The Claude wake hook's deadline for one `bus_wake` call. */
export const WAKE_CALL_TIMEOUT_SECONDS = MAX_WAIT_SECONDS + 5;

export function hookCalls(port: number): HookCalls {
  const request = call(`http://127.0.0.1:${port}/mcp`);
  const http = Effect.provide(FetchHttpClient.layer);
  return {
    wake: (input) => request("bus_wake", Woken, input, WAKE_CALL_TIMEOUT_SECONDS).pipe(http),
    ownedAddresses: (session, runtime) =>
      request("bus_owned_addresses", OwnedAddresses, { session, runtime }).pipe(http),
  };
}
