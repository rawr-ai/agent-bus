import { homedir } from "node:os";
import { join } from "node:path";
import { readPrivateInstallationRecord } from "@agent-bus/installation-files/private-record";
import { openOrdinaryNative } from "@agent-bus/native/providers/codex";
import type { TelemetryResource } from "@habitat-ai/sdk/telemetry";
import { Console, Effect, Schema } from "effect";
import { checkStation, startStation } from "./participant-station";
import { dispatchAuthority } from "./station-dispatch";
import { deliveryState, runStationDriver } from "./station-driver";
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

const readTarget = Effect.gen(function* () {
  const root = join(process.env.AGENT_BUS_DIR ?? join(homedir(), ".agent-bus"), "station");
  if (Buffer.byteLength(join(root, "bus.sock")) > 103)
    return yield* Effect.fail(new Error("Station socket path is too long."));
  const target = yield* Effect.tryPromise(() => stationTargetRecord(root)).pipe(
    Effect.flatMap(decodeTarget),
    Effect.mapError(() => new Error("Cannot read the private station target."))
  );
  return { root, target };
});

// A first installation has no published ID. Only the operator can verify
// this reservation, and the check never starts a station or a native driver.
export const verifyPendingStation = Effect.fnUntraced(function* (installation: string) {
  const link = yield* readTarget;
  if (link.target.station !== installation || link.target.codex !== undefined)
    return yield* Effect.fail(new Error("Expected the reserved manual station."));
  yield* checkStation(link).pipe(
    Effect.mapError(() => new Error("Cannot verify station enrollment with the authority."))
  );
});

const enrollment = Effect.gen(function* () {
  const { root, target } = yield* readTarget;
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
const settings = (dir: string) =>
  Effect.tryPromise(async () => {
    const record = await readPrivateInstallationRecord(join(dir, "config.json"));
    const value: unknown = record === undefined ? {} : JSON.parse(record);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Invalid station configuration.");
    return {
      ordinary: !(
        "codexOwnerInstance" in value ||
        "codexSwitch" in value ||
        "codexDesktops" in value
      ),
      trace: {
        port: "writerTracePort" in value ? value.writerTracePort : undefined,
        host: "writerTraceHost" in value ? value.writerTraceHost : undefined,
      },
    };
  });

export const verifyStationBinding = Effect.gen(function* () {
  const link = yield* enrollment;
  const ordinary = link.target.codex === "ordinary";
  if (ordinary)
    yield* settings(join(link.root, "..")).pipe(
      Effect.filterOrFail(
        ({ ordinary }) => ordinary,
        () => new Error("Conflicting native selection.")
      ),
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
    // Discovery can take time. Check the local selection when opening the
    // home, then use that same private record to select loopback telemetry.
    const config = yield* Effect.cached(settings(dir).pipe(Effect.orElseSucceed(() => undefined)));
    const open =
      link.target.codex === "ordinary"
        ? Effect.flatMap(config, (selection) =>
            selection?.ordinary
              ? openOrdinaryNative(dir, link.target.station)
              : Effect.fail(new Error("Cannot verify the ordinary Codex selection."))
          )
        : undefined;
    let telemetry: TelemetryResource | undefined;
    const home = yield* startStation(port, link, ready.resolve, open, {
      destination: Effect.map(config, (selection) => selection?.trace),
      observe: (resource) => {
        telemetry = resource;
      },
    }).pipe(
      Effect.mapError(
        () => new Error("Cannot start the station. Check its binding and local port.")
      )
    );
    const endpoint = yield* Effect.promise(() => ready.promise);
    yield* Console.log(endpoint.href);
    if (home)
      return yield* runStationDriver(home, dispatchAuthority(dispatchExchange(link)), telemetry);
    if (open) {
      yield* Effect.logWarning("Ordinary Codex unavailable. Station remains manual.");
      yield* deliveryState(telemetry, "manual");
    }
    return yield* Effect.never;
  }).pipe(Effect.scoped);
