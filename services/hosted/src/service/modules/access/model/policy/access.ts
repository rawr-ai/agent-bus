import type { AccountEvidence, Identity } from "@agent-bus/identity/contract";
import { Schema } from "effect";

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024));
const PEER_PERMISSION = "agent-bus:peer";
const PeerGrant = Schema.Struct({
  subject: Text,
  resource: Text,
  permissions: Schema.Array(Schema.Literal(PEER_PERMISSION)),
});
const validCorrelation = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 1024 &&
  value.trim().length > 0 &&
  !/[\u0000-\u001f\u007f]/.test(value);

async function identifyAccount(
  accounts: readonly AccountEvidence[],
  identify: ((signal: AbortSignal) => Promise<string>) | undefined,
  signal: AbortSignal
) {
  if (!identify || signal.aborted) return;
  const subject = await identify(signal);
  if (!signal.aborted) return accounts.find((entry) => entry.subject === subject);
}

async function hasGrant(account: AccountEvidence, resource: string, signal: AbortSignal) {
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

export function bindAccess(
  identity: Identity | undefined,
  identify: ((signal: AbortSignal) => Promise<string>) | undefined,
  conversation: unknown,
  signal: AbortSignal
) {
  const account = () =>
    identifyAccount(identity?.accounts ?? [], identify, signal).catch(() => undefined);
  const granted = async (entry: AccountEvidence | undefined) => {
    if (!identity || !entry) return false;
    const allowed = await hasGrant(entry, identity.resource, signal).catch(() => false);
    return allowed && !signal.aborted;
  };
  return {
    account,
    granted: (principal: string) =>
      granted(identity?.accounts.find((entry) => entry.principal === principal)),
    async authorize() {
      const entry = await account();
      if (!entry || !(await granted(entry)) || signal.aborted) return;
      return {
        principal: entry.principal,
        ...(validCorrelation(conversation) ? { session: entry.session(conversation) } : {}),
      };
    },
  };
}
