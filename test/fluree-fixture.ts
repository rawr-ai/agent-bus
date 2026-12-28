import { Ledger, StoreOpening } from "@agent-bus/store/contract";
import { Effect, Layer } from "effect";
import { openFluree } from "../resources/store/providers/fluree/adapter.ts";
import { makeLedger } from "../services/bus/src/service/middleware/stores.ts";

/** Disposable test histories may create missing ledgers. Installed writers
 * instead verify their existing opening before constructing the Bus service. */
export const layerFluree = (...args: Parameters<typeof openFluree>) =>
  Layer.effect(Ledger)(Effect.map(StoreOpening, makeLedger)).pipe(
    Layer.provideMerge(openFluree(...args))
  );
