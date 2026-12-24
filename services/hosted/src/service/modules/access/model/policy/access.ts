import type { AccountEvidence } from "@agent-bus/identity/contract";
import { Schema } from "effect";

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024));
const PEER_PERMISSION = "agent-bus:peer";
const PeerGrant = Schema.Struct({
  subject: Text,
  resource: Text,
  permissions: Schema.Array(Schema.Literal(PEER_PERMISSION)),
});
export const validCorrelation = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 1024 &&
  value.trim().length > 0 &&
  !/[\u0000-\u001f\u007f]/.test(value);

export async function identifyAccount(
  accounts: readonly AccountEvidence[],
  identify: (() => Promise<string>) | undefined,
  signal: AbortSignal
) {
  if (!identify || signal.aborted) return;
  const subject = await identify();
  if (!signal.aborted) return accounts.find((entry) => entry.subject === subject);
}

export async function hasGrant(account: AccountEvidence, resource: string, signal: AbortSignal) {
  if (signal.aborted) return false;
  const grant = Schema.decodeUnknownSync(PeerGrant, { onExcessProperty: "error" })(
    await account.readGrant()
  );
  return (
    !signal.aborted &&
    grant.subject === account.subject &&
    grant.resource === resource &&
    grant.permissions.includes(PEER_PERMISSION)
  );
}
