import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Type } from "typebox";

export const home = Type.Object(
  { instanceId: Type.String({ pattern: "^(?!(?:local|all)$)[a-z][a-z0-9_-]{0,31}$" }) },
  { additionalProperties: false }
);
const digest = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const request = Type.Object(
  {
    ...home.properties,
    oldGenerationId: Type.String({ pattern: "^[a-z0-9][a-z0-9_-]{0,63}$" }),
    cohortId: digest,
    revision: digest,
  },
  { additionalProperties: false }
);
export const unresolved = Type.Object(
  { status: Type.Literal("unresolved") },
  { additionalProperties: false }
);

export const settle = oc
  .input(standard(request))
  .output(
    standard(
      Type.Union([
        unresolved,
        Type.Object({ status: Type.Literal("settled") }, { additionalProperties: false }),
      ])
    )
  );
