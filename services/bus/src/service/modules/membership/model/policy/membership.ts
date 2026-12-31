import type { AddressPermits } from "@agent-bus/coordination/contract";
import {
  InvalidAssociations,
  InvalidQuery,
  InvalidTopics,
  LedgerError,
  NotOwner,
} from "@agent-bus/protocol/errors";
import {
  type Association,
  Association as AssociationSchema,
  canonicalAssociations,
  type Runtime,
  topicName,
  validSession,
} from "@agent-bus/protocol/identity";
import { MAX_INDEXED_FIELD_BYTES, MAX_ORIGIN_CWD_BYTES } from "@agent-bus/protocol/limits";
import { Message, Presence } from "@agent-bus/protocol/messages";
import { MAX_ENVELOPE_BYTES } from "@agent-bus/protocol/query";
import type { Ledger } from "@agent-bus/store/contract";
import type { MailboxStart } from "@agent-bus/store/mailbox";
import { Effect, Schema } from "effect";
import type { Ownership } from "../../../../model/policy";
import {
  type EntryOrigin,
  indexable,
  type OriginSource,
  originFields,
} from "../../../../model/policy/entry-admission";
import {
  canStartVacancy,
  mailboxInstallationRef,
  mailboxPresenceRef,
} from "../../../../model/policy/mailbox-record.ts";
import {
  latestPresences,
  MAX_ASSOCIATED_ADDRESS_BYTES,
  MAX_ASSOCIATION_BYTES,
  type Subscriber,
} from "../../../../model/policy/subscriptions";
import { orientationFallback } from "./orientation";

export interface JoinInput {
  readonly address: string;
  readonly runtime: Runtime;
  /** The joining session's id from its runtime; required, though callers may omit it. */
  readonly session: string | undefined;
  /** The current holder's join id, to replace a session that has ended. */
  readonly takeover?: string | undefined;
  readonly topics?: ReadonlyArray<string> | undefined;
  readonly associations?: ReadonlyArray<Association> | undefined;
  readonly orient?: boolean | undefined;
  readonly codexThreadId?: string | undefined;
  readonly note?: string | undefined;
  /** Start from the beginning of the ledger instead of only new messages. */
  readonly replay?: boolean | undefined;
  /** An explicit owner recovery for an unresolved import, distinct from replay. */
  readonly restartPosition?: boolean | undefined;
  /** The session's working directory; its entries record it, with its repo and branch. */
  readonly cwd: string;
}

/** A presence's generated searchable body. */
const presenceText = (address: string, status: "joined" | "left") => `${address} ${status}`;

/**
 * Why an address can't be joined, renewed or taken over, or undefined when it can: every join and
 * leave records it in a searchable presence body, `<address> joined` or `<address> left`.
 */
const unjoinable = (address: string) =>
  indexable(presenceText(address, "joined")) && indexable(presenceText(address, "left"))
    ? undefined
    : `This address takes ${Buffer.byteLength(address, "utf8")} UTF-8 bytes, so the presence every join and leave records for it would be over the ${MAX_INDEXED_FIELD_BYTES}-byte limit for searchable text. Nothing was changed. Join under a shorter address.`;

const optional = <K extends string, V>(key: K, value: V | undefined) =>
  value === undefined ? {} : { [key]: value };

/** Canonicalize the declared set without resolving it or implying a subscription. */
const associationsOf = (value: ReadonlyArray<Association>) =>
  Schema.decodeUnknownEffect(Schema.Array(AssociationSchema))(value).pipe(
    Effect.mapError(
      () =>
        new InvalidAssociations({
          message:
            "Each association must name a directory and concern ids using letters, digits, '.', '_' or '-'. Nothing was changed.",
        })
    ),
    Effect.flatMap((entries) => {
      const associations = canonicalAssociations(entries);
      return Buffer.byteLength(JSON.stringify(associations), "utf8") <= MAX_ASSOCIATION_BYTES
        ? Effect.succeed(associations)
        : Effect.fail(
            new InvalidAssociations({
              message: `Associations exceed ${MAX_ASSOCIATION_BYTES} UTF-8 bytes. Nothing was changed.`,
            })
          );
    })
  );

