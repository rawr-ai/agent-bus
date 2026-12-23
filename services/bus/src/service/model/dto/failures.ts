import { Schema } from "effect";
import { InvalidQuery } from "../../../../../../src/domain.ts";
import { wire } from "../../../../../../src/service-wire.ts";

export const addressFailure = wire(Schema.Struct({ address: Schema.String }));
export const invalidQueryData = wire(Schema.Struct({ code: InvalidQuery.fields.code }));
