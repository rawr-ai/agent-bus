// The browser traversal against the viewer's real host and RPC client, with injected pages:
// what RPCLink actually raises reaches the traversal's classifier, and the fit reservation holds
// on the path the traversal sends.
import { expect, test } from "bun:test";
import type { Pages } from "@agent-bus/pages/contract";
import type { InvestigationReference } from "@agent-bus/viewer-contract";
import { MAX_CONTINUATION_LENGTH, MAX_REQUEST_BYTES } from "@agent-bus/viewer-contract/limits";
import type { ViewerClient } from "@agent-bus/viewer-contract/rpc";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { Deferred, Effect, Semaphore } from "effect";
import { createViewer } from "../apps/viewer/web.ts";
import {
  createPinnedTraversal,
  type TraversalSnapshot,
} from "../plugins/web/app/viewer/src/browser/features/pinned/traversal.ts";
import { requestBytes } from "../plugins/web/app/viewer/src/browser/request-size.ts";
import { borrowed } from "./viewer-pages.ts";

const reference: InvestigationReference = {
  name: "history",
  catalogueVersion: 1,
  ledger: "fixture-ledger",
  t: 9,
  criteria: { kinds: ["message"], direction: "forward" },
};
const historyPage = (call: Parameters<Pages["runQuery"]>[0], id: string, next?: string) => ({
  name: call.name,
  catalogueVersion: 1,
  ledger: reference.ledger,
  t: call.t,
  args: call.args,
  unit: "entry",
  rows: [
    {
      t: call.cursor === undefined ? 5 : 6,
      id,
      ts: "2026-11-01T12:00:00.000Z",
      from: "fixture/a",
      to: ["#review"],
      kind: "message",
      body: id,
    },
  ],
  damage: "checked",
  damaged: 0,
  damagedTotal: 0,
  exhausted: next === undefined,
  complete: next === undefined,
  ...(next === undefined ? {} : { next }),
  note: "note",
});

/** The normal projection and RPC client run against the supplied history pages. */
const hosted = async (runQuery: Pages["runQuery"]) => {
  const viewer = await createViewer({
    port: 0,
    busPort: 1,
    assets: new Map(),
    pages: borrowed({ permits: Semaphore.makeUnsafe(1), timeout: 5000, runQuery }),
  });
  const client: ViewerClient = createORPCClient(
    new RPCLink({ origin: viewer.url.origin, url: "/rpc" })
  );
  const traversal = (value: InvestigationReference) =>
    createPinnedTraversal({
      reference: value,
      readPage: (input, signal) => client.investigationPage(input, { signal }),
      busyRetryMillis: 10,
    });
  return { viewer, traversal };
};
const until = async (
  traversal: ReturnType<typeof createPinnedTraversal>,
  done: (snapshot: TraversalSnapshot) => boolean
) => {
  while (!done(traversal.getSnapshot())) await Bun.sleep(2);
  return traversal.getSnapshot();
};

test("a rerun after a cancel waits as busy, uncounted, until the cancelled page settles", async () => {
  const gate = Effect.runSync(Deferred.make<void>());
  let reads = 0;
  const { viewer, traversal } = await hosted((call) =>
    Effect.suspend(() => {
      reads++;
      return reads === 1
        ? Effect.never.pipe(Effect.onInterrupt(() => Deferred.await(gate)))
        : Effect.succeed(historyPage(call, "rerun"));
    })
  );
  try {
    const first = traversal(reference);
    first.start();
    while (reads === 0) await Bun.sleep(2);
    first.cancel();
    expect(first.getSnapshot().phase).toEqual({ kind: "ended", end: { kind: "cancelled" } });

    const rerun = traversal(reference);
    rerun.start();
    const busy = await until(rerun, (snapshot) => snapshot.phase.kind === "busy");
    expect([busy.calls, reads]).toEqual([0, 1]);
    Effect.runSync(Deferred.succeed(gate, undefined));
    const done = await until(rerun, (snapshot) => snapshot.phase.kind === "ended");
    expect([done.phase, done.calls, done.progress.entries.length]).toEqual([
      { kind: "ended", end: { kind: "complete" } },
      1,
      1,
    ]);
  } finally {
    Effect.runSync(Deferred.succeed(gate, undefined));
    await viewer.close();
  }
});

test("a reference at exactly the fit sends its longest continuation, and the host admits it", async () => {
  // Multibyte and escaped participants, so characters, JSON length and bytes all differ.
  const at = (padding: number): InvestigationReference => ({
    ...reference,
    criteria: {
      ...reference.criteria,
      participants: [
        '#q"uote',
        "#sl\\ash",
        "#€uro",
        "#😀",
        ...Array.from({ length: 5 }, (_, index) => `#${index}${"f".repeat(500)}`),
        `~${"p".repeat(padding)}`,
      ].sort(),
    },
  });
  const longest = "A".repeat(MAX_CONTINUATION_LENGTH);
  let padding = 0;
  while (requestBytes({ reference: at(padding + 1), cursor: longest }) <= MAX_REQUEST_BYTES) {
    padding++;
  }
  const exact = at(padding);
  expect(requestBytes({ reference: exact, cursor: longest })).toBe(MAX_REQUEST_BYTES);
  const cursors: Array<string | undefined> = [];
  const { viewer, traversal } = await hosted((call) => {
    cursors.push(call.cursor);
    return Effect.succeed(
      call.cursor === undefined ? historyPage(call, "first", longest) : historyPage(call, "second")
    );
  });
  try {
    const reading = traversal(exact);
    reading.start();
    const done = await until(reading, (snapshot) => snapshot.phase.kind === "ended");
    expect([done.phase, done.calls]).toEqual([{ kind: "ended", end: { kind: "complete" } }, 2]);
    expect(cursors).toEqual([undefined, longest]);
    expect(done.progress.entries.map((entry) => entry.message.id)).toEqual(["first", "second"]);
  } finally {
    await viewer.close();
  }
});
