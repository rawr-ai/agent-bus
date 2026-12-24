import { JsonSchema, Result, Schema } from "effect";
import type { StandardJSONSchemaV1 } from "effect/StandardSchema";

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const wire = (schema: Schema.ConstraintDecoder<unknown>, hidden: ReadonlyArray<string>) => {
  const document = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" });
  const shape = document.schema;
  if (object(shape.properties)) {
    for (const key of hidden) delete shape.properties[key];
  }
  if (Array.isArray(shape.required))
    shape.required = shape.required.filter((key) => !hidden.includes(key));
  const json: StandardJSONSchemaV1.Converter["input"] = ({ target }) => {
    if (target === "draft-2020-12")
      return {
        $schema: JsonSchema.META_SCHEMA_URI_DRAFT_2020_12,
        ...document.schema,
        ...(Object.keys(document.definitions).length ? { $defs: document.definitions } : {}),
      };
    if (target === "draft-07") {
      const draft = JsonSchema.toDocumentDraft07(document);
      return {
        $schema: JsonSchema.META_SCHEMA_URI_DRAFT_07,
        ...draft.schema,
        ...(Object.keys(draft.definitions).length ? { definitions: draft.definitions } : {}),
      };
    }
    throw new Error("Unsupported schema target.");
  };
  const decode = Schema.decodeUnknownResult(schema, {
    onExcessProperty: "error",
    reportInput: false,
  });
  return {
    "~standard": {
      version: 1 as const,
      vendor: "effect",
      jsonSchema: { input: json, output: json },
      validate: (value: unknown) => {
        if (!object(value) || hidden.some((key) => key in value))
          return { issues: [{ message: "Invalid tool input." }] };
        const injected = Object.fromEntries(
          hidden
            .filter((key) => key !== "codexThreadId" && key !== "maxResultBytes")
            .map((key) => [
              key,
              key === "runtime" ? "other" : key === "cwd" ? "/" : "hosted-placeholder",
            ])
        );
        const decoded = decode({ ...value, ...injected });
        if (!Result.isSuccess(decoded) || !object(decoded.success))
          return { issues: [{ message: "Invalid tool input." }] };
        return {
          value: Object.fromEntries(
            Object.entries(decoded.success).filter(([key]) => !hidden.includes(key))
          ),
        };
      },
    },
  };
};
