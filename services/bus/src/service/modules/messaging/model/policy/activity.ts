import type { AddressPermits } from "@agent-bus/coordination/contract";
import {
  type ActivityReason,
  ActivityValue,
  type AddressCommand,
  type MuteScope,
} from "@agent-bus/protocol/activity";
import { InvalidQuery, NotJoined, NotOwner } from "@agent-bus/protocol/errors";
import { validSession } from "@agent-bus/protocol/identity";
import { Effect, Option, Schema } from "effect";
import type { CommandRead, Ledger } from "../../../../../../../../src/Ledger.ts";
import { canonicalJson } from "../../../../../../../../src/orientation-model.ts";
import type { Pin } from "../../../../../../../../src/Query.ts";
import type { Ownership } from "../../../../model/policy";
import {
  type Activity,
  AddressCommandJson,
  activityAt,
  foldStanding,
  needsScan,
  type Standing,
} from "../../../../model/policy/activity";
import { runOf } from "../../../../model/policy/subscriptions";
import { normalizeMutes } from "./mutes";

/** An owner's change of its address's activity, mutes or both: one written command. */
export interface ActivityInput {
  readonly address: string;
  readonly session: string | undefined;
  /** A UUIDv7 naming this change and all its retries. */
  readonly operation: string;
  readonly activity?: "active" | "inactive" | undefined;
  /** The complete mute set, replacing the current one. */
  readonly mutes?: ReadonlyArray<MuteScope> | undefined;
}

/**
 * What became of an activity command, decided by its own commit: applied, or refused because
 * the address had no joined holder, another holder, or a later run by then. UNKNOWN may have
 * committed: retry only the identical intent with the same operation.
 */
export type ActivityResult =
  | {
      readonly status: "APPLIED";
      readonly operation: string;
      readonly cut: Pin;
      readonly activity: Activity;
      readonly activeSince?: string;
      readonly activityReason?: ActivityReason;
      readonly mutes: ReadonlyArray<MuteScope>;
    }
  | {
      readonly status: "CONFLICT";
      readonly operation: string;
      readonly cut: Pin;
      readonly reason: "not-joined" | "not-holder" | "stale-run";
    }
  | { readonly status: "UNKNOWN"; readonly operation: string }
  | { readonly status: "IDENTITY_MISMATCH"; readonly operation: string };

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isActivityValue = Schema.is(ActivityValue);
const decodeCommand = Schema.decodeUnknownOption(AddressCommandJson, {
  onExcessProperty: "error",
});

/** A command's retry identity: what the caller asked for, never its runtime, run or time. */
const intentOf = (command: {
  readonly address: string;
  readonly session: string | undefined;
  readonly activity?: string | undefined;
  readonly mutes?: ReadonlyArray<MuteScope> | undefined;
}) =>
  canonicalJson({
    address: command.address,
    session: command.session,
    activity: command.activity,
    mutes: command.mutes,
  });

export function makeActivity(
  { touch, noSession, now }: Pick<Ownership, "touch" | "noSession" | "now">,
  ledger: Pick<Ledger["Service"], "readCommand" | "log" | "direct" | "appendCommand">,
  permits: Pick<AddressPermits, "claiming">
) {
  /** The receipt a recorded command earns at its own commit; any failure to read it is UNKNOWN. */
  const receiptOf = (
    found: Extract<CommandRead, { readonly status: "FOUND" }>,
    address: string,
    operation: string,
    intent: string
  ) =>
    Effect.gen(function* () {
      const unknown: ActivityResult = { status: "UNKNOWN", operation };
      const stored = decodeCommand(found.json);
      if (Option.isNone(stored)) return unknown;
      if (intentOf(stored.value) !== intent) {
        return { status: "IDENTITY_MISMATCH", operation } satisfies ActivityResult;
      }
      const standing: Standing = foldStanding(address, yield* ledger.log(found.t));
      const verdict = standing.verdicts.get(operation);
      const cut = { head: found.t, incarnation: found.cut.incarnation };
      if (verdict === undefined) return unknown;
      if (verdict.status === "CONFLICT") {
        return {
          status: "CONFLICT",
          operation,
          cut,
          reason: verdict.reason,
        } satisfies ActivityResult;
      }
      const scan = needsScan(standing)
        ? yield* ledger.direct(address, standing.anchor.t, found.t)
        : undefined;
      return {
        status: "APPLIED",
        operation,
        cut,
        ...activityAt(standing, scan),
        mutes: [...standing.mutes],
      } satisfies ActivityResult;
    }).pipe(Effect.orElseSucceed((): ActivityResult => ({ status: "UNKNOWN", operation })));

  const activity = (input: ActivityInput) =>
    Effect.gen(function* () {
      const refuse = (problem: string) =>
        new InvalidQuery({ message: `${problem} Nothing was written.` });
      if (typeof input.operation !== "string" || !UUID_V7.test(input.operation)) {
        return yield* refuse("operation must be a UUIDv7, the same for every retry.");
      }
      const operation = input.operation.toLowerCase();
      if (input.activity === undefined && input.mutes === undefined) {
        return yield* refuse("Give activity, mutes or both.");
      }
      if (input.activity !== undefined && !isActivityValue(input.activity)) {
        return yield* refuse('activity must be "active" or "inactive".');
      }
      const mutes = input.mutes === undefined ? undefined : normalizeMutes(input.mutes);
      if (input.mutes !== undefined && mutes === undefined) {
        return yield* refuse(
          "Each mute is {scope: programme}, {scope: topic, topic}, {scope: directory, directory} or {scope: concern, directory, concern}, with no other fields."
        );
      }
      // A call that can never own the address is refused before anything is read.
      if (!validSession(input.session)) return yield* noSession(input.address);
      const intent = intentOf({ ...input, mutes });
      const unknown: ActivityResult = { status: "UNKNOWN", operation };

      const recorded = yield* ledger.readCommand(operation);
      if (recorded.status === "FOUND") {
        return yield* receiptOf(recorded, input.address, operation, intent);
      }
      if (recorded.status !== "ABSENT") return unknown;
      // Ownership at the cut where the operation was absent: a refusal here wrote nothing, and
      // says nothing of any other attempt with the same operation. A log that can't be read
      // fails the call before anything is written.
      const at = recorded.cut.head;
      const { holder } = foldStanding(input.address, yield* ledger.log(at));
      if (holder === undefined || holder.presence.status !== "joined") {
        return yield* new NotJoined({
          address: input.address,
          message: `${input.address} has not joined the bus; this call wrote nothing (operation ${operation} was absent at t=${at}).`,
        });
      }
      if (holder.presence.session !== input.session) {
        return yield* new NotOwner({
          address: input.address,
          message: `${input.address} belongs to another session; this call wrote nothing (operation ${operation} was absent at t=${at}).`,
        });
      }
      yield* touch(input.address);
      const command: AddressCommand = {
        address: input.address,
        runtime: holder.presence.runtime,
        session: input.session,
        run: runOf(holder),
        ts: yield* now,
        ...(input.activity === undefined ? {} : { activity: input.activity }),
        ...(mutes === undefined ? {} : { mutes }),
      };
      // A lost response may still have committed: only reading the node back decides.
      yield* Effect.ignore(ledger.appendCommand(operation, JSON.stringify(command)));
      const written = yield* ledger.readCommand(operation);
      return written.status === "FOUND"
        ? yield* receiptOf(written, input.address, operation, intent)
        : unknown;
    }).pipe(permits.claiming(input.address), Effect.withSpan("Bus.activity"));

  return activity;
}
