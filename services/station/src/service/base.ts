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
