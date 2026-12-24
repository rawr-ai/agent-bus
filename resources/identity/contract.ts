/** Only the provider knows the key and file location behind each configured account. */
export interface AccountEvidence {
  readonly subject: string;
  readonly principal: string;
  readonly session: (conversation: string) => string;
  readonly readGrant: () => Promise<unknown>;
}

export interface Identity {
  readonly resource: string;
  readonly accounts: readonly AccountEvidence[];
  readonly identify: (accessToken: string, signal: AbortSignal) => Promise<string>;
}
