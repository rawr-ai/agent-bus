import { homedir } from "node:os";
import { join } from "node:path";
import { readPrivateInstallationRecord } from "@agent-bus/installation-files/private-record";
import { openOrdinaryNative } from "@agent-bus/native/providers/codex";
import { Console, Effect, Schema } from "effect";
import { checkStation, startStation } from "./participant-station";
import { dispatchAuthority } from "./station-dispatch";
import { runStationDriver } from "./station-driver";
import { dispatchExchange, stationTargetRecord } from "./station-transport";

// Only the routing precondition belongs here. The authority checks the exact
// installation pair and history on discovery and every subsequent request.
const height = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const decodeTarget = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      station: Schema.String,
      codex: Schema.optionalKey(Schema.Literal("ordinary")),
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

// A retained writer selection can restrict this home. Never silently drop
// an owner check or switch policy when changing the installed entrypoint.
const checkOrdinary = (dir: string) =>
  Effect.tryPromise(async () => {
    const record = await readPrivateInstallationRecord(join(dir, "config.json"));
    if (record === undefined) return;
    const value: unknown = JSON.parse(record);
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      "codexOwnerInstance" in value ||
      "codexSwitch" in value ||
      "codexDesktops" in value
    )
      throw new Error("Conflicting native selection.");
  });

export const verifyStationBinding = Effect.gen(function* () {
  const link = yield* enrollment;
  const ordinary = link.target.codex === "ordinary";
  if (ordinary)
    yield* checkOrdinary(join(link.root, "..")).pipe(
      Effect.mapError(() => new Error("Cannot verify the ordinary Codex selection."))
    );
  yield* checkStation(link, ordinary).pipe(
    Effect.mapError(() => new Error("Cannot verify station enrollment with the authority."))
  );
});

export const serveStation = (port: number) =>
  Effect.gen(function* () {
    const link = yield* enrollment;
    const ready = Promise.withResolvers<URL>();
    const dir = join(link.root, "..");
    const open =
      link.target.codex === "ordinary"
        ? checkOrdinary(dir).pipe(Effect.andThen(openOrdinaryNative(dir, link.target.station)))
        : undefined;
    const home = yield* startStation(port, link, ready.resolve, open).pipe(
      Effect.mapError(
        () => new Error("Cannot start the station. Check its binding and local port.")
      )
    );
    const endpoint = yield* Effect.promise(() => ready.promise);
    yield* Console.log(endpoint.href);
    if (home) return yield* runStationDriver(home, dispatchAuthority(dispatchExchange(link)));
    if (open) yield* Effect.logWarning("Ordinary Codex unavailable. Station remains manual.");
    return yield* Effect.never;
  }).pipe(Effect.scoped);
