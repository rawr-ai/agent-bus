/** Synthetic original owner for Bus and instance-manager restart checks.
 * No listener, real Codex profile, account, queue or placement action. */
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem } from "effect";
import { recordsAt } from "../resources/installation/providers/files/index.ts";
import { CodexError, type ReservedQueue } from "../resources/native/contract.ts";
import { makeAdmission } from "../resources/native/providers/codex/admission.ts";
import { senderStorage } from "../resources/native/providers/codex/journal.ts";
import { retainedCodex } from "../resources/native/providers/codex/retained.ts";
import {
  type Enrollment,
  enrollSender,
  formatNudge,
  openSender,
  retainedPeer,
  type SenderAuthority,
  type SenderFact,
  type SenderPeer,
} from "../services/bus/src/service/modules/wake/model/policy";
import { installation } from "./codex-home-writer.ts";
import { exitWithParent } from "./processes.ts";

export const owner: Enrollment = {
  installation,
  instanceId: "desk",
  oldGenerationId: "g1",
  ownerId: "a".repeat(64),
};
export const key = {
  instanceId: owner.instanceId,
  oldGenerationId: owner.oldGenerationId,
  attemptId: "one",
};
export const close = { ...key, action: "close" } as const;
export const status = { ...key, action: "status" } as const;
export const nudge = { operationId: "op-1", threadId: "t-1", address: "codex/test" };
export const serving = {
  ...owner,
  revision: 1,
  intent: "serve",
  priorWorkSettled: true,
} as const;
export const closing = { ...serving, ...key, revision: 2, intent: "close" } as const;

/** Recreate after each writer death with the same private installation and original enrollment. */
export function senderFixture(root: string, cut?: string, storage = senderStorage(root)) {
  const stop = (point: string) => {
    if (cut !== point) return;
    writeFileSync(join(root, "boundary"), point, { mode: 0o600 });
    process.kill(process.pid, "SIGKILL");
  };
  const files = Effect.map(FileSystem.FileSystem, (fs) => recordsAt(root, fs)).pipe(
    Effect.provide(BunFileSystem.layer)
  );
  const enroll = Effect.flatMap(files, (f) => enrollSender(f, storage, owner));
  const gate = makeAdmission();
  const state: {
    authority: SenderAuthority | undefined;
    complete: boolean;
    unprovenRoutes: number | null;
    observations: SenderFact[];
    inspected: string[];
  } = { authority: serving, complete: true, unprovenRoutes: 0, observations: [], inspected: [] };
  const queue: ReservedQueue = {
    list: () => Effect.succeed([]),
    addReserved: (_thread, text, reservation) =>
      Effect.gen(function* () {
        stop("reserved");
        if (!reservation.admit())
          return yield* new CodexError({ method: "add", message: "closed" });
        const { clientUserMessageId } = reservation;
        // Independent of the sender's own database and effect result.
        appendFileSync(join(root, "dispatches"), clientUserMessageId + "\n", { mode: 0o600 });
        stop("accepted");
        return { id: "q1", clientUserMessageId, text, plainText: true };
      }),
  };
  const peer: SenderPeer = {
    admission: gate.admission,
    current: () => state.authority,
    openQueue: Effect.andThen(gate.acquire, Effect.succeed(queue)),
    inspect: (sent) =>
      Effect.sync(() => {
        state.inspected = sent.map((item) => item.clientUserMessageId);
        return {
          complete: state.complete,
          unprovenRoutes: state.unprovenRoutes,
          observations: state.observations,
        };
      }),
  };
  const open = (
    connect: Parameters<typeof openSender>[3] = Effect.succeed(peer),
    enrollment = owner
  ) =>
    Effect.flatMap(files, (f) =>
      openSender(
        {
          ...f,
          publishHome: (slot, bytes) =>
            Effect.gen(function* () {
              stop("sealed");
              yield* f.publishHome(slot, bytes);
              stop("published");
            }),
        },
        storage,
        enrollment,
        connect
      )
    );
  return { enroll, open, gate, peer, state, queue };
}

// The receiver owns this trace even after sender death. It has the request but has
// not yet accepted it into the native queue or returned a physical ID to the sender.
function forward(root: string) {
  const connection = retainedCodex({
    ownerId: owner.ownerId,
    assigned: (id) => id === nudge.threadId,
    async request(method, params, admit) {
      if (!admit() || admit()) throw new Error("expected one native dispatch");
      if (method === "thread/queue/list") return { data: [], nextCursor: null };
      const input = [{ type: "text", text: formatNudge(nudge.address), text_elements: [] }];
      if (
        method !== "thread/queue/add" ||
        typeof params.clientUserMessageId !== "string" ||
        !isDeepStrictEqual(params.input, input)
      )
        throw new Error("unexpected dispatch");
      appendFileSync(join(root, "dispatches"), params.clientUserMessageId + "\n");
      writeFileSync(join(root, "boundary"), "forwarded", { mode: 0o600 });
      process.kill(process.pid, "SIGKILL");
      throw new Error("expected sender death");
    },
  });
  return Effect.succeed(
    retainedPeer(
      connection,
      () => serving,
      () => 0
    )
  );
}

if (import.meta.main) {
  exitWithParent();
  const [root, cut] = process.argv.slice(2);
  if (!root || !cut) throw new Error("A private writer root and a named boundary are required");
  const f = senderFixture(root, cut);
  const result = await Effect.runPromise(
    Effect.result(
      Effect.scoped(
        Effect.gen(function* () {
          const sender = yield* f.open(cut === "forwarded" ? forward(root) : undefined);
          if (cut === "contend") return;
          if (cut === "published" || cut === "sealed") {
            f.state.authority = closing;
            yield* sender.manage(close);
          } else if ((yield* sender.send(nudge)) === "accepted" && cut === "receipted") {
            writeFileSync(join(root, "boundary"), cut, { mode: 0o600 });
            process.kill(process.pid, "SIGKILL");
          }
        })
      )
    )
  );
  if (cut === "contend") process.exit(result._tag === "Failure" ? 0 : 1);
  throw new Error("Expected writer death at the selected boundary");
}
