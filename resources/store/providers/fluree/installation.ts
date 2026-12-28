import type { Refusal } from "@agent-bus/installation-files/contract";
import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Effect, Layer } from "effect";
import { HttpClient } from "effect/http";
import type {
  FlureeConfig,
  InstallationHistory,
  InstallationStore,
  SelectedHistory,
} from "../../contract.ts";
import { InstallationReader, QueryGateway, StoreOpening } from "../../contract.ts";
import { installationHistory } from "../../runtime.ts";

/** Verification borrows the same store that the writer will use. */
export const installationReader = Layer.effect(
  InstallationReader,
  Effect.gen(function* () {
    const { instance, ownershipEraAt, sourceCommitAt } = yield* StoreOpening;
    const { pin } = yield* QueryGateway;
    return { instance, ownershipEraAt, sourceCommitAt, pin };
  })
);

interface Source {
  readonly installation: string;
  readonly config: FlureeConfig;
  readonly unchanged: Effect.Effect<void, Refusal>;
}

export function bindHistory(
  store: InstallationStore,
  http: HttpClient.HttpClient,
  selected: Effect.Effect<Source, Refusal>,
  firstUse?: Source
): InstallationHistory {
  const client = Layer.succeed(HttpClient.HttpClient)(http);
  const bind = ({ installation, config, unchanged }: Source): SelectedHistory => ({
    installation,
    target: { url: config.url, ledger: config.ledger },
    unchanged,
    existing: installationReader.pipe(
      Layer.provide(store.openExisting(config)),
      Layer.provide(client)
    ),
  });
  if (!firstUse) return { selected: Effect.map(selected, bind) };
  return {
    selected: Effect.map(selected, bind),
    firstUse: {
      ...bind(firstUse),
      exists: Effect.suspend(() => store.exists(firstUse.config)).pipe(Effect.provide(client)),
      createOnce: Effect.suspend(() => store.createOnce(firstUse.config)).pipe(
        Effect.provide(client)
      ),
    },
  };
}
export const historyProvider = (...args: Parameters<typeof bindHistory>) =>
  defineRuntimeProvider({
    id: "bus.store.fluree.installation",
    title: "Selected installation history",
    provides: installationHistory,
    requires: [],
    build: () =>
      providerFx.acquireRelease({
        acquire: Effect.sync(() => bindHistory(...args)),
        release: () => Effect.void,
      }),
  });
