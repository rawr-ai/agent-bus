import { createHmac } from "node:crypto";
import type { Identity } from "../../contract.ts";
import { readPrivateJson } from "./files.ts";
import type { OpenIdentity } from "./index.ts";
import { discoverProvider, identifyOwner, type Provider } from "./provider.ts";

/** Correlation is not authorization. The keyed tuple keeps raw identifiers off the Bus. */
export const peerSession = (key: Uint8Array, issuer: string, subject: string, chat: string) => {
  if (key.byteLength < 32 || !issuer || !subject) throw new Error("Invalid peer identity.");
  return `hosted-${createHmac("sha256", key)
    .update(JSON.stringify(["agent-bus/hosted-peer/session/v1", issuer, subject, chat]))
    .digest("hex")}`;
};

export const peerAccount = (key: Uint8Array, issuer: string, subject: string) => {
  if (key.byteLength < 32 || !issuer || !subject) throw new Error("Invalid peer identity.");
  return `hosted-account-${createHmac("sha256", key)
    .update(JSON.stringify(["agent-bus/hosted-peer/account/v1", issuer, subject]))
    .digest("hex")}`;
};

interface Source {
  readonly principals: ReadonlyArray<{ readonly subject: string; readonly grantFile: string }>;
  readonly resource: string;
  readonly key: Uint8Array;
}

export function identityEvidence(
  options: Source & {
    readonly issuer: string;
    readonly identify: Identity["identify"];
    readonly readGrant: (grantFile: string) => Promise<unknown>;
  }
): Identity {
  return {
    resource: options.resource,
    identify: options.identify,
    accounts: options.principals.map(({ subject, grantFile }) => ({
      subject,
      principal: peerAccount(options.key, options.issuer, subject),
      session: (chat) => peerSession(options.key, options.issuer, subject, chat),
      readGrant: () => options.readGrant(grantFile),
    })),
  };
}

export const openClerk =
  (
    options: Source & {
      readonly provider: typeof Provider.Type;
      readonly signal?: AbortSignal | undefined;
    }
  ): OpenIdentity =>
  async (http) => {
    const provider = await http.runPromise(discoverProvider(options.provider), {
      signal: options.signal,
    });
    return identityEvidence({
      ...options,
      issuer: provider.issuer,
      identify: (token, signal) => http.runPromise(identifyOwner(provider, token), { signal }),
      readGrant: async (file) => readPrivateJson(file, 4096),
    });
  };
