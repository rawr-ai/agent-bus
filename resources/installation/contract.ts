import { LedgerError } from "@agent-bus/protocol/errors";
import { Effect, Schema } from "effect";
export class InstallationError extends Schema.TaggedError<InstallationError>()(
  "InstallationError",
  {
    message: Schema.String,
  }
) {}

/** `config.json` names no Fluree ledger, so the store can't open. */
export class NoStore extends Schema.TaggedError<NoStore>()("NoStore", { message: Schema.String }) {}

export interface InstallationTransaction {
  /** Stable local identity of this file, for comparison with the enrollment. */
  readonly file: string;
  readonly all: (sql: string, ...values: string[]) => readonly Record<string, unknown>[];
  readonly run: (sql: string, ...values: string[]) => number;
}

export interface InstallationDatabase {
  /** Run synchronous local statements only. Throw InstallationError to refuse and roll back. */
  readonly transact: <A>(
    mode: "enroll" | "read" | "write",
    use: (transaction: InstallationTransaction) => A
  ) => Effect.Effect<A, InstallationError>;
}

export interface MailboxBootstrapTarget {
  readonly url: string;
  readonly ledger: string;
}

export type MailboxBootstrapState =
  | { readonly kind: "ungranted" }
  | { readonly kind: "identity-only" }
  | { readonly kind: "attachment-spent" }
  | { readonly kind: "unspent" }
  | { readonly kind: "complete"; readonly incarnation: string };

export const validBootstrapTarget = (target: MailboxBootstrapTarget) => {
  if (target.url.length > 2048 || target.ledger.length === 0 || target.ledger.length > 1024)
    return false;
  try {
    const url = new URL(target.url);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === "" &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
};

export const cid = Schema.String.check(Schema.isPattern(/^b[a-z2-7]{1,255}$/));
const height = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const Binding = Schema.Struct({
  version: Schema.Literal(1),
  installation: Schema.String.check(
    Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  ),
  url: Schema.String,
  ledger: Schema.String,
  incarnation: cid,
  era: height,
  anchor: Schema.Struct({ head: height, commit: cid }),
});
export type ServeBinding = typeof Binding.Type;
export const bindingRefused = () =>
  new LedgerError({
    message:
      "Cannot verify the serving binding to this installation and ledger history. Keep serve stopped and recover the original binding and store.",
  });

const encode = (value: ServeBinding) => JSON.stringify(value);
export const decodeBinding = (text: string) =>
  Effect.gen(function* () {
    const value = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Binding), {
      onExcessProperty: "error",
    })(text).pipe(Effect.mapError(bindingRefused));
    if (
      encode(value) !== text ||
      !validBootstrapTarget(value) ||
      value.era > value.anchor.head ||
      (value.anchor.head === 1 && value.anchor.commit !== value.incarnation)
    )
      return yield* bindingRefused();
    return value;
  });

export const sameServeBinding = (actual: ServeBinding | undefined, expected: ServeBinding) =>
  actual !== undefined && encode(actual) === encode(expected);

export type Refusal = InstallationError | LedgerError | NoStore;
type Operation<A> = Effect.Effect<A, Refusal>;
/** One immutable slot per decision in a retired generation. The service owns its content. */
export interface HomeSlot {
  readonly instanceId: string;
  readonly oldGenerationId: string;
  readonly phase: "closed" | "bound" | "released";
}
export interface InstallationFiles {
  readonly readHome: (slot: HomeSlot) => Operation<string | undefined>;
  readonly publishHome: (slot: HomeSlot, bytes: string) => Operation<void>;
  readonly identity: Operation<string | undefined>;
  readonly checkIdentity: (
    installation: string,
    target?: MailboxBootstrapTarget
  ) => Operation<void>;
  readonly ensureDirectory: Operation<void>;
  readonly prepareStation: Operation<string>;
  readonly pendingStation: Operation<string>;
  readonly claimStation: (installation: string) => Operation<void>;
  readonly reserveIdentity: (target: MailboxBootstrapTarget) => Operation<void>;
  readonly linkIdentity: Operation<void>;
  readonly inspect: (
    installation: string,
    target: MailboxBootstrapTarget
  ) => Operation<MailboxBootstrapState>;
  readonly readBinding: (
    installation: string,
    target: MailboxBootstrapTarget
  ) => Operation<ServeBinding | undefined>;
  readonly spendAttachment: (
    installation: string,
    target: MailboxBootstrapTarget
  ) => Operation<void>;
  readonly spendGrant: (
    installation: string,
    target: MailboxBootstrapTarget,
    exists: boolean
  ) => Operation<void>;
  readonly complete: (
    installation: string,
    target: MailboxBootstrapTarget,
    incarnation: string
  ) => Operation<void>;
  readonly persist: (binding: ServeBinding) => Operation<void>;
}

// The launcher and the installation service must interpret completed first use
// identically, including an interrupted publish after the completion record.
type BindingSource = {
  readonly installation: string;
  readonly target: MailboxBootstrapTarget;
};

export const noServingBinding = () =>
  new LedgerError({
    message:
      "No serving binding. Restore the original installation's binding or use the explicit operator attachment procedure.",
  });

export const makeServeBinding = (
  { target, installation }: BindingSource,
  incarnation: string,
  era: number,
  anchor: ServeBinding["anchor"]
): ServeBinding => ({
  version: 1,
  installation,
  url: target.url,
  ledger: target.ledger,
  incarnation,
  era,
  anchor,
});

export const nativeServeBinding = (input: BindingSource, incarnation: string) =>
  makeServeBinding(input, incarnation, 1, { head: 1, commit: incarnation });

export const existingServeBinding = (
  files: Pick<InstallationFiles, "inspect" | "readBinding">,
  input: BindingSource
) =>
  Effect.gen(function* () {
    const { target, installation } = input;
    const binding = yield* files.readBinding(installation, target);
    if (binding !== undefined) return binding;
    const state = yield* files.inspect(installation, target);
    return state.kind === "complete" ? nativeServeBinding(input, state.incarnation) : undefined;
  });
