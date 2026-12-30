import { LedgerError } from "@agent-bus/protocol/errors";
import {
  HISTORY_DEADLINE,
  type Ledger,
  type MailboxEvidence,
  type Pin,
  type Route,
  type WakeScanInput,
} from "@agent-bus/store/contract";
import { expired } from "@agent-bus/store/observation";
import { Effect } from "effect";
import { pairedScan } from "../../../../model/policy";
import {
  closedThrough,
  MAILBOX_WINDOW,
  type MailboxReader,
} from "../../../../model/policy/mailbox-read.ts";
import { matchesRecipient, type Subscriber } from "../../../../model/policy/subscriptions";
import { canonicalSubject, scanWake } from "../../../../model/policy/wake-scan.ts";

export type WakeRoute = {
  readonly end: number;
  readonly message: Pick<Route["message"], "id" | "to" | "pierce">;
};

/** Project only after the complete scan has validated and matched the mail.
 * The proof key binds the subscription. Keep every unread ID and its original
 * end, even for muted routes. Standing and mutes are evaluated on each pass. */
export const wakeRoutes = (
  subscriber: Subscriber,
  entries: ReadonlyArray<Route>
): Array<WakeRoute> =>
  entries.map(({ end, message: { id, to, pierce } }) => ({
    end,
    message: {
      id,
      to: to.filter((recipient) => matchesRecipient(subscriber, recipient)),
      ...(pierce?.includes(subscriber.address) ? { pierce: [subscriber.address] } : {}),
    },
  }));

type Basis = {
  readonly subscriber: Subscriber;
  readonly cut: Pin;
  readonly position: number;
};
type Proof = {
  readonly basis: string;
  readonly head: number;
  readonly commit: string;
  /** Greatest typed subject in the complete windows we can skip. */
  readonly upper: string | undefined;
  readonly routes: Uint8Array<ArrayBuffer>;
  readonly packed: boolean;
  readonly bytes: number;
};

export const encodeProof = (routing: ReadonlyArray<WakeRoute>, budget: number) => {
  const parts: string[] = [];
  let bytes = 2;
  for (const entry of routing) {
    const part = JSON.stringify(entry);
    bytes += Buffer.byteLength(part, "utf8") + (parts.length === 0 ? 0 : 1);
    if (bytes > budget) return undefined;
    parts.push(part);
  }
  return new TextEncoder().encode(`[${parts.join(",")}]`);
};

// Pack only our own bounded encoding. Both cold admission and a single warm
// decode stay within the original limit, even for highly repetitive audiences.
const pack = (raw: Uint8Array<ArrayBuffer>) => {
  if (raw.byteLength >= 1024) {
    const compressed = Bun.deflateSync(raw, { level: 1 });
    if (compressed.byteLength < raw.byteLength) return { routes: compressed, packed: true };
  }
  return { routes: raw, packed: false };
};

const decode = ({ routes, packed }: Proof) =>
  JSON.parse(
    new TextDecoder().decode(packed ? Bun.inflateSync(routes) : routes)
  ) as Array<WakeRoute>;

/** One serving process, one explicitly unrestricted provider. The address lock serializes
 * updates for each inbox. Everything retained here is lost on restart. */
export const advancingWakeReader = (
  ledger: Pick<MailboxReader, "mailboxEvidenceAt" | "nativeCommitFor" | "remoteWakeScan">,
  advance: NonNullable<Ledger["Service"]["mailboxAdvanceAt"]>,
  matches: (cut: Pin, expected: string) => Effect.Effect<boolean>,
  budget: number
) => {
  const proofs = new Map<string, Proof>();
  let retained = 0;
  const forget = (address: string) => {
    const old = proofs.get(address);
    if (old === undefined) return;
    retained -= old.bytes;
    proofs.delete(address);
  };
  return ({ subscriber, cut, position }: Basis, key: string) =>
    Effect.gen(function* () {
      const { address } = subscriber;
      const commit = ledger.nativeCommitFor?.(cut);
      const basis = JSON.stringify([position, key]);
      const old = proofs.get(address);
      const prior = old?.basis === basis && commit !== undefined ? old : undefined;
      if (prior !== undefined && prior.head === cut.head && prior.commit === commit) {
        proofs.delete(address);
        proofs.set(address, prior);
        return decode(prior);
      }

      // Only complete original windows can be kept. A route before a new type in the
      // open window must still participate, even when it predates the previous head.
      let from = position;
      let prefix: Array<WakeRoute> | undefined;
      let prefixUpper = "";
      let evidence: MailboxEvidence | undefined;
      if (
        prior !== undefined &&
        prior.upper !== undefined &&
        prior.head - position >= MAILBOX_WINDOW &&
        cut.head > prior.head &&
        cut.head - prior.head <= MAILBOX_WINDOW &&
        (yield* matches({ incarnation: cut.incarnation, head: prior.head }, prior.commit))
      ) {
        // The ordinary scanner may issue no route query at all for an untyped edit.
        // Check every assertion and retraction, including those on another recipient's
        // subject. Any intersection with the old types rules out using this prefix.
        const closed = closedThrough(position, prior.head);
        const high = prior.upper;
        const result = yield* advance(closed, prior.head, cut, (subjects) =>
          subjects.every((s) => canonicalSubject(s) && s > high)
        );
        if (result._tag === "Reuse") {
          from = closed;
          evidence = result.evidence;
          prefix = decode(prior).filter((entry) => entry.end <= from);
          prefixUpper = high;
        }
      }
      const input: WakeScanInput = { from, cut, address, topics: subscriber.presence.topics };
      const remote = pairedScan(ledger, cut, from, commit);
      const scanned = yield* remote !== undefined
        ? remote.scan(input, remote.commit, basis)
        : scanWake(ledger, input, evidence);
      const current = wakeRoutes(subscriber, scanned.routes);
      const routing = prefix === undefined ? current : prefix.concat(current);
      const upper =
        scanned.upper !== undefined && prefixUpper > scanned.upper ? prefixUpper : scanned.upper;
      if (commit !== undefined) {
        const overhead = Buffer.byteLength(
          JSON.stringify([address, basis, cut.head, commit, upper])
        );
        const raw = encodeProof(routing, budget - overhead);
        if (!(yield* matches(cut, commit))) {
          return yield* new LedgerError({
            message: "The native commit changed or could not be confirmed. Nothing was delivered.",
          });
        }
        let retention = "too_large";
        // No yield between accounting and replacement, including concurrent inboxes.
        forget(address);
        if (raw !== undefined && raw.byteLength + overhead <= budget) {
          const { routes, packed } = pack(raw);
          const bytes = routes.byteLength + overhead;
          // An ordered sweep just over capacity would otherwise evict every
          // next inbox before its turn. Only other cuts give way under pressure.
          if (retained + bytes > budget) {
            for (const [other, proof] of proofs) {
              if (proof.commit === commit && proof.head === cut.head) continue;
              forget(other);
              if (retained + bytes <= budget) break;
            }
          }
          if (retained + bytes <= budget) {
            proofs.set(address, { basis, head: cut.head, commit, upper, routes, packed, bytes });
            retained += bytes;
            retention = upper === undefined ? "exact_cut" : "prefix";
          } else {
            retention = "capacity";
          }
        }
        if (remote !== undefined)
          yield* Effect.annotateCurrentSpan("mailbox.peer_proof", retention);
      } else {
        forget(address);
      }
      return routing;
    }).pipe(
      Effect.timeoutOrElse({
        duration: HISTORY_DEADLINE,
        orElse: () => expired("wake"),
      })
    );
};
