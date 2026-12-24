import { standard } from "@habitat-ai/sdk/service/schema";
import { Schema } from "effect";
import { InvalidQuery } from "../../../../../../src/domain.ts";
import { wire } from "../../../../../../src/service-wire.ts";

const addressFailure = wire(Schema.Struct({ address: Schema.String }));
const invalidQueryData = wire(Schema.Struct({ code: InvalidQuery.fields.code }));

const addressData = standard(addressFailure);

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

const {
  LEDGER_ERROR,
  INVALID_QUERY,
  NOT_OWNER,
  NOT_JOINED,
  PRESENCE_CONFLICT,
  INVALID_TOPICS,
  INVALID_ASSOCIATIONS,
  QUERY_CAPACITY,
  FORBIDDEN,
} = failures;

const ledger = { LEDGER_ERROR };
const request = { ...ledger, INVALID_QUERY };
const owned = { ...request, NOT_JOINED, NOT_OWNER };

export const refusals = {
  ledger,
  request,
  owned,
  validate: { INVALID_QUERY },
  claim: { ...request, NOT_OWNER, INVALID_TOPICS, INVALID_ASSOCIATIONS, PRESENCE_CONFLICT },
  guardedWrite: { ...owned, PRESENCE_CONFLICT },
  ranked: { ...request, QUERY_CAPACITY },
  wake: { ...ledger, NOT_OWNER },
  reconcile: { ...ledger, FORBIDDEN },
};
