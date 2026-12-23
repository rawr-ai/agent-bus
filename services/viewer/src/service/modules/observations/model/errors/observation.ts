import { Data } from "effect";
import type { IdentityField } from "../../../../../../../../viewer/shared/public.ts";
export class ObservationUnavailable extends Data.TaggedError("ObservationUnavailable") {}
export class ObservationTimeout extends Data.TaggedError("ObservationTimeout") {}
/** The bus answered an investigation page with an error: a refusal or its own failure. */
export class BusError extends Data.TaggedError("BusError") {}
/** An investigation page that is not the referenced reading, on the named field. */
export class IdentityMismatch extends Data.TaggedError("IdentityMismatch")<{
  readonly field: IdentityField;
}> {}
/** An investigation page that is not a valid history result. */
export class PageRejected extends Data.TaggedError("PageRejected") {}

export type Failure = ObservationUnavailable | ObservationTimeout;
export type InvestigationFailure = Failure | BusError | IdentityMismatch | PageRejected;
