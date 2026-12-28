import { hostedFields } from "@agent-bus/protocol/mcp";
import { Struct } from "effect";
import { Type } from "typebox";

const args = Type.Record(Type.String(), Type.Unknown());
const closed = { additionalProperties: false };
export const ToolCall = Type.Object({ name: Type.Enum(Struct.keys(hostedFields)), args }, closed);
export const ToolDecision = Type.Union([
  Type.Object({ refusal: Type.Enum(["invalid", "conversation", "address"]) }, closed),
  Type.Object({ args }, closed),
]);
