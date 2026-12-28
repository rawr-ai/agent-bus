import {
  existingServeBinding,
  type InstallationFiles,
  makeServeBinding,
  nativeServeBinding,
  noServingBinding,
  type ServeBinding,
} from "@agent-bus/installation-files/contract";
import { LedgerError } from "@agent-bus/protocol/errors";
import { verifyServeHistory, verifyServingLedger } from "@agent-bus/store/binding";
import {
  type FirstUseHistory,
  type InstallationHistory,
  InstallationReader,
} from "@agent-bus/store/contract";
import { Effect } from "effect";
export const attachExistingLedger = (
  files: InstallationFiles,
  history: InstallationHistory,
  expected: {
    readonly expectedInstallation: string;
    readonly expectedIncarnation: string;
    readonly expectedHead: number;
    readonly expectedCommit: string;
  }
) =>
  Effect.gen(function* () {
    const input = yield* history.selected;
    const { target, installation } = input;
    const refusal = () =>
      new LedgerError({
        message:
          "Explicit attachment requires the intended, unused installation identity. Restore a lost binding instead of selecting another history.",
      });
    if (expected.expectedInstallation !== installation) return yield* refusal();
    const state = yield* files.inspect(installation, target);
    const saved = yield* files.readBinding(installation, target);
    const provider = input.existing;
    if (state.kind === "attachment-spent") {
      if (
        saved === undefined ||
        saved.incarnation !== expected.expectedIncarnation ||
        saved.anchor.head !== expected.expectedHead ||
        saved.anchor.commit !== expected.expectedCommit
      )
        return yield* refusal();
      yield* verifyServingLedger(files, input, saved).pipe(Effect.provide(provider));
      return;
    }
    if (state.kind !== "identity-only" || saved !== undefined) return yield* refusal();
    yield* input.unchanged;
    const binding = yield* Effect.gen(function* () {
      const ledger = yield* InstallationReader;
      const at = yield* ledger.pin;
      const candidate = makeServeBinding(
        input,
        expected.expectedIncarnation,
        yield* ledger.ownershipEraAt(at),
        {
          head: expected.expectedHead,
          commit: expected.expectedCommit,
        }
      );
      yield* verifyServeHistory(candidate);
      return candidate;
    }).pipe(Effect.provide(provider));
    yield* input.unchanged;
    if ((yield* files.readBinding(installation, target)) !== undefined) return yield* refusal();
    yield* files.spendAttachment(installation, target);
    yield* files.persist(binding);
  });

/** The only creating dispatch follows an exclusive, durable one-shot grant spend. */
export const admitFirstUse = (files: InstallationFiles, input: FirstUseHistory) =>
  Effect.gen(function* () {
    const { target, installation } = input;
    yield* input.unchanged;
    if ((yield* files.readBinding(installation, target)) !== undefined)
      return yield* noServingBinding();

    const state = yield* files.inspect(installation, target);
    const provider = input.existing;
    if (state.kind === "complete") {
      const binding = nativeServeBinding(input, state.incarnation);
      yield* verifyServingLedger(files, input, binding).pipe(Effect.provide(provider));
      yield* files.persist(binding);
      return binding;
    }
    if (state.kind !== "unspent") return yield* noServingBinding();
    const exists = yield* input.exists;

    yield* input.unchanged;
    if ((yield* files.readBinding(installation, target)) !== undefined)
      return yield* noServingBinding();
    yield* files.spendGrant(installation, target, exists);
    if (exists)
      return yield* new LedgerError({
        message:
          "The intended first-create ledger already exists. The reservation is spent; the ledger was not attached or changed.",
      });
    const result = yield* input.createOnce;
    if (result.status !== "CREATED" || result.cut.head !== 1)
      return yield* new LedgerError({
        message:
          "Ledger creation is uncertain or conflicted; do not retry without operator recovery.",
      });

    const binding = nativeServeBinding(input, result.cut.incarnation);
    yield* verifyServeHistory(binding).pipe(Effect.provide(provider));
    yield* input.unchanged;
    yield* files.complete(installation, target, binding.incarnation);
    yield* files.persist(binding);
    return binding;
  });

export const checkBinding = (
  files: InstallationFiles,
  history: InstallationHistory,
  allowFirstCreate: boolean,
  recovery?: ServeBinding["anchor"]
) =>
  Effect.gen(function* () {
    const input = yield* history.selected;
    const binding = yield* existingServeBinding(files, input);
    if (binding !== undefined) {
      yield* verifyServingLedger(files, input, binding, recovery).pipe(
        Effect.provide(input.existing)
      );
      return "bound" as const;
    }
    if (
      allowFirstCreate &&
      (yield* files.inspect(input.installation, input.target)).kind === "unspent"
    ) {
      yield* input.unchanged;
      return "reserved" as const;
    }
    return yield* noServingBinding();
  });
