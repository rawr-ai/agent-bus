import { Effect } from "effect";
import { checkReference } from "../../../../../../../viewer/shared/public.ts";
import { observationResult, unavailable } from "../model/errors";
import { module } from "../module";
export const investigationPage = module.investigationPage.effect(function* ({
  context,
  input,
  errors,
}) {
  if (!("reference" in checkReference(input.reference)))
    return yield* Effect.fail(errors.BAD_REQUEST({}));
  return yield* observationResult(
    context.observations.investigationPage(input),
    errors,
    (error) => {
      switch (error._tag) {
        case "BusError":
          return errors.BUS_ERROR({});
        case "IdentityMismatch":
          return errors.IDENTITY_MISMATCH({ data: { field: error.field } });
        case "PageRejected":
          return errors.PAGE_REJECTED({});
        default:
          return unavailable(errors)(error);
      }
    }
  );
});
