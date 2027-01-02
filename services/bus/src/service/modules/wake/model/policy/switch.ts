import {
  type CodexConnections,
  CodexError,
  type DesktopWakes,
  type HomeActivity,
  type HomeAdmission,
  type HomeControl,
  SWITCH_PROOF_BYTES,
  type SwitchStore,
} from "@agent-bus/native/contract";
import {
  clear,
  counters,
  data,
  inputDigest,
  marker,
  matchesAdd,
  nonce,
  recoverable,
  reservations,
  scopeKey,
  validSubmissions,
  validToken,
} from "@agent-bus/protocol/home-journal";
import {
  DesktopId,
  decodeDesktopRoutes,
  decodeHomeEnrollment,
  EnrolledHome,
  SwitchRequest as request,
} from "@agent-bus/protocol/switch";
import { Effect, Schema, Semaphore } from "effect";
import type { CodexHome, CodexInventory, Holds } from "./codex";
import { homeId, RecoveryRefused } from "./recovery";

import { recoveryCase, settle } from "./settlement";

const key = {
  instanceId: EnrolledHome.fields.instanceId,
  oldGenerationId: homeId,
  attemptId: homeId,
};
const release = { receipt: homeId, replacementGenerationId: homeId };
const verification = Schema.Struct({
  ...key,
  ...release,
  version: Schema.Literal(1),
  installation: Schema.String,
  home: Schema.String,
  completed: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        threadId: Schema.String,
        clientUserMessageId: Schema.String,
        queueId: Schema.String,
        input: Schema.String,
        turnId: Schema.String,
        itemId: Schema.String,
        completedAt: Schema.Number,
      })
    )
  ),
});
// Bound the entire proof before a hold can authorize independent exchange.
// Native identifiers use a restricted ASCII alphabet and have a fixed maximum length.
const maxOutstanding = 256;
const strict = { onExcessProperty: "error" } as const;
const sameData = Schema.toEquivalence(data);
const sameMarker = Schema.toEquivalence(marker);
const legacy = Schema.Struct({ ...data.fields, active: Schema.Boolean, unanswered: counters });
type State = typeof data.Type & typeof marker.Type;
type Row = State["submissions"][number];
type Home = typeof EnrolledHome.Type;
type Mode = "switch" | "desktop";
const invalid = (): never => {
  throw new RecoveryRefused();
};
const fresh = (): State => ({
  active: false,
  unanswered: clear,
  revision: nonce(),
  comparisons: 0,
  cohortId: null,
  hazard: null,
  history: [],
  submissions: [],
});
const unsettled = (r: Row) =>
  r.disposition === "reserved" || r.disposition === "pending" || r.disposition === "missing";
const unanswered = (s: State) =>
  s.comparisons !== 0 ||
  Object.values(s.unanswered).some((n) => n !== 0) ||
  s.submissions.some((r) => r.disposition === "reserved");
const latest = (s: State) => s.history.at(-1);
const generation = (home: Home, s: State) =>
  latest(s)?.replacementGenerationId ?? latest(s)?.oldGenerationId ?? home.oldGenerationId;
const fenced = (s: State) => !!latest(s) && !latest(s)?.replacementGenerationId;
function inventory(s: State) {
  const pending = s.submissions.filter((r) => r.disposition === "pending").length;
  const missing = s.submissions.filter((r) => r.disposition === "missing").length;
  return {
    acceptedPending: pending,
    unknownAdds: s.submissions.filter((r) => r.disposition === "reserved").length,
    activeExecution: pending || missing || s.active || unanswered(s) ? null : 0,
    unknownExecution: missing,
    unprovenRoutes: s.active || unanswered(s) ? null : 0,
  };
}

