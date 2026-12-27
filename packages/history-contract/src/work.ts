import { Schema } from "effect";

// JSON Schema carries no JavaScript RegExp flags. Some clients reject Unicode property
// escapes during discovery. Others read them as literal letters. Export portable bounds
// and keep the complete Unicode and URL checks at every decoding boundary.

/** A provider-scoped identity. Exact history selection never depends on a display URL. */
export const WorkIdentity = Schema.Struct({
  namespace: Schema.String.check(
    Schema.isMaxLength(256),
    Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._-]+)+$/u)
  ).annotate({
    description:
      "Case-sensitive provider and source path, e.g. linear/11111111-1111-4111-8111-111111111111 or github/github.com/owner/repo.",
  }),
  id: Schema.String.check(
    Schema.isMaxLength(256),
    Schema.isPattern(/^[^\s\p{Cc}\p{Cs}]+$/u, {
      toJsonSchema: () => [{ minLength: 1 }, true],
    })
  ).annotate({
    description:
      "Exact ID without whitespace, e.g. issue UUID 22222222-2222-4222-8222-222222222222 or pull request number 42 as a string.",
  }),
});
export type WorkIdentity = typeof WorkIdentity.Type;

/** Sender-supplied public metadata. No client needs to follow the link to identify the work. */
export const WorkReference = Schema.Struct({
  ...WorkIdentity.fields,
  url: Schema.optionalKey(
    Schema.String.check(
      Schema.isMaxLength(2048),
      Schema.isPattern(/^https:\/\/[^/\s\p{Cc}\p{Cs}@?#\\]+(?:\/[^\s\p{Cc}\p{Cs}?#\\]*)?$/u, {
        toJsonSchema: () => [{ pattern: "^https://" }, true],
      }),
      Schema.makeFilter((value) => URL.canParse(value), {
        expected: "an absolute HTTPS URL",
        toJsonSchema: () => [{}, true],
      })
    ).annotate({
      description:
        "Optional HTTPS link without credentials, query or fragment. Never fetched by the Bus.",
    })
  ),
});
export type WorkReference = typeof WorkReference.Type;

export const MessageReferences = Schema.Struct({
  issueRef: Schema.optionalKey(
    WorkReference.annotate({ description: "Explicit link to an external issue." })
  ),
  prRef: Schema.optionalKey(
    WorkReference.annotate({ description: "Explicit link to an external pull request." })
  ),
});
export type MessageReferences = typeof MessageReferences.Type;
