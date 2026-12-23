import { homedir } from "node:os";
import { join } from "node:path";
import { run } from "@agent-bus/app/server";
import { Console, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { HttpClient } from "effect/http";
import { LedgerError } from "./domain.ts";
import * as Fluree from "./Fluree.ts";
import { makeRequestSummary } from "./fluree-request-summary.ts";
import { InstallationError, initializeInstallation, loadInstallation } from "./installation.ts";
import * as Ledger from "./Ledger.ts";
import {
  completeMailboxBootstrap,
  inspectMailboxBootstrap,
  spendExistingAttachment,
  spendMailboxBootstrap,
} from "./mailbox-bootstrap.ts";
import { QueryGateway } from "./Query.ts";
import {
  persistServeBinding,
  readServeBinding,
  type ServeBinding,
  sameServeBinding,
  serveBindingCapability,
  verifyServeHistory,
} from "./serve-binding.ts";

const busDir = process.env.AGENT_BUS_DIR ?? join(homedir(), ".agent-bus");

/** `config.json` in the bus directory, which names the Fluree ledger the bus uses. */
const ConfigJson = Schema.fromJsonString(
  Schema.Struct({
    fluree: Schema.optionalKey(Schema.Struct({ url: Schema.String, ledger: Schema.String })),
    batchUnfilteredMailboxHistory: Schema.optionalKey(Schema.Boolean),
    reuseUnchangedNativeActivity: Schema.optionalKey(Schema.Boolean),
    flureeRequestSummaryStart: Schema.optionalKey(Schema.Unknown),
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

/** `config.json` names no Fluree ledger, so the store can't open. */
class NoStore extends Schema.TaggedError<NoStore>()("NoStore", { message: Schema.String }) {}

const localFluree = Effect.gen(function* () {
  const {
    fluree,
    flureeRequestSummaryStart,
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
    batchUnfilteredMailboxHistory,
    reuseUnchangedNativeActivity,
  };
});
const flureeConfig = Effect.map(localFluree, (local) => local.config);

/** Direct access to the store, for the machine's bus process. */
interface Serving {
  readonly config: Fluree.FlureeConfig;
  readonly binding: ServeBinding;
  readonly batchUnfilteredMailboxHistory?: boolean | undefined;
  readonly reuseUnchangedNativeActivity?: boolean | undefined;
}

const requireStoreBinding = (config: Fluree.FlureeConfig, installation: string) =>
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

interface ServeInputs {
  readonly config: Fluree.FlureeConfig;
  readonly installation: string;
}

const serveInputs = Effect.gen(function* () {
  return { ...(yield* localFluree), installation: yield* loadInstallation(busDir) };
});

const noServingBinding = () =>
  new LedgerError({
    message:
      "No serving binding. Restore the original installation's binding or use the explicit operator attachment procedure.",
  });

const makeServeBinding = (
  { config, installation }: ServeInputs,
  incarnation: string,
  era: number,
  anchor: ServeBinding["anchor"]
): ServeBinding => ({
  version: 1,
  installation,
  url: config.url,
  ledger: config.ledger,
  incarnation,
  era,
  anchor,
});

const nativeServeBinding = (input: ServeInputs, incarnation: string) =>
  makeServeBinding(input, incarnation, 1, { head: 1, commit: incarnation });

const existingServeBinding = (input: ServeInputs) =>
  Effect.gen(function* () {
    const { config, installation } = input;
    const binding = yield* readServeBinding(busDir, installation, config);
    if (binding !== undefined) return binding;
    const state = yield* inspectMailboxBootstrap(busDir, installation, config);
    return state.kind === "complete" ? nativeServeBinding(input, state.incarnation) : undefined;
  });

/** Reopen existing-only, then check again before constructing Bus or its listener. */
const verifyServingLedger = ({ config, binding }: Serving, recovery?: ServeBinding["anchor"]) =>
  Effect.gen(function* () {
    yield* requireStoreBinding(config, binding.installation);
    yield* verifyServeHistory(binding, recovery);
    yield* requireStoreBinding(config, binding.installation);
    if (
      !sameServeBinding(
        yield* existingServeBinding({ config, installation: binding.installation }),
        binding
      )
    )
      return yield* noServingBinding();
  });

const attachExistingLedger = (expected: {
  readonly expectedInstallation: string;
  readonly expectedIncarnation: string;
  readonly expectedHead: number;
  readonly expectedCommit: string;
}) =>
  Effect.gen(function* () {
    const input = yield* serveInputs;
    const { config, installation } = input;
    const refusal = () =>
      new LedgerError({
        message:
          "Explicit attachment requires the intended, unused installation identity. Restore a lost binding instead of selecting another history.",
      });
    if (expected.expectedInstallation !== installation) return yield* refusal();
    const state = yield* inspectMailboxBootstrap(busDir, installation, config);
    const saved = yield* readServeBinding(busDir, installation, config);
    const provider = Fluree.layerFluree(config, { existingOnly: true });
    if (state.kind === "attachment-spent") {
      if (
        saved === undefined ||
        saved.incarnation !== expected.expectedIncarnation ||
        saved.anchor.head !== expected.expectedHead ||
        saved.anchor.commit !== expected.expectedCommit
      )
        return yield* refusal();
      yield* verifyServingLedger({ config, binding: saved }).pipe(Effect.provide(provider));
      return;
    }
    if (state.kind !== "identity-only" || saved !== undefined) return yield* refusal();
    yield* requireStoreBinding(config, installation);
    const binding = yield* Effect.gen(function* () {
      const at = yield* (yield* QueryGateway).pin;
      const ledger = yield* Ledger.Ledger;
      const candidate = makeServeBinding(
        input,
        expected.expectedIncarnation,
        yield* ledger.ownershipEraAt(at),
        {
          head: expected.expectedHead,
          commit: expected.expectedCommit,
        }
      );
      yield* verifyServeHistory(candidate);
      return candidate;
    }).pipe(Effect.provide(provider));
    yield* requireStoreBinding(config, installation);
    if ((yield* readServeBinding(busDir, installation, config)) !== undefined)
      return yield* refusal();
    yield* spendExistingAttachment(busDir, installation, config);
    yield* persistServeBinding(busDir, binding);
  });

/** The only creating dispatch follows an exclusive, durable one-shot grant spend. */
const preServeAdmission = Effect.gen(function* () {
  const input = yield* serveInputs;
  const {
    config,
    installation,
    flureeRequestSummaryStart,
    batchUnfilteredMailboxHistory,
    reuseUnchangedNativeActivity,
  } = input;
  const serving = (binding: ServeBinding) => ({
    config,
    binding,
    flureeRequestSummaryStart,
    batchUnfilteredMailboxHistory,
    reuseUnchangedNativeActivity,
  });
  const persisted = yield* readServeBinding(busDir, installation, config);
  if (persisted !== undefined) return serving(persisted);

  const state = yield* inspectMailboxBootstrap(busDir, installation, config);
  const provider = Fluree.layerFluree(config, { existingOnly: true });
  if (state.kind === "complete") {
    const binding = nativeServeBinding(input, state.incarnation);
    yield* verifyServingLedger({ config, binding }).pipe(Effect.provide(provider));
    yield* persistServeBinding(busDir, binding);
    return serving(binding);
  }
  if (state.kind !== "unspent") return yield* noServingBinding();
  const exists = yield* Fluree.flureeLedgerExists(config);

  yield* requireStoreBinding(config, installation);
  if ((yield* readServeBinding(busDir, installation, config)) !== undefined)
    return yield* noServingBinding();
  yield* spendMailboxBootstrap(busDir, installation, config, exists);
  if (exists)
    return yield* new LedgerError({
      message:
        "The intended first-create ledger already exists. The reservation is spent; the ledger was not attached or changed.",
    });
  const result = yield* Fluree.createFlureeLedgerOnce(config);
  if (result.status !== "CREATED" || result.cut.head !== 1)
    return yield* new LedgerError({
      message:
        "Ledger creation is uncertain or conflicted; do not retry without operator recovery.",
    });

  const binding = nativeServeBinding(input, result.cut.incarnation);
  yield* verifyServeHistory(binding).pipe(Effect.provide(provider));
  yield* requireStoreBinding(config, installation);
  yield* completeMailboxBootstrap(busDir, installation, config, binding.incarnation);
  yield* persistServeBinding(busDir, binding);
  return serving(binding);
});

export const serve = (input: { readonly codex: Option.Option<string> }, port: number) =>
  Effect.gen(function* () {
    const serving = yield* preServeAdmission;
    const requestSummary = makeRequestSummary(serving.flureeRequestSummaryStart);
    const fs = yield* FileSystem.FileSystem;
    const http = yield* HttpClient.HttpClient;
    const existing = Fluree.layerFluree(serving.config, {
      existingOnly: true,
      unfilteredHistory: serving.batchUnfilteredMailboxHistory === true,
      reuseUnchangedNativeActivity: serving.reuseUnchangedNativeActivity === true,
      ...(requestSummary === undefined ? {} : { requestSummary }),
    }).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient)(http)));
    const verify = verifyServingLedger(serving).pipe(
      Effect.provideService(FileSystem.FileSystem, fs)
    );
    if (requestSummary) yield* Effect.forkScoped(requestSummary.report);
    return yield* run(port, Option.getOrUndefined(input.codex), [
      serving.binding,
      existing,
      verify,
    ]).pipe(
      Effect.catchTag("UnknownError", ({ cause: error }) => {
        if (
          error instanceof LedgerError ||
          error instanceof InstallationError ||
          error instanceof NoStore
        )
          return Effect.fail(error);
        return Effect.die(error);
      })
    );
  }).pipe(Effect.scoped);

export const verifyServeBinding = ({
  allowFirstCreate,
  expectedRecoveryHead,
  expectedRecoveryCommit,
}: {
  allowFirstCreate: boolean;
  expectedRecoveryHead: Option.Option<number>;
  expectedRecoveryCommit: Option.Option<string>;
}) =>
  Effect.gen(function* () {
    const head = Option.getOrUndefined(expectedRecoveryHead);
    const commit = Option.getOrUndefined(expectedRecoveryCommit);
    if ((head === undefined) !== (commit === undefined) || (allowFirstCreate && head !== undefined))
      return yield* new LedgerError({
        message: "Supply both recovery anchor flags together, without --allow-first-create.",
      });
    const recovery = head === undefined || commit === undefined ? undefined : { head, commit };
    const input = yield* serveInputs;
    const binding = yield* existingServeBinding(input);
    if (binding !== undefined) {
      yield* verifyServingLedger({ config: input.config, binding }, recovery).pipe(
        Effect.provide(Fluree.layerFluree(input.config, { existingOnly: true }))
      );
      yield* Console.log(serveBindingCapability);
      return;
    }
    if (
      allowFirstCreate &&
      (yield* inspectMailboxBootstrap(busDir, input.installation, input.config)).kind === "unspent"
    ) {
      yield* requireStoreBinding(input.config, input.installation);
      yield* Console.log("first-create-reservation-v1");
      return;
    }
    return yield* noServingBinding();
  });

export const bindExistingLedger = (expected: Parameters<typeof attachExistingLedger>[0]) =>
  attachExistingLedger(expected);

export const initialize = ({
  flureeUrl,
  flureeLedger,
}: {
  flureeUrl: Option.Option<string>;
  flureeLedger: Option.Option<string>;
}) =>
  Effect.gen(function* () {
    if (Option.isSome(flureeUrl) !== Option.isSome(flureeLedger)) {
      return yield* new LedgerError({
        message: "Supply both --fluree-url and --fluree-ledger, or neither.",
      });
    }
    const target =
      Option.isSome(flureeUrl) && Option.isSome(flureeLedger)
        ? { url: flureeUrl.value, ledger: flureeLedger.value }
        : undefined;
    yield* initializeInstallation(busDir, target);
  });
