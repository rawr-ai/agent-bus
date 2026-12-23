/** Direct fixtures supply their own Bus layer in place of a Habitat application. */
import { Effect, Layer } from "effect";
import { runDeliverer } from "./codex.ts";
import { listener } from "./local-http.ts";
import { registrations } from "./mcp.ts";

export const layerHttp = (options: { readonly port: number; readonly version: string }) =>
  listener(options, registrations);

export const layer = (options: {
  readonly port: number;
  readonly version: string;
  /** The Codex CLI whose app-server queues nudges. */
  readonly codex: string | undefined;
}) =>
  Layer.mergeAll(
    layerHttp(options),
    Layer.effectDiscard(Effect.forkScoped(runDeliverer(options.codex)))
  );
