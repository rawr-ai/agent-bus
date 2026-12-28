import { WakeBinding, WakeCoverage } from "@agent-bus/protocol/wake";
import { wire } from "@agent-bus/protocol/wire";
import { Schema } from "effect";
import { Type } from "typebox";

const closed = { additionalProperties: false };
const address = Type.String({ pattern: "^chatgpt/", minLength: 9 });
export const WatchAddress = Type.Object({ address }, closed);
export const Ticket = Type.Object(
  { ticket: Type.String({ pattern: "^[A-Za-z0-9_-]{22}$" }) },
  closed
);
export const Subscription = Type.Union([
  Type.Object(
    {
      outcome: Type.Enum([
        "context_refused",
        "account_mismatch",
        "watch_authority_refused",
        "correlation_mismatch",
        "native_observation_failed",
        "cancelled",
      ]),
    },
    closed
  ),
  Type.Object(
    {
      outcome: Type.Literal("scope_returned"),
      scope: wire(
        Schema.Struct({ principal: Schema.String, resource: Schema.String, binding: WakeBinding })
      ),
    },
    closed
  ),
]);
export const Delivery = Type.Enum([
  "scope_refused",
  "grant_refused",
  "native_binding_failed",
  "allowed",
  "cancelled",
]);
export const SampleRequest = Type.Object(
  {
    address,
    waitMs: Type.Number({ minimum: 0 }),
    checkpoint: Type.Optional(Type.Unknown()),
  },
  closed
);
export const Sample = Type.Union([
  Type.Object({ kind: Type.Literal("idle") }, closed),
  Type.Object(
    {
      kind: Type.Literal("occurrence"),
      partition: Type.String(),
      id: Type.String(),
      timestamp: Type.String(),
      coverage: wire(WakeCoverage),
    },
    closed
  ),
]);