type MembershipStore = Pick<
  Ledger["Service"],
  "presenceAt" | "mailboxAt" | "admit" | "admitWithStart"
>;
export function makeMembership(
  ownership: Ownership,
  ledger: MembershipStore,
  permits: AddressPermits,
  originFor: EntryOrigin
) {
  const {
    installation,
    now,
    peers,
    noSession,
    ownedIn,
    touch,
    conflict,
    unresolvedMailbox,
    observations,
    hasHook,
  } = ownership;
  /** Why a session that doesn't own an address can't join it, and what to do instead. */
  const heldBy = (holder: Subscriber) => {
    const { presence } = holder;
    const seen = observations(holder.address);
    const facts = [
      `runtime ${presence.runtime}`,
      ...(holder.host === undefined ? [] : [`on ${holder.host}`]),
      ...(holder.since === undefined ? [] : [`joined ${holder.since}`]),
      ...(presence.note === undefined ? [] : [`note "${presence.note}"`]),
      `last call ${seen.last ?? "not seen by this machine's bus since it started"}`,
      seen.waits > 0 ? "a wait open now" : "no wait open on this machine",
    ];
    return new NotOwner({
      address: holder.address,
      message: `${holder.address} is held by another session (${facts.join("; ")}). An address is one session's inbox: join one specific to this session instead. Only if that session has ended and the human says to replace it, take it over with bus_takeover, holder "${holder.joinId}" (agent-bus join --takeover from a shell).`,
    });
  };

  /**
   * Legacy leave exception: a holder can let go even if its generated searchable body
   * exceeds today's limit. The exact address stays in the sender and stored entry.
   */
  const presenceBody = (address: string, status: Presence["status"]) => {
    const body = presenceText(address, status);
    return status === "left" && !indexable(body) ? "An address too long to index left" : body;
  };

  const presenceMessage = (address: string, presence: Presence, source: OriginSource) =>
    Effect.gen(function* () {
      return new Message({
        id: Bun.randomUUIDv7(),
        ts: yield* now,
        from: address,
        to: ["*"],
        kind: "presence",
        body: presenceBody(address, presence.status),
        ...(yield* originFields(originFor, ownership.local, source)),
        presence,
      });
    });

  const unconfirmed = (operation: "join" | "leave", address: string) =>
    new LedgerError({
      message: `The bus could not confirm whether this ${operation} of ${address} was recorded. It may have committed. When connected, check bus_owned_addresses for your session and bus_peers for the address's current topics. If the intended state is already in effect, do not repeat the change. These checks show current state, not what the earlier request did.`,
    });

  /**
   * What a join would write against one presence state, or the refusal it gets. Pure: it
   * reads and writes nothing, so a refused write can be re-decided without writing.
   */
  const decideJoin = (input: JoinInput, session: string, all: ReadonlyMap<string, Subscriber>) =>
    Effect.gen(function* () {
      const last = all.get(input.address);
      const mine =
        last !== undefined &&
        last.presence.session === session &&
        last.presence.runtime === input.runtime;
      let takeover: string | undefined;
      if (last?.presence.status === "joined" && !mine) {
        if (input.takeover !== last.joinId) return yield* heldBy(last);
        takeover = last.joinId;
      }
      const renews =
        last !== undefined &&
        mine &&
        last.presence.status === "joined" &&
        input.replay !== true &&
        input.restartPosition !== true;
      // A rejoin that names no topics keeps its subscriptions; only the caller changes them.
      const requestedTopics =
        input.topics ??
        (last !== undefined && mine && last.presence.status === "joined"
          ? last.presence.topics
          : []);
      const associations = yield* associationsOf(
        input.associations ??
          (last !== undefined && mine && last.presence.status === "joined"
            ? (last.presence.associations ?? [])
            : [])
      );
      if (
        associations.length > 0 &&
        Buffer.byteLength(input.address, "utf8") > MAX_ASSOCIATED_ADDRESS_BYTES
      ) {
        return yield* new InvalidAssociations({
          message: `An associated address cannot exceed ${MAX_ASSOCIATED_ADDRESS_BYTES} UTF-8 bytes. Nothing was changed.`,
        });
      }
      const topics = new Set<string>();
      for (const requested of requestedTopics) {
        const topic = topicName(requested);
        if (topic === undefined && input.topics !== undefined) {
          return yield* new InvalidTopics({
            message:
              'Each topic must have a non-empty name with at most one leading #. Pass topics such as ["reviews"]; use [] only to clear subscriptions. Nothing was changed.',
          });
        }
        // An omitted list must not make an older, malformed subscription block a rejoin.
        topics.add(topic ?? requested);
      }
      // The presence this join (or a later leave) writes is full-text indexed; checked here,
      // in the pure decision, so a refusal writes nothing.
      const unindexable = unjoinable(input.address);
      if (unindexable !== undefined) return yield* new InvalidQuery({ message: unindexable });
      if (Buffer.byteLength(input.cwd, "utf8") > MAX_ORIGIN_CWD_BYTES) {
        return yield* new InvalidQuery({
          message: `The working directory cannot exceed ${MAX_ORIGIN_CWD_BYTES} UTF-8 bytes, since every message sent from the address records it. Join from a shorter path. Nothing was changed.`,
        });
      }
      if (input.orient === true) {
        const smallestResult = {
          address: input.address,
          topics: [...topics],
          associations,
          cursor: Number.MAX_SAFE_INTEGER,
          hooked: true,
          nextReadId: Bun.randomUUIDv7(),
          orientation: orientationFallback(input.cwd),
        };
        if (Buffer.byteLength(JSON.stringify(smallestResult), "utf8") > MAX_ENVELOPE_BYTES) {
          return yield* new InvalidQuery({
            message:
              "The join echo is too large to include an orientation status. Shorten the join fields, or join without orientation. Nothing was changed.",
          });
        }
      }
      const presence = new Presence({
        runtime: input.runtime,
        status: "joined",
        topics: [...topics],
        associations,
        session,
        installation,
        ...optional("takeover", takeover),
        ...optional("rejoinOf", renews ? (last.presence.rejoinOf ?? last.joinId) : undefined),
        ...optional("codexThreadId", input.codexThreadId),
        ...optional("note", input.note),
      });
      return { presence, mine, takeover };
    });

  const join = (input: JoinInput) =>
    Effect.gen(function* () {
      const session = input.session;
      if (!validSession(session)) return yield* noSession(input.address);
      // A Codex thread is woken at its own thread id, so it can't name another.
      if (
        input.runtime === "codex" &&
        input.codexThreadId !== undefined &&
        input.codexThreadId !== session
      ) {
        return yield* new NotOwner({
          address: input.address,
          message: "codexThreadId must be your own thread id, the same as session.",
        });
      }
      const read = yield* ledger.presenceAt();
      const holdings = latestPresences(read.entries);
      const last = holdings.get(input.address);
      const { presence, mine, takeover } = yield* decideJoin(input, session, holdings);
      const previous = yield* ledger.mailboxAt(input.address, read.cut, true);
      const restart = input.restartPosition === true;
      const classified = previous.status === "UNRESOLVED" ? previous.current.record : undefined;
      const vacant =
        last?.presence.status === "left" &&
        classified?.kind === "unresolved" &&
        !restart &&
        classified.vacant?.presenceRef === mailboxPresenceRef(last.joinId) &&
        (input.replay !== true || classified.vacant.noFiles) &&
        canStartVacancy(previous, input.runtime, session);
      if (
        previous.status === "UNRESOLVED" &&
        !vacant &&
        (!restart || !mine || input.replay === true)
      ) {
        return yield* unresolvedMailbox(previous.reason);
      }
      if (restart && previous.status !== "UNRESOLVED") {
        return yield* new InvalidQuery({
          message:
            "A restart at the present requires an unresolved mailbox position; nothing was changed.",
        });
      }
      const message = yield* presenceMessage(input.address, presence, { joinCwd: input.cwd });
      const imported = previous.status === "FOUND" ? previous.current.record : undefined;
      const elsewhere =
        last?.presence.status === "left" &&
        imported?.kind === "start" &&
        imported.legacySource?.presenceRef === mailboxPresenceRef(last.joinId) &&
        imported.legacySource.installationRef !== mailboxInstallationRef(installation);
      // Never copy an inherited position: an old holder may acknowledge mail after our
      // decision and before the takeover commits. A fresh start and its presence are atomic.
      const start: MailboxStart | undefined =
        vacant ||
        elsewhere ||
        restart ||
        input.replay === true ||
        previous.status === "ABSENT" ||
        (!mine && takeover === undefined)
          ? {
              version: 1,
              kind: "start",
              operation: message.id,
              address: input.address,
              run: presence.rejoinOf ?? message.id,
              origin:
                vacant && input.replay !== true
                  ? "vacancy"
                  : restart
                    ? "restart"
                    : input.replay === true
                      ? "replay"
                      : "join",
              position: input.replay === true ? 0 : read.cut.head,
            }
          : undefined;
      ownership.invalidateHolding(input.address);
      const admission = yield* start === undefined
        ? ledger.admit(message, read.cut)
        : ledger.admitWithStart(message, start, read.cut);
      if (admission.status === "UNKNOWN") return yield* unconfirmed("join", input.address);
      if (admission.status === "REFUSED") {
        const now = yield* ledger.presenceAt(admission.cut.head);
        yield* decideJoin(input, session, latestPresences(now.entries));
        return yield* conflict(input.address);
      }
      // Report the position at admission, including an old holder's last acknowledged
      // read if it committed between a takeover decision and the guarded join.
      const cursor = yield* start === undefined
        ? ledger.mailboxAt(input.address, admission.cut).pipe(
            Effect.map((state) => (state.status === "FOUND" ? state.position : undefined)),
            Effect.orElseSucceed(() => undefined)
          )
        : Effect.succeed(start.position);
      if (cursor === undefined)
        return yield* new LedgerError({
          message:
            "The join was recorded, but its mailbox position could not be established; call again as its holder.",
        });
      yield* touch(input.address);
      return {
        address: input.address,
        topics: presence.topics,
        associations: presence.associations ?? [],
        cursor,
        ...(input.runtime === "claude" && hasHook(session) ? { hooked: true as const } : {}),
        nextReadId: Bun.randomUUIDv7(),
      };
    }).pipe(
      permits.exclusive(input.address),
      permits.claiming(input.address),
      Effect.withSpan("Bus.join")
    );

  const leave = (address: string, session: string | undefined) =>
    Effect.gen(function* () {
      const read = yield* ledger.presenceAt();
      const current = yield* ownedIn(latestPresences(read.entries), address, session);
      const presence = new Presence({
        runtime: current.presence.runtime,
        status: "left",
        topics: [],
        ...optional("associations", current.presence.associations),
        ...optional("session", current.presence.session),
      });
      const message = yield* presenceMessage(address, presence, current);
      ownership.invalidateHolding(address);
      const admission = yield* ledger.admit(message, read.cut);
      if (admission.status === "UNKNOWN") return yield* unconfirmed("leave", address);
      if (admission.status === "REFUSED") {
        const now = yield* ledger.presenceAt(admission.cut.head);
        yield* ownedIn(latestPresences(now.entries), address, session);
        return yield* conflict(address);
      }
      yield* touch(address);
    }).pipe(permits.exclusive(address), permits.claiming(address), Effect.withSpan("Bus.leave"));

  /** Ownership observation deliberately bypasses owned, which records activity. */
  const ownedAddresses = Effect.fn("Mcp.ownedAddresses")(function* (
    session: string | undefined,
    runtime: Runtime
  ) {
    if (!validSession(session)) {
      return yield* new InvalidQuery({
        message: "Pass your runtime's own usable session id as session.",
      });
    }
    const joined = yield* peers;
    return {
      addresses: joined
        .filter((peer) => peer.presence.session === session && peer.presence.runtime === runtime)
        .map((peer) => peer.address)
        .sort(),
    };
  });

  return { join, leave, ownedAddresses };
}
