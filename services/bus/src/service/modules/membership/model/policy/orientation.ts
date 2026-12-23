import { Effect } from "effect";
import type { orientationReader } from "../../../../../../../../src/participant-operations.ts";
import { MAX_ENVELOPE_BYTES } from "../../../../../../../../src/query-contract.ts";

const ORIENTATION_JOIN_TOO_LARGE = "Orientation cannot fit alongside this committed join.";

export const orientationFallback = (cwd: string) => ({
  status: "UNAVAILABLE" as const,
  reason: "INADMISSIBLE" as const,
  section: "result" as const,
  message: ORIENTATION_JOIN_TOO_LARGE,
  recovery: { tool: "bus_orient" as const, input: { cwd } },
});

export const enrichJoin =
  (timedOrient: ReturnType<typeof orientationReader>) =>
  <T extends object>(joined: T, cwd: string) => {
    const fallback = orientationFallback(cwd);
    const occupied = Buffer.byteLength(JSON.stringify({ ...joined, orientation: null }), "utf8");
    const remaining = Math.max(0, MAX_ENVELOPE_BYTES - occupied + 4);
    return timedOrient({ cwd }, remaining).pipe(
      Effect.catchTag("InvalidQuery", () => Effect.succeed(fallback)),
      Effect.map((orientation) => ({
        ...joined,
        orientation:
          Buffer.byteLength(JSON.stringify({ ...joined, orientation }), "utf8") <=
          MAX_ENVELOPE_BYTES
            ? orientation
            : fallback,
      }))
    );
  };