function restore(home: Home, bytes: string, scope: string | undefined, mode: Mode) {
  const s: State =
    scope === undefined
      ? { ...fresh(), ...Schema.decodeUnknownSync(Schema.fromJsonString(legacy), strict)(bytes) }
      : {
          ...Schema.decodeUnknownSync(Schema.fromJsonString(data), strict)(bytes),
          ...Schema.decodeUnknownSync(Schema.fromJsonString(marker), strict)(scope),
        };
  let expected: string | undefined = home.oldGenerationId;
  const used = new Set<string>();
  for (const item of s.history) {
    if (item.oldGenerationId !== expected || used.has(item.oldGenerationId)) invalid();
    used.add(item.oldGenerationId);
    expected = item.replacementGenerationId;
    if (expected && (!item.receipt || used.has(expected))) invalid();
  }
  if (!validSubmissions(s.submissions, mode === "desktop" && scope !== undefined)) invalid();
  if (fenced(s) && latest(s)?.receipt && (s.active || unanswered(s))) invalid();
  return s;
}

/** A crash while a native scope is open leaves the durable marker set. Only the same
 * live generation may record its finalizer. A new empty provider has no such evidence. */
function resident(store: SwitchStore, home: Home, initial: State, split: boolean, mode: Mode) {
  let s = initial;
  let failed = false;
  let local = false;
  const valid = () => !failed && store.current(home.home);
  const save = (change: Partial<State>, authorized?: () => boolean) => {
    const next = { ...s, ...change, revision: nonce() };
    const { history, submissions, ...scope } = next;
    const changes = new Map([[scopeKey(home.instanceId), JSON.stringify(scope)]]);
    if (!split || submissions !== s.submissions || history !== s.history)
      changes.set(home.instanceId, JSON.stringify({ history, submissions }));
    try {
      if (!valid()) invalid();
      store.commit(changes, authorized);
      split = true;
      s = next;
    } catch (error) {
      failed = true;
      throw error;
    }
  };
  // Only a completed local finalizer can leave this narrow marker. In particular,
  // neither an active predecessor nor an uncertain add is a helper-only interruption.
  const recoverHelper = Effect.fnUntraced(function* (
    desktops: DesktopWakes,
    admission: HomeAdmission,
    exclusions: string,
    sessions: ReadonlyMap<string, unknown>,
    replace: () => void
  ) {
    const before = s;
    if (
      mode !== "desktop" ||
      !desktops.inspection ||
      !split ||
      local ||
      before.active ||
      before.history.length ||
      !before.unanswered.helpers ||
      !recoverable(before, []) ||
      before.submissions.some((r) => r.disposition === "reserved" || !sessions.has(r.threadId))
    )
      return false;
    // A transient current() refusal alone must never retire a healthy gate.
    yield* admission.close;
    const current = () =>
      s === before &&
      !local &&
      admission.isDrained() &&
      !admission.lostEvidence() &&
      desktops.current() &&
      valid() &&
      store.dispatchAddresses?.().length === 0;
    const fd = yield* store.exclusive;
    const guard = yield* desktops.inspection(home.instanceId, home.home, fd, current);
    const authorized = () => current() && guard.current();
    // Compare the persisted generation and evidence with the resident copy before
    // writing. SQLite rechecks both lifetimes after the write, before commit.
    if (!authorized()) return false;
    const saved = journalEntries(store);
    const key = scopeKey(home.instanceId);
    const scope = saved.get(key);
    const bytes = saved.get(home.instanceId);
    if (!scope || !bytes || saved.get("@desktops") !== exclusions) return false;
    const persisted = restore(home, bytes, scope, mode);
    if (!sameMarker(before, persisted) || !sameData(before, persisted)) return false;
    const next = { ...persisted, unanswered: clear, cohortId: null, revision: nonce() };
    const { history, submissions, ...markerOnly } = next;
    // A contested lease rolls this one write back. Leave the old gate closed
    // and its evidence intact so a later sweep can try again.
    store.commit(new Map([[key, JSON.stringify(markerOnly)]]), authorized);
    s = next;
    replace();
    return true;
  }, Effect.scoped);
  const activity = (): HomeActivity => {
    const bound = generation(home, s);
    const current = () =>
      valid() &&
      bound === generation(home, s) &&
      (local || !s.active) &&
      (local || !unanswered(s)) &&
      !fenced(s) &&
      !Object.values(s.unanswered).some((n) => n !== 0);
    const update = (
      threadId: string,
      id: string | undefined,
      change: (r: Row) => Row | undefined
    ) => {
      if (!local || bound !== generation(home, s)) invalid();
      const row =
        s.submissions.find(
          (r) =>
            r.threadId === threadId && r.clientUserMessageId === id && r.disposition === "reserved"
        ) ?? invalid();
      const changed = change(row);
      save({
        submissions: s.submissions.flatMap((r) => (r !== row ? [r] : changed ? [changed] : [])),
      });
    };
    return {
      current,
      shared: store.shared,
      verifyHelper: store.verifyHelper,
      beginCompare: () => {
        if (!local || !current()) invalid();
        save({ comparisons: s.comparisons + 1 });
      },
      endCompare: () => {
        if (!local || bound !== generation(home, s) || !s.comparisons) invalid();
        save({ comparisons: s.comparisons - 1 });
      },
      hazard: (kind) => {
        if (!local || bound !== generation(home, s)) invalid();
        if (!s.hazard || kind === "conflict") save({ hazard: kind });
      },
      enter: () => {
        if (!current() || s.active) return false;
        save({ active: true, cohortId: nonce(), hazard: null });
        local = true;
        return true;
      },
      leave: (effects) => {
        if (!local || bound !== generation(home, s)) invalid();
        save({
          active: false,
          unanswered: effects,
          hazard: Object.values(effects).some((n) => n !== 0) ? s.hazard : null,
        });
        local = false;
      },
      reserve: (threadId, clientUserMessageId, text, marks) => {
        if (
          !local ||
          !current() ||
          !validToken(threadId) ||
          !validToken(clientUserMessageId) ||
          s.submissions.filter(unsettled).length >= maxOutstanding ||
          !marks?.length ||
          marks.some((mark) => !/^[a-f0-9]{64}$/.test(mark)) ||
          s.submissions.some(
            (r) =>
              r.clientUserMessageId === clientUserMessageId || r.queueId === clientUserMessageId
          ) ||
          s.submissions.some((r) => r.threadId === threadId && unsettled(r))
        )
          return false;
        const used = new Set(s.submissions.flatMap((r) => r.wake ?? []));
        const [first, ...rest] = [...new Set(marks)].filter((m) => !used.has(m));
        if (!first) return false;
        save({
          submissions: [
            ...s.submissions,
            {
              threadId,
              clientUserMessageId,
              input: inputDigest(text),
              wake: [first, ...rest],
              queueId: null,
              execution: null,
              disposition: "reserved",
            },
          ],
        });
        return true;
      },
      refused: (threadId, id) => update(threadId, id, () => undefined),
      accepted: (threadId, item) =>
        update(threadId, item.clientUserMessageId, (r) => {
          if (
            !matchesAdd(r, item) ||
            s.submissions.some(
              (other) =>
                other.queueId === item.id ||
                other.clientUserMessageId === item.id ||
                other.wake?.includes(item.id)
            )
          )
            return invalid();
          return { ...r, queueId: item.id, disposition: "pending" };
        }),
      listed: (threadId, items) => {
        if (!local || bound !== generation(home, s)) invalid();
        const rows = s.submissions.map((r) => {
          if (r.threadId !== threadId || r.disposition === "reserved") return r;
          const matches = items.filter(
            (i) => i.id === r.queueId || i.clientUserMessageId === r.clientUserMessageId
          );
          const item = matches[0];
          if (matches.length > 1 || (item && (!matchesAdd(r, item) || !unsettled(r)))) invalid();
          if (item && r.disposition === "missing") {
            if (r.execution) invalid();
            return { ...r, disposition: "pending" as const };
          }
          if (!item && r.disposition === "pending")
            return { ...r, disposition: "missing" as const };
          return r;
        });
        if (rows.some((r, i) => s.submissions[i] !== r)) save({ submissions: rows });
      },
      covered: (marks) => {
        const spent = new Set(s.submissions.flatMap((r) => r.wake ?? []));
        return marks.length > 0 && marks.every((mark) => spent.has(mark));
      },
      missingClient: (threadId) =>
        s.submissions.find((r) => r.threadId === threadId && r.disposition === "missing")
          ?.clientUserMessageId,
      needsHistory: (threadId) =>
        current() &&
        s.submissions.some((r) => r.threadId === threadId && r.disposition === "missing"),
      observed: (threadId, turns) => {
        if (!local || bound !== generation(home, s)) invalid();
        // A read-only helper may see an interrupted projection while a turn is live.
        // Only positive, unambiguous terminal evidence settles a vanished queue row.
        const row = s.submissions.find(
          (r) => r.threadId === threadId && r.disposition === "missing"
        );
        if (!row) return;
        const hits = turns.flatMap((turn) =>
          turn.users
            .filter((user) => user.clientId === row.clientUserMessageId)
            .map((user) => ({ turn, user }))
        );
        const match = hits[0];
        if (!match) return;
        const { user, turn } = match;
        if (
          hits.length !== 1 ||
          !user.plainText ||
          inputDigest(user.text) !== row.input ||
          !validToken(user.itemId) ||
          !validToken(turn.turnId) ||
          turns.some((other) => other !== turn && other.turnId === turn.turnId) ||
          s.submissions.some(
            (other) =>
              other !== row &&
              other.threadId === threadId &&
              other.execution?.turnId === turn.turnId
          ) ||
          (row.execution && row.execution.turnId !== turn.turnId)
        )
          invalid();
        const completed = turn.status === "completed";
        // A stopped Desktop turn spent the nudge, even if it never read the mail.
        // A projected interruption without a terminal time may still be live.
        const consumed =
          mode === "desktop" && (turn.status === "interrupted" || turn.status === "failed");
        if (completed || consumed) {
          if (!turn.completedAt || !Number.isSafeInteger(turn.completedAt) || turn.completedAt < 0)
            return;
        } else if (turn.status !== "inProgress" || turn.completedAt !== null || row.execution)
          return;
        save({
          submissions: s.submissions.map((r) =>
            r !== row
              ? r
              : {
                  ...r,
                  disposition: completed ? "completed" : consumed ? "consumed" : "missing",
                  execution: { turnId: turn.turnId, itemId: user.itemId, completed },
                }
          ),
        });
      },
      removed: (threadId, id) => {
        if (!local || bound !== generation(home, s)) invalid();
        save({
          submissions: s.submissions.map((r) =>
            r.threadId === threadId && r.queueId === id && r.disposition === "pending"
              ? { ...r, disposition: "removed" }
              : r
          ),
        });
      },
    };
  };
  const decide = (
    input: typeof request.Type,
    connection: CodexConnections | undefined,
    rotate: () => void
  ) =>
    Effect.gen(function* () {
      const { attemptId, oldGenerationId } = input;
      const k = { instanceId: home.instanceId, oldGenerationId, attemptId };
      const unknown = { ...k, phase: "unknown" };
      if (!valid()) return unknown;
      const old = s.history.find((h) => h.oldGenerationId === oldGenerationId);
      if (old && old.attemptId !== attemptId) return unknown;
      if (old?.replacementGenerationId) {
        if (input.action !== "status") return unknown;
        return { ...k, phase: "released", replacementGenerationId: old.replacementGenerationId };
      }
      if (oldGenerationId !== generation(home, s) || (!old && input.action !== "hold"))
        return unknown;
      const evidence = input.action === "hold" ? input.settlement : undefined;
      if (input.action === "hold") {
        if (evidence && !old) return unknown;
        if (!old) save({ history: [...s.history, { oldGenerationId, attemptId }] });
        if (connection?.admission) yield* connection.admission.close;
      }
      const report = () => ({ ...k, inventory: inventory(s), unanswered: s.unanswered });
      const unresolved = { ...report(), phase: "unknown" };
      if (!valid() || (connection && !connection.admission)) return unresolved;
      if (connection?.admission && !connection.admission.isDrained())
        return { ...report(), phase: "draining" };
      if (connection?.admission?.lostEvidence()) return unresolved;
      if (local) return { ...report(), phase: "draining" };

      // Both the ordinary drain and a guarded retirement use the same receipt,
      // bound and atomic transition. No cleared marker is visible without it.
      const before = s.history.slice(0, -1);
      const held = (rows: State["submissions"], authorized?: () => boolean) => {
        const receipt = old?.receipt ?? Bun.randomUUIDv7();
        const pending = rows
          .filter(unsettled)
          .map(({ threadId, clientUserMessageId, queueId, input }) => ({
            threadId,
            clientUserMessageId,
            queueId,
            input,
          }));
        const longest = "a".repeat(256);
        const worstCase = {
          version: 1,
          installation: store.installation,
          home: home.home,
          ...k,
          receipt,
          replacementGenerationId: "a".repeat(64),
          completed: pending.map((row) => ({
            ...row,
            turnId: longest,
            itemId: longest,
            completedAt: Number.MAX_SAFE_INTEGER,
          })),
        };
        if (
          pending.length > maxOutstanding ||
          Buffer.byteLength(JSON.stringify(worstCase)) > SWITCH_PROOF_BYTES
        )
          return unresolved;
        if (!old?.receipt)
          save(
            {
              history: [...before, { oldGenerationId, attemptId, receipt }],
              submissions: rows,
              active: false,
              unanswered: clear,
              cohortId: null,
              hazard: null,
            },
            authorized
          );
        return { ...report(), phase: "held", receipt, pending };
      };

      if (s.active || unanswered(s)) {
        if (!connection?.admission || old?.receipt || input.action === "release") return unresolved;
        const binding = { ...k, installation: store.installation, home: home.home };
        const reserved = s.submissions.filter((r) => r.disposition === "reserved");
        const recoverable = recoveryCase(binding, s, reserved);
        if (!recoverable) return unresolved;
        const answer = { ...unresolved, ...recoverable };
        if (
          !evidence ||
          evidence.caseId !== recoverable.caseId ||
          evidence.cohortId !== recoverable.cohortId
        )
          return answer;
        const revision = s.revision;
        const current = () =>
          valid() &&
          s.revision === revision &&
          fenced(s) &&
          latest(s)?.attemptId === attemptId &&
          connection.admission?.isDrained() === true &&
          !connection.admission.lostEvidence();
        const row = reserved[0];
        const outcome = yield* settle(
          store,
          connection,
          { ...binding, ...evidence },
          row,
          s.submissions,
          current,
          (queueId, authorized) => {
            const rows =
              row && queueId
                ? s.submissions.map((r) =>
                    r === row ? { ...r, disposition: "pending" as const, queueId } : r
                  )
                : s.submissions;
            if (rows.some((r) => r.disposition === "reserved")) return answer;
            return held(rows, authorized);
          }
        ).pipe(Effect.result);
        if (outcome._tag === "Success" && outcome.success) return outcome.success;
        return valid() ? answer : unknown;
      }
      if (input.action !== "release") {
        if (evidence) return unknown;
        if (!old?.receipt && input.action === "status") return { ...report(), phase: "draining" };
        return held(s.submissions);
      }
      const { replacementGenerationId, receipt } = input;
      if (
        !old?.receipt ||
        old.receipt !== receipt ||
        s.history.some((h) => h.oldGenerationId === replacementGenerationId)
      )
        return unknown;
      const proof = Schema.decodeUnknownSync(
        verification,
        strict
      )(store.verified(home.instanceId, oldGenerationId));
      if (
        proof.installation !== store.installation ||
        proof.home !== home.home ||
        proof.instanceId !== home.instanceId ||
        proof.oldGenerationId !== oldGenerationId ||
        proof.replacementGenerationId !== replacementGenerationId ||
        proof.attemptId !== attemptId ||
        proof.receipt !== receipt
      )
        return unknown;
      const rows = [...s.submissions];
      for (const fact of proof.completed ?? []) {
        const i = rows.findIndex(
          (r) =>
            unsettled(r) &&
            r.threadId === fact.threadId &&
            r.clientUserMessageId === fact.clientUserMessageId &&
            r.queueId === fact.queueId &&
            r.input === fact.input
        );
        const row = rows[i];
        if (
          !row ||
          (row.execution && row.execution.turnId !== fact.turnId) ||
          !validToken(fact.itemId) ||
          !validToken(fact.turnId) ||
          !Number.isSafeInteger(fact.completedAt) ||
          fact.completedAt <= 0 ||
          rows.some(
            (r) => r !== row && r.threadId === fact.threadId && r.execution?.turnId === fact.turnId
          )
        )
          return unknown;
        rows[i] = {
          ...row,
          disposition: "completed",
          execution: { turnId: fact.turnId, itemId: fact.itemId, completed: true },
        };
      }
      if (rows.some(unsettled)) return unknown;
      save({ history: [...before, { ...old, replacementGenerationId }], submissions: rows });
      rotate();
      return { ...k, phase: "released", replacementGenerationId };
    });
  return {
    home,
    generation: () => generation(home, s),
    recoverHelper,
    activity,
    decide,
    serial: Semaphore.makeUnsafe(1),
  };
}

