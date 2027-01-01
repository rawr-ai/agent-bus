import { Type } from "typebox";

const closed = { additionalProperties: false };
const text = Type.Optional(Type.String());
const topic = Type.String();
const session = Type.String();
const operation = Type.String();
const pair = { topic, session, operation };

// The launcher alone selects admit. No public flag can request first use.
export const inputs = {
  initialize: Type.Object({ flureeUrl: text, flureeLedger: text }, closed),
  verify: Type.Object(
    {
      allowFirstCreate: Type.Boolean(),
      expectedRecoveryHead: Type.Optional(Type.Integer()),
      expectedRecoveryCommit: text,
    },
    closed
  ),
  attach: Type.Object(
    {
      expectedInstallation: Type.String(),
      expectedIncarnation: Type.String(),
      expectedHead: Type.Integer(),
      expectedCommit: Type.String(),
    },
    closed
  ),
  station: Type.Union([
    Type.Object({ step: Type.Literal("prepare") }, closed),
    Type.Object({ step: Type.Literal("pending") }, closed),
    Type.Object({ step: Type.Literal("claim"), installation: Type.String() }, closed),
  ]),
  admit: Type.Object({}, closed),
  "rex-enroll": Type.Object({ socket: Type.String() }, closed),
  "rex-link": Type.Object(pair, closed),
  "rex-inspect": Type.Object(
    {
      topic: Type.Optional(topic),
      session: Type.Optional(session),
      operation: Type.Optional(operation),
    },
    closed
  ),
  "rex-retire": Type.Object({ operation }, closed),
};
