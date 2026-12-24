import { join } from "node:path";
import { LedgerError } from "@agent-bus/protocol/errors";
import { Effect, FileSystem, Layer, Option } from "effect";
import { HttpClient } from "effect/http";
import { InstallationError } from "../../../src/installation.ts";
import {
  busDir,
  NoStore,
  nativeServeBinding,
  noServingBinding,
  serveInputs,
  verifyServingLedger,
} from "../../../src/installation-store.ts";
import { readServeBinding, sameServeBinding } from "../../../src/serve-binding.ts";
import { admit } from "../cli";
import { run } from "../server";
import { fluree, observeRequests } from "./ledger";

// Complete first use and stop its CLI process before the existing-only writer opens.
// Keep the exact authorized binding here. Neither config nor credentials cross the command wire.
const preServeAdmission = Effect.gen(function* () {
  const input = yield* serveInputs;
  const read = readServeBinding(busDir, input.installation, input.config);
  const saved = yield* read;
  if (saved) return { ...input, binding: saved };
  const incarnation = yield* admit(input);
  const persisted = yield* read;
  if (
    typeof incarnation !== "string" ||
    !persisted ||
    !sameServeBinding(persisted, nativeServeBinding(input, incarnation))
  )
    return yield* noServingBinding();
  return { ...input, binding: persisted };
});

export const serve = (input: { readonly codex: Option.Option<string> }, port: number) =>
  Effect.gen(function* () {
    const serving = yield* preServeAdmission;
    const requestSummary = yield* observeRequests(serving.flureeRequestSummaryStart);
    const fs = yield* FileSystem.FileSystem;
    const http = yield* HttpClient.HttpClient;
    const existing = fluree
      .openExisting(serving.config, {
        unfilteredHistory: serving.batchUnfilteredMailboxHistory === true,
        reuseUnchangedNativeActivity: serving.reuseUnchangedNativeActivity === true,
        ...(requestSummary === undefined ? {} : { requestSummary }),
      })
      .pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient)(http)));
    const verify = verifyServingLedger(serving).pipe(
      Effect.provideService(FileSystem.FileSystem, fs)
    );
    return yield* run(
      port,
      Option.getOrUndefined(input.codex),
      [
        serving.binding,
        existing,
        verify,
        serving.wakeEvidence && {
          ...serving.wakeEvidence,
          root: join(busDir, "wake-evidence"),
        },
      ],
      serving.writerTracePort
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
