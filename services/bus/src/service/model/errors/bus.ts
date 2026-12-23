import type { ORPCErrorConstructorMap } from "@orpc/contract";
import type {
  InvalidQuery,
  LedgerError,
  NotJoined,
  NotOwner,
  QueryCapacity,
} from "../../../../../../src/domain.ts";
import type { failures } from "../../contract";

export const busFailure =
  (errors: ORPCErrorConstructorMap<typeof failures>) =>
  (error: InvalidQuery | LedgerError | QueryCapacity | NotJoined | NotOwner) => {
    const { message } = error;
    switch (error._tag) {
      case "InvalidQuery":
        return errors.INVALID_QUERY({ message, data: error.code ? { code: error.code } : {} });
      case "NotJoined":
        return errors.NOT_JOINED({ message, data: { address: error.address } });
      case "NotOwner":
        return errors.NOT_OWNER({ message, data: { address: error.address } });
      case "LedgerError":
        return errors.LEDGER_ERROR({ message });
      case "QueryCapacity":
        return errors.QUERY_CAPACITY({ message });
    }
  };
