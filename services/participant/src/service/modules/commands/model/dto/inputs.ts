import { Type } from "typebox";
import { Runtime } from "../../../../../../../../src/domain.ts";
import { OrientRequest } from "../../../../../../../../src/orientation-model.ts";
import { wire } from "../../../../../../../../src/service-wire.ts";

// Keep omissions distinct from empty strings until the command interprets them.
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
      operation: text,
    },
    closed
  ),
  peers: Type.Object({}, closed),
  orient: wire(OrientRequest),
};