const closed = Effect.fail(
  new CodexError({ method: "admission", message: "Codex enrollment unavailable" })
);
const disabledHome: CodexConnections = {
  openQueue: closed,
  daemon: { borrow: () => closed },
};

function journalEntries(store: SwitchStore) {
  return new Map(store.read().map(({ key, value }) => [key, value]));
}

function residentHomes(store: SwitchStore, mode: Mode, saved = journalEntries(store)) {
  const seed = decodeHomeEnrollment({
    installation: store.installation,
    enrollment: store.enrollment,
    currentHome: (home) => store.current(home),
  });
  if (typeof seed === "string") return invalid();
  const homes = new Map<string, ReturnType<typeof resident>>();
  for (const home of seed) {
    const bytes = saved.get(home.instanceId);
    const key = scopeKey(home.instanceId);
    const scope = saved.get(key);
    if (scope !== undefined && bytes === undefined) invalid();
    const slot = resident(
      store,
      home,
      bytes === undefined ? fresh() : restore(home, bytes, scope, mode),
      scope !== undefined,
      mode
    );
    saved.delete(home.instanceId);
    saved.delete(key);
    for (const name of [home.instanceId, ...home.aliases]) homes.set(name, slot);
  }
  if (saved.size) return invalid();
  return homes;
}

