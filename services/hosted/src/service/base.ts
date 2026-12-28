import type { WakePort } from "@agent-bus/forwarding/contract";
import type { Identity } from "@agent-bus/identity/contract";
import type { WatchStore } from "@agent-bus/watches/contract";

type Empty = Readonly<Record<PropertyKey, never>>;
export type Context = {
  readonly deps: {
    readonly identity?: Identity;
    readonly wake?: WakePort;
    readonly watches?: WatchStore;
  };
  readonly scope: Empty;
  readonly config: Empty;
  readonly invocation: {
    readonly signal: AbortSignal;
    readonly identify?: ((signal: AbortSignal) => Promise<string>) | undefined;
    readonly conversation?: unknown;
    /** The native harness has already admitted this tool actor. */
    readonly tool?: { readonly session: string | undefined; readonly cwd: string };
    readonly subscription?: { readonly principal: string; readonly ticket: string };
    readonly watch?: {
      readonly principal: string;
      readonly resource: string;
      readonly binding: unknown;
    };
  };
  readonly provided: Empty;
};
