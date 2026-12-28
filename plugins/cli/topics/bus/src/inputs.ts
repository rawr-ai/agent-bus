import { Runtime } from "@agent-bus/protocol/identity";
import { OrientRequest } from "@agent-bus/protocol/orientation";
import { wire } from "@agent-bus/protocol/wire";
import { Type } from "typebox";

// The accepted flags belong to this topic. Keep omission distinct from an explicit empty value.
const closed = { additionalProperties: false };
const text = Type.Optional(Type.String());
const runtime = wire(Runtime);
export const inputs = {
  join: Type.Object(
    {
      address: Type.String(),
      runtime,
      session: text,
      cwd: Type.String(),
      topics: text,
      associations: text,
      orient: Type.Boolean(),
      takeover: text,
      codexThread: text,
      note: text,
      replay: Type.Boolean(),
    },
    closed
  ),
  publish: Type.Object(
    {
      from: Type.String(),
      runtime: Type.Optional(runtime),
      session: text,
      to: Type.String(),
      body: Type.String(),
      subject: text,
      replyTo: text,
      issueRef: text,
      prRef: text,
      operation: text,
    },
    closed
  ),
  peers: Type.Object({}, closed),
  orient: wire(OrientRequest),
};