/** A selector never grants a route. Only the already installed default connection is attached. */
export function residentSwitch(store: SwitchStore) {
  const homes = residentHomes(store, "switch");
  const primary = [...homes.values()].find((h) => h.home.home === store.defaultHome);
  if (!primary) return invalid();
  let connect: Parameters<HomeControl["attach"]>[0] | undefined;
  let native = disabledHome;
  const rotate = () => {
    if (!connect) return invalid();
    native = { ...connect(primary.activity()), enrolled: true };
  };
  const control: HomeControl = {
    attach: (factory) => {
      if (connect) invalid();
      connect = factory;
      rotate();
    },
    current: () => native,
  };
  const handle = (raw: unknown) =>
    Effect.suspend(() => {
      const parsed = Schema.decodeUnknownOption(request, strict)(raw);
      if (parsed._tag === "None") return Effect.succeed({ phase: "unknown" });
      const input = parsed.value;
      const slot = homes.get(input.instanceId);
      const unknown = {
        instanceId: slot?.home.instanceId ?? input.instanceId,
        oldGenerationId: input.oldGenerationId,
        attemptId: input.attemptId,
        phase: "unknown",
      };
      if (!slot || !connect) return Effect.succeed(unknown);
      const decision = Effect.suspend(() =>
        slot.decide(
          input,
          slot === primary ? native : undefined,
          slot === primary ? rotate : () => {}
        )
      ).pipe(
        Effect.catchCause(() => Effect.succeed(unknown)),
        Effect.uninterruptible
      );
      return input.action === "status" ? decision : slot.serial.withPermit(decision);
    });
  return { control, handle };
}

