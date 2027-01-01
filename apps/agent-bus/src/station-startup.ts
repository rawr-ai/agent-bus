import { homedir } from "node:os";
import { join } from "node:path";
import { readPrivateInstallationRecord } from "@agent-bus/installation-files/private-record";
import { Console, Effect, Schema } from "effect";
import { checkStation, startStation } from "./participant-station";
import { stationTargetRecord } from "./station-transport";

// Only the routing precondition belongs here. The authority checks the exact
// installation pair and history on discovery and every subsequent request.
const height = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const decodeTarget = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      station: Schema.String,
      authority: Schema.String,
      ledger: Schema.NonEmptyString,
      incarnation: Schema.NonEmptyString,
      era: height,
      anchor: Schema.Struct({ head: height, commit: Schema.NonEmptyString }),
    })
  ),
  { onExcessProperty: "error" }
);

const enrollment = Effect.gen(function* () {
  const root = join(process.env.AGENT_BUS_DIR ?? join(homedir(), ".agent-bus"), "station");
  if (Buffer.byteLength(join(root, "bus.sock")) > 103)
    return yield* Effect.fail(new Error("Station socket path is too long."));
  const target = yield* Effect.tryPromise(() => stationTargetRecord(root)).pipe(
    Effect.flatMap(decodeTarget),
    Effect.mapError(() => new Error("Cannot read the private station target."))
  );
  // A copied station directory cannot replace this installation's identity.
  const identity = yield* Effect.tryPromise(() =>
    readPrivateInstallationRecord(join(root, "..", "installation-id"))
  ).pipe(Effect.mapError(() => new Error("Cannot read the station installation ID.")));
  if (identity !== `${target.station}\n`)
    return yield* Effect.fail(new Error("Station installation does not match this target."));
  return { root, target };
});

export const verifyStationBinding = Effect.gen(function* () {
  const link = yield* enrollment;
  yield* checkStation(link).pipe(
    Effect.mapError(() => new Error("Cannot verify station enrollment with the authority."))
  );
});

export const serveStation = (port: number) =>
  Effect.gen(function* () {
    const link = yield* enrollment;
    const ready = Promise.withResolvers<URL>();
    yield* startStation(port, link, ready.resolve).pipe(
      Effect.mapError(
        () => new Error("Cannot start the station. Check its binding and local port.")
      )
    );
    const endpoint = yield* Effect.promise(() => ready.promise);
    yield* Console.log(endpoint.href);
    return yield* Effect.never;
  }).pipe(Effect.scoped);
