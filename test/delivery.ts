import { Ledger } from "@agent-bus/store/contract";
import { Effect, Stream } from "effect";
import type { Native } from "../resources/native/contract.ts";
import {
  type Holds,
  deliverOnce as sweep,
} from "../services/bus/src/service/modules/wake/model/policy/index.ts";
import { codexConnections } from "../src/codex.ts";
import { RequestOrigin } from "../src/fluree-request-summary.ts";
import { readEligibility } from "../src/rollout.ts";
import { BusFixture } from "./bus-fixture.ts";

export const deliverOnce = (
  openQueue: Native["openQueue"],
  daemon: Native["daemon"],
  holds: Holds,
  recentRecipients?: Ledger["Service"]["recentRecipients"]
) =>
  Effect.flatMap(BusFixture, (fixture) =>
    sweep(fixture, { openQueue, daemon, readEligibility }, holds, recentRecipients)
  );

/** Long-running deliverer: wakes now, then whenever the ledger changes, and on its 15 s tick. */
export const runDeliverer = (codex: string | undefined) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const holds: Holds = new Map();
    const { openQueue, daemon } = codexConnections(codex, yield* Effect.scope);
    const attempt = deliverOnce(openQueue, daemon, holds, ledger.recentRecipients).pipe(
      Effect.provideService(RequestOrigin, "codex_delivery"),
      Effect.catchCause((cause) => Effect.logWarning("Delivery cycle failed", cause))
    );
    yield* attempt;
    yield* ledger.changes.pipe(
      Stream.mapEffect(() => attempt),
      Stream.runDrain
    );
  });
