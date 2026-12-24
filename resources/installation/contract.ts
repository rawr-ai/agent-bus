import type { LedgerError } from "@agent-bus/protocol/errors";
import type { Effect } from "effect";
import type { InstallationError } from "../../src/installation.ts";
import type { NoStore } from "../../src/installation-store.ts";
import type { MailboxBootstrapTarget } from "../../src/mailbox-bootstrap.ts";
import type { ServeBinding } from "../../src/serve-binding.ts";

export type Refusal = InstallationError | LedgerError | NoStore;
type Operation<A> = Effect.Effect<A, Refusal>;
export interface InstallationFiles {
  readonly initialize: (target?: MailboxBootstrapTarget) => Operation<void>;
  readonly verify: (
    allowFirstCreate: boolean,
    recovery?: ServeBinding["anchor"]
  ) => Operation<"bound" | "reserved">;
  readonly attach: (pin: {
    readonly expectedInstallation: string;
    readonly expectedIncarnation: string;
    readonly expectedHead: number;
    readonly expectedCommit: string;
  }) => Operation<void>;
  readonly admit?: Operation<string>;
}
