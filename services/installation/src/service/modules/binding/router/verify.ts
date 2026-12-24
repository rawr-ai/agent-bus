import { Effect } from "effect";
import { checkBinding } from "../model/policy";
import { module } from "../module";

export const verify = module.verify.effect(function* ({ input, context, errors }) {
  const { allowFirstCreate, expectedRecoveryHead: head, expectedRecoveryCommit: commit } = input;
  if ((head === undefined) !== (commit === undefined) || (allowFirstCreate && head !== undefined))
    return yield* Effect.fail(
      errors.LedgerError({
        message: "Supply both recovery anchor flags together, without --allow-first-create.",
      })
    );
  const recovery = head === undefined || commit === undefined ? undefined : { head, commit };
  return yield* checkBinding(context.files, context.history, allowFirstCreate, recovery).pipe(
    Effect.mapError((error) => errors[error._tag]({ message: error.message }))
  );
});
