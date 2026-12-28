import {
  cid,
  decodeBinding,
  existingServeBinding,
  type InstallationFiles,
  noServingBinding,
  bindingRefused as refused,
  type ServeBinding,
  sameServeBinding,
} from "@agent-bus/installation-files/contract";
import { LedgerError } from "@agent-bus/protocol/errors";
import { Effect, Schema } from "effect";
import { InstallationReader, type SelectedHistory } from "./contract.ts";

type Selection = Pick<SelectedHistory, "installation" | "target" | "unchanged">;

// Attest an expected binding against this opening. This reader has no
// authority to choose an installation, attach a ledger or create one.
export const verifyServeHistory = (binding: ServeBinding, recovery?: ServeBinding["anchor"]) =>
  Effect.gen(function* () {
    // A read-only preflight must reject every value that exclusive publication would reject.
    yield* decodeBinding(JSON.stringify(binding));
    const ledger = yield* InstallationReader;
    const before = yield* ledger.pin;
    if (
      ledger.instance !== binding.incarnation ||
      before.incarnation !== binding.incarnation ||
      before.head < binding.anchor.head ||
      (yield* ledger.ownershipEraAt(before)) !== binding.era ||
      (yield* ledger.sourceCommitAt({
        incarnation: binding.incarnation,
        head: binding.anchor.head,
      })) !== binding.anchor.commit
    )
      return yield* refused();
    if (
      recovery !== undefined &&
      (!Number.isSafeInteger(recovery.head) ||
        recovery.head < binding.anchor.head ||
        recovery.head > before.head ||
        !Schema.is(cid)(recovery.commit) ||
        (yield* ledger.sourceCommitAt({
          incarnation: binding.incarnation,
          head: recovery.head,
        })) !== recovery.commit)
    )
      return yield* new LedgerError({
        message: "The restored ledger does not establish the independently known recovery cut.",
      });
    const after = yield* ledger.pin;
    if (after.incarnation !== before.incarnation || after.head < before.head)
      return yield* refused();
  });

/** Reopen existing-only, then check again before constructing Bus or its listener. */
export const verifyServingLedger = (
  files: Pick<InstallationFiles, "inspect" | "readBinding">,
  input: Selection,
  binding: ServeBinding,
  recovery?: ServeBinding["anchor"]
) =>
  Effect.gen(function* () {
    if (
      binding.installation !== input.installation ||
      binding.url !== input.target.url ||
      binding.ledger !== input.target.ledger
    )
      return yield* noServingBinding();
    yield* input.unchanged;
    yield* verifyServeHistory(binding, recovery);
    yield* input.unchanged;
    if (!sameServeBinding(yield* existingServeBinding(files, input), binding))
      return yield* noServingBinding();
  });
