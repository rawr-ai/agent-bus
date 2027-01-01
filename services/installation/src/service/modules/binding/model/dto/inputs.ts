import { Type } from "typebox";

const closed = { additionalProperties: false };
const text = Type.Optional(Type.String());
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
};