type FixedInventory = CodexInventory & {
  readonly recoverHelpers: (holds: Holds) => Effect.Effect<void>;
};

/** Fixed desktops share the enrolled journal, never the switch handler or a borrower.
 * Keep grant identity stable across checks, including the one at the native write. */
export function desktopInventory(
  desktops: DesktopWakes | "disabled",
  installation: string
): () => FixedInventory | undefined {
  if (desktops === "disabled") return () => undefined;
  try {
    const { store } = desktops;
    if (installation !== store.installation || !desktops.current()) return invalid();
    const saved = journalEntries(store);
    const previous = saved.get("@desktops");
    saved.delete("@desktops");
    const slots = residentHomes(store, "desktop", saved);
    const checked = decodeDesktopRoutes(desktops.routes, installation, (instanceId) => {
      const slot = slots.get(instanceId);
      return slot?.home.instanceId === instanceId ? slot.generation() : undefined;
    });
    if (typeof checked === "string") return invalid();
    const { addresses, sessions } = checked;
    const homes = new Map<string, CodexHome | "held">();
    for (const session of sessions) homes.set(session, "held");
    // Withdrawal ends the grant. It must never turn a Desktop into a daemon
    // target, even if it never got mail. Remember only these two exclusions,
    // not the old grants. The current file alone can authorize a new route.
    if (previous !== undefined) {
      const prior = Schema.decodeUnknownSync(reservations, strict)(previous);
      for (const address of prior.addresses) addresses.add(address);
      for (const session of prior.sessions) if (!homes.has(session)) homes.set(session, "held");
    }
    const next = JSON.stringify({
      addresses: [...addresses].sort(),
      sessions: [...homes.keys()].sort(),
    });
    if (previous !== next) store.commit(new Map([["@desktops", next]]), desktops.current);

    // Do not attach any queue until the entire snapshot is known to be unambiguous.
    type Desktop = Extract<CodexHome, { kind: "desktop" }>;
    const used = new Map<string, Desktop>();
    const connect = (instanceId: string): Desktop => {
      const slot = slots.get(instanceId) ?? invalid();
      return {
        kind: "desktop",
        native: desktops.connect(instanceId, slot.home.home, slot.activity()),
      };
    };
    const assignments = checked.assignments.map(({ instanceId, binding, joinId }) => {
      let home = used.get(instanceId);
      if (!home) {
        home = connect(instanceId);
        used.set(instanceId, home);
      }
      homes.set(binding.session, home);
      return { home, binding, joinId };
    });
    const primary = [...slots.values()].find((slot) => slot.home.home === store.defaultHome);
    const ordinary = desktops.ordinary(primary?.home.instanceId);
    const warned = new Set<string>();
    const recoverHelpers = Effect.fnUntraced(function* (holds: Holds) {
      for (const [instance, home] of used) {
        const admission = home.native.admission;
        if (!admission.isClosed()) {
          warned.delete(instance);
          continue;
        }
        const slot = slots.get(instance) ?? invalid();
        const recovered = yield* slot
          .recoverHelper(desktops, admission, next, homes, () => {
            const fresh = connect(instance);
            used.set(instance, fresh);
            for (const [index, grant] of assignments.entries()) {
              if (grant.home !== home) continue;
              assignments[index] = { ...grant, home: fresh };
              homes.set(grant.binding.session, fresh);
            }
            // Same grant and journal. Only the retired admission identity changes.
            for (const [address, hold] of holds)
              if (hold.home === admission)
                holds.set(address, { ...hold, home: fresh.native.admission });
          })
          .pipe(Effect.catchCause(() => Effect.succeed(false)));
        if (recovered) {
          warned.delete(instance);
          yield* Effect.logInfo(`Codex Desktop helper recovery completed for ${instance}`);
        } else if (!warned.has(instance)) {
          warned.add(instance);
          yield* Effect.logWarning(`Codex Desktop admission remains closed for ${instance}`);
        }
      }
    });
    const view: FixedInventory = {
      recoverHelpers,
      homes,
      assignments,
      ordinary: { home: { kind: "default", native: ordinary }, reservedAddresses: addresses },
    };
    return () => (desktops.current() ? view : undefined);
  } catch {
    // A malformed snapshot cannot tell us which originals need protection.
    return () => undefined;
  }
}
