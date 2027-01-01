import { homedir } from "node:os";
import { join } from "node:path";
import { InstallationError, NoStore, type Refusal } from "@agent-bus/installation-files/contract";
import { loadInstallation } from "@agent-bus/installation-files/providers/files";
import { checkDesktopRouteFiles } from "@agent-bus/native/providers/codex";
import { LedgerError } from "@agent-bus/protocol/errors";
import type { FlureeConfig } from "@agent-bus/store/contract";
import { Effect, FileSystem, Schema } from "effect";
export const busDir = process.env.AGENT_BUS_DIR ?? join(homedir(), ".agent-bus");

export const checkDesktopFiles = Effect.fn(function* (routes: string) {
  const installation = yield* loadInstallation(busDir);
  const message = checkDesktopRouteFiles(join(busDir, "codex-desktops"), installation, routes);
  if (message !== undefined) return yield* new InstallationError({ message });
});

const peerId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
);

/** `config.json` in the bus directory, which names the Fluree ledger the bus uses. */
const ConfigJson = Schema.fromJsonString(
  Schema.Struct({
    fluree: Schema.optionalKey(Schema.Struct({ url: Schema.String, ledger: Schema.String })),
    batchUnfilteredMailboxHistory: Schema.optionalKey(Schema.Boolean),
    reuseUnchangedNativeActivity: Schema.optionalKey(Schema.Boolean),
    flureeRequestSummaryStart: Schema.optionalKey(Schema.Unknown),
    writerTracePort: Schema.optionalKey(Schema.Unknown),
    writerTraceHost: Schema.optionalKey(Schema.Unknown),
    codexSwitch: Schema.optionalKey(Schema.Unknown),
    codexDesktops: Schema.optionalKey(Schema.Unknown),
    codexOwnerInstance: Schema.optionalKey(Schema.Unknown),
    // A bare peer opts into manual participation only. Bind native dispatch to
    // the same explicit installation so replacing the peer cannot inherit it.
    stationPeer: Schema.optionalKey(
      Schema.Union([
        peerId,
        Schema.Struct({ installation: peerId, codex: Schema.Literal("ordinary") }),
      ])
    ),
    wakeEvidence: Schema.optionalKey(
      Schema.Struct({
        role: Schema.Literals(["serve", "request"]),
        peer: peerId,
      })
    ),
  })
);

const loadConfig = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = join(busDir, "config.json");
  if (!(yield* fs.exists(file))) return {};
  return yield* Schema.decodeUnknownEffect(ConfigJson)(yield* fs.readFileString(file));
});

/** The bearer token for the bus's Fluree server, written by the installer. */
const loadToken = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = join(busDir, "fluree-token");
  if (!(yield* fs.exists(file))) return undefined;
  return (yield* fs.readFileString(file)).trim();
});

const localFluree = Effect.gen(function* () {
  const {
    fluree,
    flureeRequestSummaryStart,
    writerTracePort,
    writerTraceHost,
    codexSwitch,
    codexDesktops,
    codexOwnerInstance,
    stationPeer,
    wakeEvidence,
    batchUnfilteredMailboxHistory,
    reuseUnchangedNativeActivity,
  } = yield* loadConfig;
  if (fluree === undefined) {
    return yield* new NoStore({
      message: `${join(busDir, "config.json")} has no Fluree ledger. Give it a "fluree" entry, as the installer writes: { "fluree": { "url": "http://127.0.0.1:8095", "ledger": "agent-bus:main" } }`,
    });
  }
  return {
    config: { ...fluree, token: yield* loadToken },
    flureeRequestSummaryStart,
    writerTrace: { port: writerTracePort, host: writerTraceHost },
    codexSwitch,
    codexDesktops,
    // Only omission selects the ordinary unchecked home. An invalid selection
    // keeps automatic dispatch held at the provider while manual reads work.
    codexOwnerInstance:
      codexOwnerInstance === undefined || typeof codexOwnerInstance === "string"
        ? codexOwnerInstance
        : "",
    stationPeer,
    wakeEvidence,
    batchUnfilteredMailboxHistory,
    reuseUnchangedNativeActivity,
  };
});
const flureeConfig = Effect.map(localFluree, (local) => local.config);

const requireStoreBinding = (config: FlureeConfig, installation: string) =>
  Effect.gen(function* () {
    if ((yield* loadInstallation(busDir)) !== installation) {
      return yield* new LedgerError({
        message: "The local installation changed; operator recovery is required.",
      });
    }
    const current = yield* flureeConfig;
    if (
      current.url !== config.url ||
      current.ledger !== config.ledger ||
      current.token !== config.token
    ) {
      return yield* new LedgerError({
        message: "The configured store changed; operator recovery is required.",
      });
    }
  });

export interface ServeInputs {
  readonly config: FlureeConfig;
  readonly installation: string;
}

export const serveInputs = Effect.gen(function* () {
  return { ...(yield* localFluree), installation: yield* loadInstallation(busDir) };
}).pipe(Effect.mapError(refusal));

function refusal(error: unknown): Refusal {
  if (
    error instanceof LedgerError ||
    error instanceof InstallationError ||
    error instanceof NoStore
  )
    return error;
  return new InstallationError({ message: "Could not read the local installation configuration." });
}

export const selectedSource = (
  fs: FileSystem.FileSystem,
  { config, installation }: ServeInputs
) => ({
  installation,
  config,
  unchanged: requireStoreBinding(config, installation).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.mapError(refusal)
  ),
});
