import { Effect } from "effect";
import { initializeInstallation } from "../model/policy";
import { module } from "../module";

export const initialize = module.initialize.effect(function* ({ input, context, errors }) {
  const { flureeUrl: url, flureeLedger: ledger } = input;
  if ((url === undefined) !== (ledger === undefined))
    return yield* Effect.fail(
      errors.LedgerError({ message: "Supply both --fluree-url and --fluree-ledger, or neither." })
    );
  yield* initializeInstallation(
    context.files,
    url === undefined || ledger === undefined ? undefined : { url, ledger }
  ).pipe(Effect.mapError((error) => errors[error._tag]({ message: error.message })));
  return true as const;
});
