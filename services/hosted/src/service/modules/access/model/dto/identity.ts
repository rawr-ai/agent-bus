import { Type } from "typebox";

const principal = Type.String({ description: "Opaque hosted account identifier." });
export const Empty = Type.Object({}, { additionalProperties: false });
export const Allowed = Type.Boolean();
export const Account = Type.Object({ principal }, { additionalProperties: false });
export const Actor = Type.Object(
  {
    principal,
    session: Type.Optional(
      Type.String({ description: "Conversation identifier when correlation is valid." })
    ),
  },
  { additionalProperties: false }
);
