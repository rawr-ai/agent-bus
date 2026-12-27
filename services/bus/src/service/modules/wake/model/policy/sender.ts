import type { InstallationFiles } from "@agent-bus/installation-files/contract";
import type {
  CodexError,
  HomeAdmission,
  ReservedQueue,
  SenderChange,
  SenderStorage,
} from "@agent-bus/native/contract";
import type { WakeBinding } from "@agent-bus/protocol/wake";
import { Effect, Exit, Schema, Scope, Semaphore } from "effect";
import { formatNudge, nudgeHead } from "./codex";
import type { WakePending } from "./delivery";
import {
  conflict,
  inputDigest,
  inventory,
  matchesAdd,
  restoreSubmissions,
  type SenderFact,
  type Submission,
  seal,
  validToken,
} from "./inventory";
import {
  type Attempt,
  type HomeObservation,
  history,
  homeId,
  RecoveryRefused,
  retireHome,
  validAttempt,
} from "./recovery";
import { NUDGE_TIMEOUT } from "./timing";

type Files = Pick<InstallationFiles, "identity" | "readHome" | "publishHome">;
export type Enrollment = Omit<Attempt, "attemptId"> & {
  readonly installation: string;
  readonly ownerId: string;
};

export type SenderAuthority = Enrollment & {
  /** Never reuse this revision after a change to the connection or its attached children. */
  readonly revision: number;
  readonly priorWorkSettled: boolean;
} & ({ readonly intent: "serve" } | { readonly intent: "close"; readonly attemptId: string });

/** Provided locally by the original owner. The control request cannot supply evidence. */
export interface SenderPeer {
  readonly admission: HomeAdmission;
  readonly current: () => SenderAuthority | undefined;
  readonly openQueue: Effect.Effect<ReservedQueue, CodexError, Scope.Scope>;
  /** A separate read path remains available after closure. Inspect the requested submissions.
   * Report all retained routes, including implicit children, even without recorded adds. */
  readonly inspect: (
    sent: ReadonlyArray<Omit<Submission, "input" | "wake"> & { readonly operationId: string }>,
    current: () => boolean
  ) => Effect.Effect<
    {
      readonly complete: boolean;
      readonly unprovenRoutes: number | null;
      readonly observations: ReadonlyArray<SenderFact>;
    },
    CodexError
  >;
}

const refuse = () => new RecoveryRefused();
const validHome = Schema.is(homeId);
const enrollmentKey = (owner: Enrollment) =>
  JSON.stringify([owner.installation, owner.instanceId, owner.oldGenerationId, owner.ownerId]);

function validate(files: Files, owner: Enrollment) {
  return Effect.gen(function* () {
    if (
      !validHome(owner.instanceId) ||
      !validHome(owner.oldGenerationId) ||
      typeof owner.ownerId !== "string" ||
      !/^[a-f0-9]{64}$/.test(owner.ownerId) ||
      !owner.installation ||
      (yield* files.identity) !== owner.installation
    )
      return yield* refuse();
    const receipts = yield* history(
      files,
      owner.installation,
      owner.instanceId,
      owner.oldGenerationId
    );
    if (receipts.length > 1) return yield* refuse();
    return receipts[0]?.attemptId;
  }).pipe(Effect.mapError(refuse));
}

/** Separate from startup. Only a trusted first enrollment may create the journal. */
export function enrollSender(files: Files, storage: SenderStorage, owner: Enrollment) {
  const original = { ...owner };
  return Effect.gen(function* () {
    if (yield* validate(files, original)) return yield* refuse();
    yield* storage.provision(enrollmentKey(original));
  }).pipe(Effect.mapError(refuse));
}

export type SendNudge = {
  readonly operationId: string;
  readonly threadId: string;
  readonly address: string;
};
type WakeClaim = {
  readonly marks: readonly [string, ...string[]];
  readonly current: () => boolean;
};
export type SenderRequest = Attempt & { readonly action: "close" | "status" };
export type SenderReply = Attempt &
  (
    | { readonly phase: "closed"; readonly current?: true }
    | {
        readonly phase: "drained";
        readonly current: true;
        readonly inventory: NonNullable<HomeObservation["inventory"]>;
      }
  );

