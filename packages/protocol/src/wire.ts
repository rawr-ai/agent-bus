import { Schema } from "effect";
import { Type } from "typebox";

// These are JSON values without transforms. Keep the encoded type and its runtime
// validator together. Habitat's standard bridge validates the generated schema.
export function wire<T>(source: Schema.ConstraintCodec<T, T>) {
  // The validator returns the original object. Refuse undeclared fields
  // instead of forwarding them to a domain operation or to its caller.
  const { schema, definitions } = Schema.toJsonSchemaDocument(source, {
    onExcessProperty: "error",
  });
  return Type.Unsafe<T>({ ...schema, $defs: definitions });
}
