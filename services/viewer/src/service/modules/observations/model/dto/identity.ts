import { Schema } from "effect";
import { wire } from "../../../../../../../../src/service-wire.ts";
import { IDENTITY_FIELDS } from "../../../../../../../../viewer/shared/public.ts";

export const identity = wire(Schema.Struct({ field: Schema.Literals(IDENTITY_FIELDS) }));
