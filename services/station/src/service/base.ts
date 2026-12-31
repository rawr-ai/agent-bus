import type { SwitchStore } from "@agent-bus/native/contract";
import type { WakeBinding } from "@agent-bus/protocol/wake";
import type { DispatchAuthority } from "./model/ports/index.js";
import type { makeFixedExecutor } from "./modules/dispatch/model/policy/index.js";

type Empty = Readonly<Record<PropertyKey, never>>;

export type Context = {
  readonly deps: { readonly authority: DispatchAuthority };
  readonly scope: {
    readonly executor: ReturnType<typeof makeFixedExecutor>;
    readonly binding: WakeBinding;
    readonly joinId: string;
  };
  readonly config: Empty;
  readonly invocation: Empty;
  readonly provided: Empty;
};

export type RecoveryContext = Omit<Context, "deps" | "scope"> & {
  readonly deps: { readonly authority: Pick<DispatchAuthority, "retire"> };
  readonly scope: { readonly store: SwitchStore };
};

export type StationContext = Context | RecoveryContext;
