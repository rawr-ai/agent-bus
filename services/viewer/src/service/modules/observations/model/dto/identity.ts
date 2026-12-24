import { wire } from "@agent-bus/protocol/wire";
import { Schema } from "effect";
import { IDENTITY_FIELDS } from "../../../../../../../../viewer/shared/public.ts";

export const identity = wire(Schema.Struct({ field: Schema.Literals(IDENTITY_FIELDS) }));
