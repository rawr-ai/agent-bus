import { wire } from "@agent-bus/protocol/wire";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc, type RouterContractClient } from "@orpc/contract";
import { Schema } from "effect";
import { Type } from "typebox";
import {
  HistoryInputSchema,
  HistoryObservationSchema,
  IDENTITY_FIELDS,
  InvestigationPageInputSchema,
  InvestigationPageSchema,
  PeersObservationSchema,
  ThreadInputSchema,
  ThreadObservationSchema,
} from "./public.ts";

// The browser and RPC plugin agree on these four routes. Changes to the
// observation service do not add routes or grant new input fields here.
const observation = oc.errors({
  OBSERVATION_CANCELLED: { message: "Observation cancelled" },
  UPSTREAM_UNAVAILABLE: { message: "Observation unavailable" },
  OBSERVATION_TIMEOUT: { message: "Observation timed out" },
});
const identity = wire(Schema.Struct({ field: Schema.Literals(IDENTITY_FIELDS) }));

export const observations = observation.router({
  history: oc
    .input(standard(wire(HistoryInputSchema)))
    .output(standard(wire(HistoryObservationSchema))),
  peers: oc
    .input(standard(Type.Object({}, { additionalProperties: false })))
    .output(standard(wire(PeersObservationSchema))),
  thread: oc
    .input(standard(wire(ThreadInputSchema)))
    .output(standard(wire(ThreadObservationSchema))),
  investigationPage: oc
    .errors({
      BAD_REQUEST: { message: "Not a pinned history reference" },
      BUS_ERROR: { message: "The bus answered this page with an error" },
      PAGE_REJECTED: { message: "Investigation page rejected" },
      IDENTITY_MISMATCH: { message: "Investigation identity mismatch", data: standard(identity) },
    })
    .input(standard(wire(InvestigationPageInputSchema)))
    .output(standard(wire(InvestigationPageSchema))),
});

export type ViewerClient = RouterContractClient<typeof observations>;
