import type { WorkIdentity } from "@agent-bus/history-contract/work";

/** One literal per explicit link. Its URL is part of send intent, never lookup identity. */
export const workKeys = (entry: {
  readonly issueRef?: WorkIdentity;
  readonly prRef?: WorkIdentity;
}) => {
  const keys: string[] = [];
  if (entry.issueRef)
    keys.push(JSON.stringify(["issue", entry.issueRef.namespace, entry.issueRef.id]));
  if (entry.prRef) keys.push(JSON.stringify(["pr", entry.prRef.namespace, entry.prRef.id]));
  return keys;
};

export const messageIri = (id: string) => `urn:agent-bus:message:${id}`;
/** A guarded entry id or operation: a lowercase UUIDv7, as Fluree's guarded writes require. */
export const validEntryId = (id: string) =>
  typeof id === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
export const COMMAND_PREFIX = "urn:agent-bus:command:";
export const commandIri = (operation: string) => `${COMMAND_PREFIX}${operation}`;
