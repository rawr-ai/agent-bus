import { mailboxStores } from "@agent-bus/bus/client";
import { bindFluree } from "@agent-bus/store/providers/fluree";

// The writer, installation checks and first use share the same bound adapter.
export const { installation: fluree, layerFluree } = bindFluree(mailboxStores);
export const { createOnce: createFlureeLedgerOnce, exists: flureeLedgerExists } = fluree;