/** One lease for the whole original generation. The installed single-home writer does
 * not construct this sender. No operation here can open a replacement or retry an add. */
export function openSender(
  files: Files,
  storage: SenderStorage,
  enrollment: Enrollment,
  connect: Effect.Effect<SenderPeer, CodexError, Scope.Scope>
) {
  const owner = { ...enrollment };
  const key = enrollmentKey(owner);
  const acquire = Effect.gen(function* () {
    const journal = yield* storage.claim(key);
    const receipt = yield* validate(files, owner);
    const loaded = restoreSubmissions(yield* journal.read);
    if (!loaded || (receipt && receipt !== loaded.closeId)) return yield* refuse();
    let { rows, closeId, conflicted } = loaded;
    // Index marks once on reopen. An ordinary pass should visit only the eligible mail.
    const covered = new Set<string>();
    // The first unresolved add blocks further submissions on that thread, even when
    // the mail that prompted it is now muted or the read position has changed.
    const unanswered = new Map<string, string>();
    const index = (id: string, row: Submission) => {
      for (const mark of row.wake ?? []) covered.add(mark);
      if (row.queueId === null) unanswered.set(row.threadId, id);
    };
    for (const [id, row] of rows) index(id, row);
    // Finalizers run in reverse order. End the provider's own loads before
    // awaiting all helpers, and release the exclusive journal last.
    let drain: Effect.Effect<unknown> = Effect.void;
    yield* Effect.addFinalizer(() => drain);
    const peer = yield* connect;
    const gate = peer.admission;
    const serial = Semaphore.makeUnsafe(1);
    let stopped = false;
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        stopped = true;
        yield* gate.close;
        // Do not release the journal while a command can still commit evidence.
        yield* serial.withPermit(Effect.void);
      })
    );
    drain = gate.drained;
    if (closeId || conflicted) yield* gate.close;
    const current = () => {
      if (stopped || !journal.owned()) return;
      const view = peer.current();
      if (
        !view ||
        enrollmentKey(view) !== key ||
        !Number.isSafeInteger(view.revision) ||
        view.revision < 0
      )
        return;
      return { ...view };
    };
    const still = (before: SenderAuthority) => {
      const after = current();
      return (
        after &&
        after.revision === before.revision &&
        after.intent === before.intent &&
        after.priorWorkSettled === before.priorWorkSettled &&
        (after.intent === "serve" ||
          (before.intent === "close" && after.attemptId === before.attemptId))
      );
    };
    if (!current()) return yield* refuse();

    const commit = (
      changes: ReadonlyMap<string, SenderChange>,
      update?: () => void,
      current?: () => boolean
    ) =>
      Effect.uninterruptible(
        journal.commit(changes, current).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              stopped = true;
            })
          ),
          Effect.mapError(refuse),
          Effect.andThen(update ? Effect.sync(update) : Effect.void)
        )
      );

    const contradict = (current?: () => boolean) =>
      commit(
        new Map([[conflict, "1"]]),
        () => {
          conflicted = true;
        },
        current
      ).pipe(Effect.andThen(gate.close), Effect.andThen(Effect.fail(refuse())));

    const refresh = (view: SenderAuthority, target?: string, assigned?: () => boolean) =>
      Effect.gen(function* () {
        // An observed conflict fences all sends but must not prevent closing the original.
        if (conflicted) return null;
        const unchanged = () => still(view) === true && assigned?.() !== false;
        const snapshot = yield* peer
          .inspect(
            Array.from(rows, ([operationId, row]) => ({
              operationId,
              threadId: row.threadId,
              clientUserMessageId: row.clientUserMessageId,
              queueId: row.queueId,
              execution: row.execution && { ...row.execution },
            })).filter((item) => target === undefined || item.threadId === target),
            unchanged
          )
          .pipe(Effect.timeout(NUDGE_TIMEOUT), Effect.mapError(refuse));
        if (!unchanged() || snapshot.complete !== true) return yield* refuse();
        const observed = inventory(rows, snapshot.observations, snapshot.unprovenRoutes);
        if (observed === "conflict") return yield* contradict(unchanged);
        if (observed.changes.size)
          yield* commit(
            observed.changes,
            () => {
              rows = observed.rows;
            },
            unchanged
          );
        if (!unchanged() || !observed.counts) return yield* refuse();
        return observed.counts;
      });

    const submit = ({ operationId, threadId, address }: SendNudge, claim?: WakeClaim) =>
      Effect.scoped(
        Effect.gen(function* () {
          const view = current();
          if (
            !view ||
            (claim && !claim.current()) ||
            view.intent !== "serve" ||
            view.priorWorkSettled !== true ||
            conflicted ||
            closeId ||
            gate.isClosed() ||
            typeof address !== "string" ||
            address.trim() === "" ||
            !validToken(operationId) ||
            !validToken(threadId)
          )
            return yield* refuse();
          const text = formatNudge(address);
          const input = inputDigest(text);
          const old = rows.get(operationId);
          if (old) {
            if (old.threadId !== threadId || old.input !== input) return yield* refuse();
            return old.queueId === null ? ("uncertain" as const) : ("accepted" as const);
          }
          const outstanding = () =>
            [...rows.values()].some(
              (row) =>
                row.threadId === threadId && (row.queueId === null || !row.execution?.completed)
            );
          if (outstanding()) {
            yield* refresh(view, threadId, claim?.current);
            if (outstanding()) return yield* refuse();
          }
          if (claim && !claim.current()) return yield* refuse();
          const queue = yield* peer.openQueue;
          if (
            (yield* queue.list(threadId)).some((item) => item.text.startsWith(nudgeHead(address)))
          )
            return yield* refuse();
          if (
            (yield* validate(files, owner)) ||
            !still(view) ||
            closeId ||
            gate.isClosed() ||
            (claim && !claim.current())
          )
            return yield* refuse();
          const clientUserMessageId = Bun.randomUUIDv7();
          const reserved: Submission = {
            threadId,
            clientUserMessageId,
            input,
            ...(claim && { wake: claim.marks }),
            queueId: null,
            execution: null,
          };
          const record = (row: Submission) =>
            commit(new Map([[operationId, JSON.stringify(row)]]), () => {
              rows.set(operationId, row);
              index(operationId, row);
            });
          yield* record(reserved);
          let spent = false;
          let active = true;
          const added = yield* Effect.result(
            queue
              .addReserved(threadId, text, {
                clientUserMessageId,
                admit: () => {
                  if (!active) return false;
                  active = false;
                  if (closeId || gate.isClosed() || !still(view) || (claim && !claim.current()))
                    return false;
                  spent = true;
                  return true;
                },
              })
              .pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    active = false;
                  })
                )
              )
          );
          // The original link must spend admit() before writing. A failed request with
          // its callback sealed and unspent could not dispatch, including a refusal by
          // the link itself. Interruption skips this path. Never infer this from a queue.
          if (claim && !spent && added._tag === "Failure") {
            yield* commit(
              new Map([[operationId, { removeIfEqual: JSON.stringify(reserved) }]]),
              () => {
                rows.delete(operationId);
                unanswered.delete(threadId);
                for (const mark of claim.marks) covered.delete(mark);
              }
            );
            return yield* refuse();
          }
          // Closing changes authority to make new writes. It does not invalidate an
          // exact receipt from the original connection for a write already issued.
          if (
            added._tag === "Failure" ||
            !spent ||
            !current() ||
            !matchesAdd(reserved, added.success)
          )
            return "uncertain" as const;
          if ([...rows.values()].some((row) => row.queueId === added.success.id))
            return yield* contradict();
          yield* record({ ...reserved, queueId: added.success.id });
          return "accepted" as const;
        }).pipe(
          Effect.timeoutOrElse({
            duration: NUDGE_TIMEOUT,
            orElse: () => {
              const row = rows.get(operationId);
              if (
                !row ||
                row.threadId !== threadId ||
                row.input !== inputDigest(formatNudge(address))
              )
                return Effect.fail(refuse());
              return Effect.succeed(
                row.queueId === null ? ("uncertain" as const) : ("accepted" as const)
              );
            },
          }),
          Effect.mapError(refuse)
        )
      );

    const send = (input: SendNudge) => serial.withPermit(submit(input));
    // The writer checks the exact join. A verified renewal keeps the run, so leave the
    // individual join out of the marks. A partial read changes the cursor and rings again.
    // Reserve only fresh IDs. A shrinking eligible set is never itself news.
    const wake = (
      expected: Enrollment,
      binding: WakeBinding,
      { cursor, messages }: Pick<WakePending, "cursor" | "messages">,
      assigned: () => boolean
    ) =>
      serial
        .withPermit(
          Effect.suspend(() => {
            if (
              binding.installation !== owner.installation ||
              enrollmentKey(expected) !== key ||
              !assigned()
            )
              return Effect.fail(refuse());
            const { address, session, runtime, installation, incarnation, run } = binding;
            const scope = inputDigest(
              JSON.stringify([address, session, runtime, installation, incarnation, run, cursor])
            );
            const fresh = new Set<string>();
            for (const { id } of messages) {
              const mark = inputDigest(scope + id);
              if (!covered.has(mark)) fresh.add(mark);
            }
            const [first, ...rest] = fresh;
            if (first === undefined) {
              // No second add. A late queue row can still settle an unanswered reservation.
              const operation = unanswered.get(session);
              if (!operation || rows.get(operation)?.queueId !== null) return Effect.void;
              const view = current();
              if (
                view?.intent !== "serve" ||
                !view.priorWorkSettled ||
                conflicted ||
                closeId ||
                gate.isClosed()
              )
                return Effect.fail(refuse());
              return refresh(view, session, assigned).pipe(Effect.asVoid);
            }
            return submit(
              { operationId: Bun.randomUUIDv7(), threadId: session, address },
              { marks: [first, ...rest], current: assigned }
            ).pipe(Effect.asVoid);
          })
        )
        .pipe(
          Effect.timeoutOrElse({ duration: NUDGE_TIMEOUT, orElse: () => Effect.fail(refuse()) })
        );

    const manage = (command: SenderRequest): Effect.Effect<SenderReply, RecoveryRefused> => {
      const request = { ...command };
      return Effect.gen(function* () {
        const view = current();
        if (
          !view ||
          view.intent !== "close" ||
          !validAttempt(request) ||
          request.instanceId !== owner.instanceId ||
          request.oldGenerationId !== owner.oldGenerationId ||
          request.attemptId !== view.attemptId ||
          "replacementGenerationId" in request ||
          (closeId !== undefined && closeId !== request.attemptId) ||
          (request.action !== "close" && request.action !== "status")
        )
          return yield* refuse();
        if (request.action === "close") {
          // Persist the fence before waiting for a possibly interrupted send.
          // Only this close can finish publishing its receipt after a crash.
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              if (!still(view) || (closeId && closeId !== request.attemptId))
                return yield* refuse();
              if (!closeId) {
                closeId = request.attemptId;
                yield* commit(new Map([[seal, closeId]])).pipe(Effect.ensuring(gate.close));
              } else {
                yield* gate.close;
              }
            })
          );
        }
        if (!gate.isClosed() || !closeId) return yield* refuse();
        return yield* serial.withPermit(
          Effect.gen(function* () {
            if (
              request.action === "status" &&
              (yield* validate(files, owner)) !== request.attemptId
            )
              return yield* refuse();
            if (!still(view)) return yield* refuse();
            const decide = yield* retireHome(files, { ...owner, admission: gate }, (use) =>
              Effect.gen(function* () {
                const counts =
                  request.action === "status" && gate.isDrained() && view.priorWorkSettled === true
                    ? yield* refresh(view)
                    : null;
                if (!still(view)) return yield* refuse();
                return yield* use({ ...view, inventory: counts });
              })
            );
            const response = yield* decide(request);
            if (!still(view)) return yield* refuse();
            if (response.phase === "drained") return response;
            if (response.phase !== "closed" || ("current" in response && !response.current))
              return yield* refuse();
            const { instanceId, oldGenerationId, attemptId } = request;
            return {
              instanceId,
              oldGenerationId,
              attemptId,
              phase: "closed",
              ...(request.action === "status" && { current: true as const }),
            } as const;
          })
        );
      });
    };
    return { send, manage, wake };
  }).pipe(Effect.mapError(refuse));

  return Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Scope.Scope, "sequential");
    return yield* acquire.pipe(
      Scope.provide(scope),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
    );
  });
}
