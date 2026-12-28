import { join } from "node:path";
import {
  InstallationError,
  NoStore,
  nativeServeBinding,
  noServingBinding,
  sameServeBinding,
} from "@agent-bus/installation-files/contract";
import { recordsAt } from "@agent-bus/installation-files/providers/files";
import { LedgerError } from "@agent-bus/protocol/errors";
import { verifyServingLedger } from "@agent-bus/store/binding";
import { fluree, installationReader } from "@agent-bus/store/providers/fluree";
import { observeRequests } from "@agent-bus/store/providers/fluree/request-summary";
import { Effect, FileSystem, Layer, Option } from "effect";
import { HttpClient } from "effect/http";
import { admit } from "../cli";
import { run } from "../server";
import { busDir, selectedSource, serveInputs } from "./installation";

// Complete first use and stop its CLI process before the existing-only writer opens.
// Keep the exact authorized binding here. Neither config nor credentials cross the command wire.
const preServeAdmission = Effect.gen(function* () {
  const input = yield* serveInputs;
  const fs = yield* FileSystem.FileSystem;
  const files = recordsAt(busDir, fs);
  const { installation, config, unchanged } = selectedSource(fs, input);
  const selection = { installation, target: { url: config.url, ledger: config.ledger }, unchanged };
  const read = files.readBinding(installation, selection.target);
  const saved = yield* read;
  if (saved) return { ...input, binding: saved, files, selection };
  const incarnation = yield* admit(input);
  const persisted = yield* read;
  if (
    typeof incarnation !== "string" ||
    !persisted ||
    !sameServeBinding(persisted, nativeServeBinding(selection, incarnation))
  )
    return yield* noServingBinding();
  return { ...input, binding: persisted, files, selection };
});

export const serve = (input: { readonly codex: Option.Option<string> }, port: number) =>
  Effect.gen(function* () {
    const serving = yield* preServeAdmission;
    const requestSummary = yield* observeRequests(serving.flureeRequestSummaryStart);
    const http = yield* HttpClient.HttpClient;
    const existing = fluree
      .openExisting(serving.config, {
        unfilteredHistory: serving.batchUnfilteredMailboxHistory === true,
        reuseUnchangedNativeActivity: serving.reuseUnchangedNativeActivity === true,
        ...(requestSummary === undefined ? {} : { requestSummary }),
      })
      .pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient)(http)));
    const verify = verifyServingLedger(serving.files, serving.selection, serving.binding).pipe(
      Effect.provide(installationReader)
    );
    return yield* run(
      port,
      { executable: Option.getOrUndefined(input.codex), ownerInstance: serving.codexOwnerInstance },
      [
        serving.binding,
        existing,
        verify,
        serving.wakeEvidence && {
          ...serving.wakeEvidence,
          root: join(busDir, "wake-evidence"),
        },
      ],
      serving.writerTrace
    ).pipe(
      Effect.catchTag("UnknownError", ({ cause: error }) => {
        if (
          error instanceof LedgerError ||
          error instanceof InstallationError ||
          error instanceof NoStore
        )
          return Effect.fail(error);
        return Effect.die(error);
      })
    );
  }).pipe(Effect.scoped);
