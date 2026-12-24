import type { ORPCErrorConstructorMap } from "@orpc/contract";
import { Cause, Effect } from "effect";
import type {
  InvalidAssociations,
  InvalidQuery,
  InvalidTopics,
  LedgerError,
  NotJoined,
  NotOwner,
  PresenceConflict,
  QueryCapacity,
} from "../../../../../../src/domain.ts";
import type { failures } from "../dto";

type Domain = {
  INVALID_TOPICS: InvalidTopics;
  INVALID_ASSOCIATIONS: InvalidAssociations;
  PRESENCE_CONFLICT: PresenceConflict;
  INVALID_QUERY: InvalidQuery;
  LEDGER_ERROR: LedgerError;
  QUERY_CAPACITY: QueryCapacity;
  NOT_JOINED: NotJoined;
  NOT_OWNER: NotOwner;
};
type Constructors = ORPCErrorConstructorMap<typeof failures>;

export function busFailure<K extends keyof Constructors>(declared: Pick<Constructors, K>) {
  const errors: Partial<Constructors> = declared;
  function constructorFor<T extends keyof Domain>(code: T): Constructors[T] {
    // oRPC's proxy can return a constructor even for an undeclared code.
    const create = errors[code];
    if (!create || !Object.hasOwn(errors, code)) throw new Error("Undeclared Bus failure.");
    return create;
  }

  function refusal(error: Domain[keyof Domain]) {
    const { message } = error;
    switch (error._tag) {
      case "InvalidQuery":
        return constructorFor("INVALID_QUERY")({
          message,
          data: error.code ? { code: error.code } : {},
        });
      case "InvalidTopics":
        return constructorFor("INVALID_TOPICS")({ message });
      case "InvalidAssociations":
        return constructorFor("INVALID_ASSOCIATIONS")({ message });
      case "PresenceConflict":
        return constructorFor("PRESENCE_CONFLICT")({ message, data: { address: error.address } });
      case "NotJoined":
        return constructorFor("NOT_JOINED")({ message, data: { address: error.address } });
      case "NotOwner":
        return constructorFor("NOT_OWNER")({ message, data: { address: error.address } });
      case "LedgerError":
        return constructorFor("LEDGER_ERROR")({ message });
      case "QueryCapacity":
        return constructorFor("QUERY_CAPACITY")({ message });
    }
  }

  // The oRPC bridge squashes the Cause. A concurrent defect must never look
  // like a retryable refusal, even when it carries the same public code.
  return <A, R>(operation: Effect.Effect<A, Domain[K & keyof Domain], R>) =>
    operation.pipe(
      Effect.catchCause((cause) =>
        Cause.hasDies(cause)
          ? Effect.die(new Error("Unexpected Bus service failure."))
          : Effect.failCause(Cause.map(cause, refusal))
      )
    );
}
