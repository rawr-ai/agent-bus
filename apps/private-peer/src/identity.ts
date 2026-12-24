import { createClient } from "@agent-bus/hosted/client";
import type { Identity } from "@agent-bus/identity/contract";

export interface PeerInvocation {
  readonly auth?: { readonly authType: string; readonly accessToken?: string } | undefined;
  readonly signal: AbortSignal;
  readonly requestMeta?: Readonly<Record<string, unknown>> | undefined;
}

/** Bind a fresh client to the protected invocation. The bearer stays in this closure. */
export function bindIdentity(identity: Identity) {
  const client = ({ auth, requestMeta, signal }: PeerInvocation) => {
    const token = auth?.authType === "oauth" ? auth.accessToken : undefined;
    return createClient({
      deps: { identity },
      invocation: {
        signal,
        identify: token ? () => identity.identify(token, signal) : undefined,
        conversation: requestMeta?.["openai/session"],
      },
    }).access;
  };
  const resolveAccount = async (call: PeerInvocation) => {
    try {
      return await client(call).account({}, { signal: call.signal });
    } catch {
      throw new Error("Peer access denied.");
    }
  };
  const resolveAuthorized = async (call: PeerInvocation) => {
    try {
      return await client(call).authorize({}, { signal: call.signal });
    } catch {
      throw new Error("Peer access denied.");
    }
  };
  return {
    resolveAccount,
    resolveAuthorized,
    resolvePeer: async (call: PeerInvocation) => {
      const { session } = await resolveAuthorized(call);
      return session === undefined ? {} : { session };
    },
    checkAccountGrant: async (principal: string, signal: AbortSignal) => {
      try {
        return await client({ signal }).granted({ principal }, { signal });
      } catch {
        return false;
      }
    },
  };
}
export type PeerAccess = ReturnType<typeof bindIdentity>;
