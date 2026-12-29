import {
  type CodexConnections,
  CodexError,
  type HomeActivity,
  type HomeControl,
  SWITCH_PROOF_BYTES,
  type SwitchStore,
} from "@agent-bus/native/contract";
import { SwitchRequest as request } from "@agent-bus/protocol/switch";
import { Effect, Schema, Semaphore } from "effect";
import { inputDigest, matchesAdd, submission, validToken } from "./inventory";
import { homeId, RecoveryRefused } from "./recovery";

const selector = Schema.String.check(Schema.isPattern(/^(?!(?:local|all)$)[a-z][a-z0-9_-]{0,31}$/));
const enrolled = Schema.Struct({
  instanceId: selector,
  home: Schema.NonEmptyString,
  oldGenerationId: homeId,
  aliases: Schema.Array(selector),
});
const enrollment = Schema.Struct({
  version: Schema.Literal(1),
  installation: Schema.String,
  homes: Schema.NonEmptyArray(enrolled),
});
const key = { instanceId: selector, oldGenerationId: homeId, attemptId: homeId };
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
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const state = Schema.Struct({
  active: Schema.Boolean,
  unanswered: Schema.Struct({ adds: count, removals: count, resumes: count, helpers: count }),
  history: Schema.Array(
    Schema.Struct({
      oldGenerationId: homeId,
      attemptId: homeId,
      receipt: Schema.optionalKey(homeId),
      replacementGenerationId: Schema.optionalKey(homeId),
    })
  ),
  submissions: Schema.Array(
    Schema.Struct({
      ...submission.fields,
      disposition: Schema.Literals(["reserved", "pending", "missing", "removed", "completed"]),
    })
  ),
});
const strict = { onExcessProperty: "error" } as const;
type State = typeof state.Type;
type Row = State["submissions"][number];
type Home = typeof enrolled.Type;
const invalid = (): never => {
  throw new RecoveryRefused();
};
const fresh = (): State => ({
  active: false,
  unanswered: { adds: 0, removals: 0, resumes: 0, helpers: 0 },
  history: [],
  submissions: [],
});
const unsettled = (r: Row) => r.disposition !== "removed" && r.disposition !== "completed";
const unanswered = (s: State) =>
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

function restore(home: Home, bytes: string) {
  const s = Schema.decodeUnknownSync(Schema.fromJsonString(state), strict)(bytes);
  let expected: string | undefined = home.oldGenerationId;
  const used = new Set<string>();
  for (const item of s.history) {
    if (item.oldGenerationId !== expected || used.has(item.oldGenerationId)) invalid();
    used.add(item.oldGenerationId);
    expected = item.replacementGenerationId;
    if (expected && (!item.receipt || used.has(expected))) invalid();
  }
  const ids = new Set<string>();
  for (const r of s.submissions) {
    if (
      (r.queueId === null) !== (r.disposition === "reserved") ||
      (r.execution?.completed === true) !== (r.disposition === "completed") ||
      (r.execution && !r.execution.completed && r.disposition !== "missing") ||
      !r.wake?.length
    )
      return invalid();
    for (const id of [r.clientUserMessageId, r.queueId, ...r.wake]) {
      if (id === null) continue;
      if (ids.has(id)) invalid();
      ids.add(id);
    }
  }
  if (fenced(s) && latest(s)?.receipt && (s.active || unanswered(s))) invalid();
  return s;
}

/** A crash while a native scope is open leaves the durable marker set. Only the same
 * live generation may record its finalizer. A new empty provider has no such evidence. */
