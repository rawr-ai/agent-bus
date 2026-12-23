import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Schema } from "effect";
import { InvalidQuery } from "../../../../src/domain.ts";
import { wire } from "./model/dto";
import { contract as mailbox } from "./modules/mailbox/contract";
import { contract as membership } from "./modules/membership/contract";
import { contract as messaging } from "./modules/messaging/contract";
import { contract as orientation } from "./modules/orientation/contract";
import { contract as queries } from "./modules/queries/contract";
import { contract as wake } from "./modules/wake/contract";

const addressData = standard(wire(Schema.Struct({ address: Schema.String })));
const invalidQueryData = wire(Schema.Struct({ code: InvalidQuery.fields.code }));

export const failures = {
  PRESENCE_CONFLICT: { message: "The holding changed.", data: addressData },
  INVALID_TOPICS: { message: "The topics are invalid." },
  INVALID_ASSOCIATIONS: { message: "The associations are invalid." },
  NOT_JOINED: { message: "The address has not joined.", data: addressData },
  NOT_OWNER: { message: "This session does not own the address.", data: addressData },
  INVALID_QUERY: { message: "The request was refused.", data: standard(invalidQueryData) },
  QUERY_CAPACITY: { message: "There is no capacity for this ranking." },
  LEDGER_ERROR: { message: "The ledger could not complete the operation." },
  FORBIDDEN: { message: "Only the resident delivery loop can reconcile." },
};

export const contract = oc
  .errors(failures)
  .router({ membership, messaging, orientation, mailbox, queries, wake });
export type Contract = typeof contract;
