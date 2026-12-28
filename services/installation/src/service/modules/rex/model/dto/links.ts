import { Type } from "typebox";

const closed = { additionalProperties: false };
const topic = Type.String();
const session = Type.String();
const operation = Type.String();
const pair = { topic, session, operation };
const recorded = Type.Literal("recorded-only");
const verified = Type.Literal("verified");
const observed = Type.Literal("observed");
const unverified = Type.Literal("unverified");

export const inputs = {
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

const enrolled = Type.Object({ state: Type.Literal("enrolled"), history: verified }, closed);
const current = Type.Object(
  {
    ...pair,
    state: Type.Literal("current"),
    history: recorded,
    availability: Type.Union([observed, unverified]),
  },
  closed
);
const linked = Type.Object(
  {
    ...pair,
    state: Type.Literal("current"),
    history: verified,
    availability: observed,
  },
  closed
);
const retired = Type.Object({ ...pair, state: Type.Literal("retired"), history: recorded }, closed);
const absent = Type.Object({ state: Type.Literal("absent"), history: recorded }, closed);

export const outputs = {
  enroll: enrolled,
  link: Type.Union([linked, current, retired]),
  inspect: Type.Union([absent, current, retired]),
  retire: retired,
};