function resident(store: SwitchStore, home: Home, initial: State) {
  let s = initial;
  let failed = false;
  let local = false;
  const priorActive = initial.active;
  const valid = () => !failed && store.current(home.home);
  const save = (change: Partial<State>) => {
    const next = { ...s, ...change };
    try {
      if (!valid()) invalid();
      store.commit(home.instanceId, JSON.stringify(next));
      s = next;
    } catch (error) {
      failed = true;
      throw error;
    }
  };
  const activity = (): HomeActivity => {
    const bound = generation(home, s);
    const current = () =>
      valid() &&
      bound === generation(home, s) &&
      !priorActive &&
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
      enter: () => {
        if (!current() || s.active) return false;
        save({ active: true });
        local = true;
        return true;
      },
      leave: (effects) => {
        if (!local || bound !== generation(home, s)) invalid();
        save({ active: false, unanswered: effects });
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
          if (!matchesAdd(r, item) || s.submissions.some((other) => other.queueId === item.id))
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
        if (!completed && turn.status !== "inProgress") return;
        if (
          completed
            ? !turn.completedAt || !Number.isSafeInteger(turn.completedAt) || turn.completedAt < 0
            : turn.completedAt !== null
        )
          return;
        if (!completed && row.execution) return;
        save({
          submissions: s.submissions.map((r) =>
            r !== row
              ? r
              : {
                  ...r,
                  disposition: completed ? "completed" : "missing",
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
      if (input.action === "hold") {
        if (!old) save({ history: [...s.history, { oldGenerationId, attemptId }] });
        if (connection?.admission) yield* connection.admission.close;
      }
      const report = { ...k, inventory: inventory(s), unanswered: s.unanswered };
      if (!valid() || priorActive || (connection && !connection.admission))
        return { ...report, phase: "unknown" };
      // An observation failure retires the gate without clearing the durable marker.
      // Once the last scope exits, waiting longer cannot recover that evidence.
      if (connection?.admission?.isDrained() && connection.admission.lostEvidence())
        return { ...report, phase: "unknown" };
      if (s.active || local || (connection && !connection.admission?.isDrained()))
        return { ...report, phase: "draining" };
      if (unanswered(s)) return { ...report, phase: "unknown" };
      const before = s.history.slice(0, -1);
      if (input.action !== "release") {
        if (!old?.receipt && input.action === "status") return { ...report, phase: "draining" };
        const receipt = old?.receipt ?? Bun.randomUUIDv7();
        const pending = s.submissions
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
          return { ...report, phase: "unknown" };
        if (!old?.receipt) save({ history: [...before, { oldGenerationId, attemptId, receipt }] });
        return { ...report, phase: "held", receipt, pending };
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
  return { home, activity, decide };
}

const closed = Effect.fail(
  new CodexError({ method: "admission", message: "Codex enrollment unavailable" })
);
const disabledHome: CodexConnections = {
  openQueue: closed,
  daemon: { borrow: () => closed },
};

/** A selector never grants a route. Only the already installed default connection is attached. */
export function residentSwitch(store: SwitchStore) {
  const seed = Schema.decodeUnknownSync(enrollment, strict)(store.enrollment);
  if (seed.installation !== store.installation) invalid();
  const saved = new Map(store.read().map(({ key, value }) => [key, value]));
  const homes = new Map<string, ReturnType<typeof resident>>();
  const paths = new Set<string>();
  for (const home of seed.homes) {
    if (paths.has(home.home) || !store.current(home.home)) invalid();
    paths.add(home.home);
    const bytes = saved.get(home.instanceId);
    const slot = resident(store, home, bytes === undefined ? fresh() : restore(home, bytes));
    saved.delete(home.instanceId);
    for (const name of [home.instanceId, ...home.aliases]) {
      if (homes.has(name)) invalid();
      homes.set(name, slot);
    }
  }
  const primary = [...homes.values()].find((h) => h.home.home === store.defaultHome);
  if (!primary || saved.size) return invalid();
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
  const serial = Semaphore.makeUnsafe(1);
  const handle = (raw: unknown) =>
    serial.withPermit(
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
        return slot
          .decide(
            input,
            slot === primary ? native : undefined,
            slot === primary ? rotate : () => {}
          )
          .pipe(
            Effect.catchCause(() => Effect.succeed(unknown)),
            Effect.uninterruptible
          );
      })
    );
  return { control, handle };
}
