import { Schema } from "effect";

/** The agent runtime behind an address; it decides how the bus delivers to it. */
export const Runtime = Schema.Literals(["claude", "codex", "human", "other"]);
export type Runtime = typeof Runtime.Type;

/** Stable, case-sensitive names within the orientation directory. */
export const OrientationId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
);

/** An address's explicit relationship to a directory and its concerns. */
export const Association = Schema.Struct({
  directory: OrientationId.annotate({ description: "The directory's stable id." }),
  concerns: Schema.Array(OrientationId).annotate({
    description:
      "Explicit concern ids within the directory; an empty list associates only the directory.",
  }),
});
export type Association = typeof Association.Type;

/** Association arrays are sets; a directory can be named more than once. */
export const canonicalAssociations = (entries: ReadonlyArray<Association>): Array<Association> => {
  const groups = new Map<string, Set<string>>();
  for (const entry of entries) {
    const concerns = groups.get(entry.directory) ?? new Set<string>();
    for (const concern of entry.concerns) concerns.add(concern);
    groups.set(entry.directory, concerns);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([directory, concerns]) => ({ directory, concerns: [...concerns].sort() }));
};

/**
 * A usable session id: present, not blank, and not a configuration
 * placeholder that was never expanded (`${CLAUDE_CODE_SESSION_ID}`, `$VAR`).
 */
export const validSession = (session: string | undefined): session is string =>
  session !== undefined &&
  session.trim() !== "" &&
  !session.includes("${") &&
  !session.startsWith("$");

/** A case-sensitive topic name, accepting one optional # marker and outer whitespace. */
export const topicName = (input: string): string | undefined => {
  const name = input.trim().replace(/^#/, "").trim();
  return name === "" || name.startsWith("#") ? undefined : name;
};
