import { LedgerError } from "@agent-bus/protocol/errors";
import { RELEASE } from "@agent-bus/protocol/version";
import {
  defineEntrypoint,
  isStartAppAbort,
  type StartedProcess,
  startApp,
} from "@habitat-ai/sdk/app";
import { createLocalHarness } from "@habitat-ai/sdk/runtime/harnesses/local";
import { Deferred, Duration, Effect, Exit } from "effect";
import { app } from "./agent-bus.app";
import { processes } from "./runtime/processes";
import { type WriterCodex, type WriterStore, writerProfile } from "./runtime/profiles/writer";
import { type WriterTrace, writerTelemetry } from "./runtime/telemetry";
import { localHost } from "./src/local-host";
import type { Station } from "./src/station";
import type { SwitchMount } from "./src/switch-socket";

export const HEALTH_INTERVAL = Duration.seconds(15);

// A failed scan can recover on the next tick. A terminated driver cannot.
const supervise = (started: StartedProcess) =>
  Effect.forever(
    Effect.gen(function* () {
      yield* Effect.sleep(HEALTH_INTERVAL);
      const { reports } = yield* Effect.promise(() => started.health("liveness"));
      if (
        reports.some(
          (report) =>
            (report.harnessId === "mcp" && report.status === "failing") ||
            report.findings.some((finding) => finding.code === "local.terminated")
        )
      )
        return yield* new LedgerError({ message: "The Bus listener or delivery loop stopped." });
    })
  );

// Habitat owns cancellation until activation. Keep the original promise
// so a late handle still has an owner to stop it.
const launch = (
  port: number,
  codex: WriterCodex,
  store: WriterStore,
  trace?: WriterTrace,
  mount?: SwitchMount,
  station?: Omit<Station, "binding">
) => {
  const drain = Deferred.makeUnsafe<void>();
  const entrypoint = defineEntrypoint({
    id: "server",
    app,
    process: processes.writer,
    profile: writerProfile(store, codex, Deferred.await(drain)),
    identity: {
      app: app.id,
      process: processes.writer.id,
      entrypoint: "server",
      deployment: "local",
      source: RELEASE,
    },
  });
  const owner = new AbortController();
  const host = localHost(port, drain, mount, {
    station: station && { ...station, binding: store[0] },
  });
  const pending = startApp(entrypoint, {
    signal: owner.signal,
    sources: { appRoot: import.meta.dir, memory: { telemetry: writerTelemetry(trace) } },
    integrations: [
      { surface: "server/mcp", harness: host },
      { surface: "server/api", harness: host },
      { surface: "server/local", harness: createLocalHarness({ id: "local" }) },
    ],
    finalization: { policy: "waitForNativeStop", deadlineMs: 25000 },
  });
  return { pending, drain, owner };
};

export const run = (
  port: number,
  codex: WriterCodex,
  store: WriterStore,
  trace?: WriterTrace,
  mount?: SwitchMount,
  station?: Omit<Station, "binding">
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => launch(port, codex, store, trace, mount, station)),
    ({ pending }) => Effect.tryPromise(() => pending).pipe(Effect.flatMap(supervise)),
    ({ pending, drain, owner }, exit) =>
      Effect.promise(async () => {
        owner.abort();
        Deferred.doneUnsafe(drain, Effect.void);
        const started = await pending.catch((error: unknown) => {
          if (isStartAppAbort(error)) {
            if (!error.additionalFailure) return;
          } else if (!Exit.hasInterrupts(exit)) {
            // The use phase has already reported the original startup failure.
            return;
          }
          throw new Error("Writer startup or cleanup failed.");
        });
        if (!started) return;
        await started.stop();
        // Habitat records failed provider releases even when stop resolves.
        if (started.catalog().providers.some((provider) => provider.releaseStatus === "failed"))
          throw new Error("Writer resource cleanup failed.");
      })
  );
