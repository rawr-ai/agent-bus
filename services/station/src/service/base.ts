import type { FixedInspection, OrdinaryStore, SwitchStore } from "@agent-bus/native/contract";
import type { WakeBinding } from "@agent-bus/protocol/wake";
import type { DispatchAuthority } from "./model/ports/index.js";
import type { makeDispatchExecutor, makeVisitor } from "./modules/dispatch/model/policy/index.js";

type Empty = Readonly<Record<PropertyKey, never>>;

export type Context = {
  readonly deps: { readonly authority: DispatchAuthority };
  readonly scope: {
    readonly executor: ReturnType<typeof makeDispatchExecutor>;
    readonly binding: WakeBinding;
    readonly joinId: string;
  };
  readonly config: Empty;
  readonly invocation: Empty;
  readonly provided: Empty;
};

export type RecoveryContext = Omit<Context, "deps" | "scope"> & {
  readonly deps: { readonly authority: Pick<DispatchAuthority, "retire"> };
  readonly scope: { readonly store: SwitchStore | OrdinaryStore };
};

/** A home correction has no authority client, live route or native write port. */
export type HomeContext = Omit<Context, "deps" | "scope"> & {
  readonly deps: { readonly inspection: FixedInspection; readonly authority?: never };
  readonly scope: { readonly journal: SwitchStore };
};

type VisitContext = Omit<Context, "scope"> & {
  readonly scope: { readonly visit: ReturnType<typeof makeVisitor> };
};

export type StationContext = Context | RecoveryContext | HomeContext | VisitContext;
