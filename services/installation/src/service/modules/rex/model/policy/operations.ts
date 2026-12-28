import {
  existingServeBinding,
  noServingBinding,
  sameServeBinding,
} from "@agent-bus/installation-files/contract";
import { verifyServingLedger } from "@agent-bus/store/binding";
import { Effect } from "effect";
import type { Context } from "../../../../base";
import {
  type Key,
  normalizeTopic,
  type Pair,
  refused,
  validOperation,
  validSession,
} from "../../../../model/policy";
import type { Enrollment, Link, RexDirectory } from "../../../../model/ports";

type Deps = Omit<Context["deps"], "database"> & { readonly links: RexDirectory };

const selected = ({ files, history }: Deps) =>
  Effect.gen(function* () {
    const input = yield* history.selected;
    const binding = yield* existingServeBinding(files, input);
    if (!binding) return yield* noServingBinding();
    const unchanged = Effect.gen(function* () {
      yield* input.unchanged;
      if (!sameServeBinding(yield* existingServeBinding(files, input), binding))
        return yield* noServingBinding();
    });
    const verify = verifyServingLedger(files, input, binding).pipe(Effect.provide(input.existing));
    yield* unchanged;
    return { binding, unchanged, verify };
  });

export const enroll = (deps: Deps, input: { socket: string }) =>
  Effect.gen(function* () {
    const scope = yield* selected(deps);
    yield* scope.verify;
    const endpoint = yield* deps.rex.identify(input.socket);
    if (!endpoint)
      return yield* refused("Cannot verify the installed Rex CLI and private local socket.");
    yield* scope.unchanged;
    yield* deps.links.enroll(scope.binding, endpoint);
    return { state: "enrolled", history: "verified" } as const;
  });

const fields = ({ topic, session, operation }: Pair) => ({ topic, session, operation });
const retired = (link: Pair) =>
  ({ ...fields(link), state: "retired", history: "recorded-only" }) as const;
const current = (link: Link, instance?: string) =>
  ({
    ...fields(link),
    state: "current",
    history: "recorded-only",
    availability: instance === link.instance ? "observed" : "unverified",
  }) as const;

function replay(saved: Link, intent: Pair) {
  if (saved.topic !== intent.topic || saved.session !== intent.session)
    throw refused("This operation already identifies a different Rex link.");
  return saved.retired ? retired(saved) : current(saved);
}

const changed = () => refused("The Rex enrollment or link changed. Inspect it again.");
function requireSame(a: Enrollment, b: Enrollment) {
  if (
    a.file !== b.file ||
    a.endpoint.host !== b.endpoint.host ||
    a.endpoint.socket !== b.endpoint.socket ||
    a.endpoint.executable !== b.endpoint.executable
  )
    throw changed();
}

export const link = (deps: Deps, input: Pair) =>
  Effect.gen(function* () {
    const topic = normalizeTopic(input.topic);
    if (!topic || !validSession(input.session) || !validOperation(input.operation))
      return yield* refused(
        "Supply a topic, full session:<uuid> and a lowercase operation UUID (v4 or v7)."
      );
    const pair = { ...input, topic };
    const key = { operation: pair.operation };
    const scope = yield* selected(deps);
    const prior = yield* deps.links.read(scope.binding, ({ store, lookup }) => {
      const saved = lookup(key);
      return { store, matched: saved && replay(saved, pair) };
    });
    if (prior.matched) return prior.matched;

    yield* scope.verify;
    const instance = yield* deps.rex.observe(prior.store.endpoint, pair.session);
    if (!instance)
      return yield* refused("Could not verify the exact session on the enrolled Rex host.");
    yield* scope.unchanged;
    // The other endpoint or this operation can be claimed while observing Rex.
    return yield* deps.links.write(scope.binding, ({ store, lookup, insert }) => {
      requireSame(prior.store, store);
      const saved = lookup(key);
      if (saved) return replay(saved, pair);
      if (lookup({ topic }) || lookup({ session: pair.session }))
        throw refused(
          "This topic or Rex session already has a link. Inspect it before retiring it."
        );
      insert(pair, instance);
      return {
        ...fields(pair),
        state: "current",
        history: "verified",
        availability: "observed",
      } as const;
    });
  });

function selector(input: Partial<Pair>): Key | undefined {
  const { topic, session, operation } = input;
  if ([topic, session, operation].filter((v) => v !== undefined).length !== 1) return;
  if (operation !== undefined && validOperation(operation)) return { operation };
  if (session !== undefined && validSession(session)) return { session };
  const name = topic !== undefined && normalizeTopic(topic);
  if (name) return { topic: name };
}

export const inspect = (deps: Deps, input: Partial<Pair>) =>
  Effect.gen(function* () {
    const key = selector(input);
    if (!key)
      return yield* refused("Inspect one topic, one full Rex session ID or one operation UUID.");
    const scope = yield* selected(deps);
    const { store, saved } = yield* deps.links.read(scope.binding, ({ store, lookup }) => ({
      store,
      saved: lookup(key),
    }));
    if (!saved) return { state: "absent", history: "recorded-only" } as const;
    if (saved.retired) return retired(saved);
    const instance = yield* deps.rex.observe(store.endpoint, saved.session);
    yield* scope.unchanged;
    return yield* deps.links.read(scope.binding, ({ store: fresh, lookup }) => {
      requireSame(store, fresh);
      const now = lookup(key);
      if (
        !now ||
        now.retired ||
        now.operation !== saved.operation ||
        now.topic !== saved.topic ||
        now.session !== saved.session ||
        now.instance !== saved.instance
      )
        throw changed();
      return current(now, instance);
    });
  });

export const retire = (deps: Deps, input: { operation: string }) =>
  Effect.gen(function* () {
    if (!validOperation(input.operation))
      return yield* refused("Retire the exact link by operation UUID.");
    const scope = yield* selected(deps);
    return yield* deps.links.write(scope.binding, ({ lookup, release }) => {
      const saved = lookup(input);
      if (!saved) throw refused("No saved Rex link has this operation UUID.");
      if (!saved.retired) release(saved.operation);
      return retired(saved);
    });
  });
