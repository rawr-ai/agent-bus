import { homedir } from "node:os";
import { join } from "node:path";
import { Effect, FileSystem, Schema } from "effect";
import { LedgerError } from "./domain.ts";
import * as Fluree from "./Fluree.ts";
import { loadInstallation } from "./installation.ts";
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
  verifyServeHistory,
} from "./serve-binding.ts";

export const busDir = process.env.AGENT_BUS_DIR ?? join(homedir(), ".agent-bus");

/** `config.json` in the bus directory, which names the Fluree ledger the bus uses. */
const ConfigJson = Schema.fromJsonString(
  Schema.Struct({
    fluree: Schema.optionalKey(Schema.Struct({ url: Schema.String, ledger: Schema.String })),
    batchUnfilteredMailboxHistory: Schema.optionalKey(Schema.Boolean),
    reuseUnchangedNativeActivity: Schema.optionalKey(Schema.Boolean),
    flureeRequestSummaryStart: Schema.optionalKey(Schema.Unknown),
    writerTracePort: Schema.optionalKey(Schema.Unknown),
    wakeEvidence: Schema.optionalKey(
      Schema.Struct({
        role: Schema.Literals(["serve", "request"]),
        peer: Schema.String.check(
          Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
        ),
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

/** `config.json` names no Fluree ledger, so the store can't open. */
export class NoStore extends Schema.TaggedError<NoStore>()("NoStore", { message: Schema.String }) {}

const localFluree = Effect.gen(function* () {
  const {
    fluree,
    flureeRequestSummaryStart,
    writerTracePort,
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
    writerTracePort,
    wakeEvidence,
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

export interface ServeInputs {
  readonly config: Fluree.FlureeConfig;
  readonly installation: string;
}

export const serveInputs = Effect.gen(function* () {
  return { ...(yield* localFluree), installation: yield* loadInstallation(busDir) };
});

export const noServingBinding = () =>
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

export const nativeServeBinding = (input: ServeInputs, incarnation: string) =>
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
export const verifyServingLedger = (
  { config, binding }: Serving,
  recovery?: ServeBinding["anchor"]
) =>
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

export const attachExistingLedger = (
  store: Fluree.BoundFluree,
  expected: {
    readonly expectedInstallation: string;
    readonly expectedIncarnation: string;
    readonly expectedHead: number;
    readonly expectedCommit: string;
  }
) =>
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
    const provider = store.layerFluree(config, { existingOnly: true });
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
export const admitFirstUse = (store: Fluree.BoundFluree, input: ServeInputs) =>
  Effect.gen(function* () {
    const { config, installation } = input;
    yield* requireStoreBinding(config, installation);
    if ((yield* readServeBinding(busDir, installation, config)) !== undefined)
      return yield* noServingBinding();

    const state = yield* inspectMailboxBootstrap(busDir, installation, config);
    const provider = store.layerFluree(config, { existingOnly: true });
    if (state.kind === "complete") {
      const binding = nativeServeBinding(input, state.incarnation);
      yield* verifyServingLedger({ config, binding }).pipe(Effect.provide(provider));
      yield* persistServeBinding(busDir, binding);
      return binding;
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
    const result = yield* store.createFlureeLedgerOnce(config);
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
    return binding;
  });

export const checkBinding = (
  store: Fluree.BoundFluree,
  allowFirstCreate: boolean,
  recovery?: ServeBinding["anchor"]
) =>
  Effect.gen(function* () {
    const input = yield* serveInputs;
    const binding = yield* existingServeBinding(input);
    if (binding !== undefined) {
      yield* verifyServingLedger({ config: input.config, binding }, recovery).pipe(
        Effect.provide(store.layerFluree(input.config, { existingOnly: true }))
      );
      return "bound" as const;
    }
    if (
      allowFirstCreate &&
      (yield* inspectMailboxBootstrap(busDir, input.installation, input.config)).kind === "unspent"
    ) {
      yield* requireStoreBinding(input.config, input.installation);
      return "reserved" as const;
    }
    return yield* noServingBinding();
  });
