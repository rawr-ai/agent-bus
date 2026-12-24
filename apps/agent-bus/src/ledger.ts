import { mailboxStores } from "@agent-bus/bus/client";
import { bindFluree } from "../../../src/Fluree.ts";

// The writer, installation checks and first-use verification all open the same kind of ledger.
export const fluree = bindFluree(mailboxStores);
export const { layerFluree, createFlureeLedgerOnce } = fluree;
