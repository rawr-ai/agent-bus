import { wire } from "@agent-bus/protocol/wire";
import { IDENTITY_FIELDS } from "@agent-bus/viewer-contract";
import { Schema } from "effect";

export const identity = wire(Schema.Struct({ field: Schema.Literals(IDENTITY_FIELDS) }));
