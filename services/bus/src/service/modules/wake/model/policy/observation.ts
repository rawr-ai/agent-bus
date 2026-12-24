import { InvalidQuery, LedgerError } from "@agent-bus/protocol/errors";
import { validSession } from "@agent-bus/protocol/identity";
import { Duration, Effect, Option, Schema, Stream } from "effect";
import type { Pin } from "../../../../../../../../src/Query.ts";
import {
  CheckWakeBindingRequest,
  MAX_WAKE_COVERAGE_IDS,
  MAX_WAKE_OBSERVATION_BYTES,
  ObserveWakeRequest,
  sameWakeBinding,
  type WakeBinding,
  WakeBindingCheck,
  WakeObservation,
  wakeObservationCarrierBytes,
} from "../../../../../../../../src/wake-observation.ts";
import type { WakeAccess } from "../../../../model/policy";
import { latestPresences, runOf, type Subscriber } from "../../../../model/policy/subscriptions";

export function makeWakeObserver({
  ownedIn,
  local,
  noSession,
  ledger,
  permits,
  mailboxBasis,
  wholeRead,
  rememberEmpty,
  eligibleOf,
  cover,
}: WakeAccess) {
  const wakeHolding = (address: string, session: string | undefined) =>
    Effect.gen(function* () {
      const read = yield* ledger.presenceAt();
      const subscriber = yield* ownedIn(latestPresences(read.entries), address, session);
      if (!local(subscriber)) {
        return yield* new InvalidQuery({
          message: "This holding did not join from this installation; nothing was changed.",
        });
      }
      const binding: WakeBinding = {
        address,
        session: subscriber.presence.session ?? "",
        runtime: subscriber.presence.runtime,
        installation: subscriber.presence.installation ?? "",
        incarnation: read.cut.incarnation,
        run: runOf(subscriber),
      };
      return { subscriber, binding, cut: read.cut };
    });

  const currentWakeHolding = (
    address: string,
    session: string | undefined,
    previous: { readonly subscriber: Subscriber; readonly cut: Pin }
  ) =>
    Effect.gen(function* () {
      const current = yield* wakeHolding(address, session);
      if (
        current.cut.incarnation !== previous.cut.incarnation ||
        current.subscriber.joinId !== previous.subscriber.joinId
      ) {
        return yield* new InvalidQuery({
          message:
            "The holding or ledger changed during observation; retry without advancing coverage.",
        });
      }
      return current;
    });

  const checkWakeBinding = Effect.fn("Bus.checkWakeBinding")(function* (
    input: CheckWakeBindingRequest
  ) {
    const checked = yield* Schema.decodeUnknownEffect(CheckWakeBindingRequest, {
      onExcessProperty: "error",
    })(input).pipe(
      Effect.mapError(
        () =>
          new InvalidQuery({
            message: "Invalid wake binding check arguments; nothing was changed.",
          })
      )
    );
    if (Buffer.byteLength(JSON.stringify(checked), "utf8") > MAX_WAKE_OBSERVATION_BYTES) {
      return yield* new InvalidQuery({
        message:
          "Wake binding check arguments exceed the complete input budget; nothing was changed.",
      });
    }
    if (!validSession(checked.session)) return yield* noSession(checked.address);
    return yield* Effect.gen(function* () {
      const first = yield* wakeHolding(checked.address, checked.session);
      if (!sameWakeBinding(checked.expectedBinding, first.binding)) {
        return yield* new InvalidQuery({
          message:
            "The wake binding is stale; obtain fresh authority for the current holding. Nothing was changed.",
        });
      }
      const current = yield* currentWakeHolding(checked.address, checked.session, first);
      const result = { binding: current.binding, observationCut: current.cut };
      if (wakeObservationCarrierBytes(result) > MAX_WAKE_OBSERVATION_BYTES) {
        return yield* new InvalidQuery({
          message:
            "The complete wake binding result exceeds this observer's capacity; nothing was changed.",
        });
      }
      return yield* Schema.decodeUnknownEffect(WakeBindingCheck)(result).pipe(
        Effect.mapError(
          () =>
            new LedgerError({
              message: "The complete wake binding evidence could not be validated.",
            })
        )
      );
    }).pipe(permits.exclusive(checked.address));
  });

  const observeOnce = (input: ObserveWakeRequest, bind?: (binding: WakeBinding) => void) =>
    Effect.gen(function* () {
      const { address, session, expectedBinding, previousCoverage } = input;
      const refuse = (message: string) => new InvalidQuery({ message });
      const first = yield* wakeHolding(address, session);
      const { subscriber, binding, cut } = first;
      for (const expected of [expectedBinding, previousCoverage?.binding]) {
        if (expected !== undefined && !sameWakeBinding(expected, binding)) {
          return yield* refuse(
            "The wake binding is stale; obtain fresh authority for the current holding. Nothing was changed."
          );
        }
      }
      // Retain this wait's first authorized holding even if its initial slice times out.
      bind?.(binding);
      const basis = yield* mailboxBasis(subscriber, cut);
      const cursor = basis.position;
      if (previousCoverage !== undefined && previousCoverage.cursor > cursor) {
        return yield* refuse(
          "Wake coverage is ahead of this holding's read position; nothing was changed."
        );
      }
      const entries = yield* wholeRead(basis);
      const messages = yield* eligibleOf(subscriber, entries, cut);
      const ready = messages.length > 0;
      let latestEligibleAt: { readonly millis: number; readonly tail: string } | undefined;
      for (const message of messages) {
        // Native messages are ISO timestamps. Refuse damaged primary evidence instead
        // of manufacturing an occurrence time from the observer's clock.
        const parts =
          /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.(\d+))?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
            message.ts
          );
        const year = Number(parts?.[1]);
        const month = Number(parts?.[2]);
        const day = Number(parts?.[3]);
        const calendar = new Date(0);
        calendar.setUTCFullYear(year, month - 1, day);
        const timestamp = parts === null ? Number.NaN : Date.parse(message.ts);
        if (
          !Number.isFinite(timestamp) ||
          calendar.getUTCFullYear() !== year ||
          calendar.getUTCMonth() !== month - 1 ||
          calendar.getUTCDate() !== day
        ) {
          return yield* new LedgerError({ message: "An eligible message timestamp is invalid." });
        }
        const tail = (parts?.[4] ?? "").slice(3).replace(/0+$/, "");
        const tailLength = Math.max(tail.length, latestEligibleAt?.tail.length ?? 0);
        if (
          latestEligibleAt === undefined ||
          timestamp > latestEligibleAt.millis ||
          (timestamp === latestEligibleAt.millis &&
            tail.padEnd(tailLength, "0") > latestEligibleAt.tail.padEnd(tailLength, "0"))
        )
          latestEligibleAt = { millis: timestamp, tail };
      }
      const covered = cover(previousCoverage, {
        cursor,
        unread: entries.map((entry) => entry.message.id),
        messages,
      });
      const nextCoverage = ready ? { binding, ...covered.coverage } : previousCoverage;
      const result: WakeObservation = {
        binding,
        observationCut: cut,
        ready,
        news: ready && covered.news,
        ...(latestEligibleAt === undefined
          ? {}
          : {
              latestEligibleAt: new Date(latestEligibleAt.millis)
                .toISOString()
                .replace(/Z$/, `${latestEligibleAt.tail}Z`),
            }),
        ...(nextCoverage === undefined ? {} : { nextCoverage }),
      };
      if (
        (nextCoverage?.rung.length ?? 0) > MAX_WAKE_COVERAGE_IDS ||
        wakeObservationCarrierBytes(result) > (input.maxResultBytes ?? MAX_WAKE_OBSERVATION_BYTES)
      ) {
        return yield* refuse(
          "Complete wake coverage exceeds this observer's capacity; no partial evidence was returned and nothing was changed. Read mail or reduce backlog before retrying."
        );
      }
      // A remote writer does not share our lock. Fence changes observed before return admission.
      yield* currentWakeHolding(address, session, first);
      const observation = yield* Schema.decodeUnknownEffect(WakeObservation)(result).pipe(
        Effect.mapError(
          () => new LedgerError({ message: "The complete wake evidence could not be validated." })
        )
      );
      if (entries.length === 0) yield* rememberEmpty(basis);
      return observation;
    }).pipe(permits.exclusive(input.address), Effect.withSpan("Bus.observeWake.snapshot"));

  const observeWake = Effect.fn("Bus.observeWake")(function* (input: ObserveWakeRequest) {
    const checked = yield* Schema.decodeUnknownEffect(ObserveWakeRequest, {
      onExcessProperty: "error",
    })(input).pipe(
      Effect.mapError(
        () =>
          new InvalidQuery({
            message: "Invalid wake observation arguments; nothing was changed.",
          })
      )
    );
    if (Buffer.byteLength(JSON.stringify(checked), "utf8") > MAX_WAKE_OBSERVATION_BYTES) {
      return yield* new InvalidQuery({
        message:
          "Wake observation arguments exceed the complete input budget; nothing was changed.",
      });
    }
    if (!validSession(checked.session)) return yield* noSession(checked.address);
    if (
      checked.previousCoverage !== undefined &&
      new Set(checked.previousCoverage.rung).size !== checked.previousCoverage.rung.length
    ) {
      return yield* new InvalidQuery({
        message: "Wake coverage ids must be unique; nothing was changed.",
      });
    }
    const timeoutSeconds = checked.timeoutSeconds ?? 0;
    if (timeoutSeconds === 0) return yield* observeOnce(checked);
    let binding = checked.expectedBinding;
    // Subscribe alongside the first look. Each wait keeps its initial run, never rebinds.
    const watch = Stream.merge(Stream.succeed(undefined), ledger.changes).pipe(
      Stream.mapEffect(() =>
        observeOnce(
          { ...checked, ...(binding === undefined ? {} : { expectedBinding: binding }) },
          (found) => {
            binding = found;
          }
        )
      ),
      Stream.filter((found) => found.ready && found.news),
      Stream.runHead
    );
    const found = Option.flatten(
      yield* Effect.timeoutOption(watch, Duration.seconds(timeoutSeconds))
    );
    return Option.isSome(found)
      ? found.value
      : yield* observeOnce({
          ...checked,
          ...(binding === undefined ? {} : { expectedBinding: binding }),
        });
  });

  return { observeWake, checkWakeBinding };
}
