// The point read a retried send settles by, at its HTTP boundary: an in-process stub stands in for
// Fluree's endpoints (no child process), so an early refusal can carry a slow body and the test
// can see whether the read closes the connection or keeps draining it after it has answered.
import { afterAll, expect, test } from "bun:test";
import { layerFluree } from "@agent-bus/app/ledger";
import { Ledger } from "@agent-bus/store/contract";
import { Effect, Layer, ManagedRuntime } from "effect";
import { FetchHttpClient } from "effect/http";
import { makePublicationStore } from "../services/bus/src/service/db/stores/publication.ts";

const CHUNKS = 40;
const CHUNK_INTERVAL_MS = 50;

/** When the refused query's body stream was cancelled, and how many chunks it had sent. */
const body = { cancelledAt: undefined as number | undefined, sent: 0, finished: false };
const initial = "fixture-incarnation";
let incarnation = initial;
let head = 7;
let reply: ((body: string) => Response) | undefined;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/v1/fluree/show/")) {
      return Response.json({ id: incarnation });
    }
    if (url.pathname.startsWith("/v1/fluree/info/")) return Response.json({ ledger: { t: head } });
    if (url.pathname.startsWith("/v1/fluree/query/")) {
      if (reply !== undefined) return reply(await request.text());
      // An early refusal whose body keeps coming for two seconds unless the reader closes it.
      let timer: ReturnType<typeof setInterval> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          timer = setInterval(() => {
            if (body.sent >= CHUNKS) {
              clearInterval(timer);
              body.finished = true;
              controller.close();
              return;
            }
            body.sent++;
            controller.enqueue(new TextEncoder().encode(`${"x".repeat(1024)}\n`));
          }, CHUNK_INTERVAL_MS);
        },
        cancel() {
          clearInterval(timer);
          body.cancelledAt = performance.now();
        },
      });
      return new Response(stream, { status: 503 });
    }
    return new Response(null, { status: 404 });
  },
});

const runtime = ManagedRuntime.make(
  layerFluree(
    { url: server.url.origin, ledger: "fixture/ledger", token: "fixture-token" },
    { existingOnly: true }
  ).pipe(Layer.provide(FetchHttpClient.layer))
);

afterAll(async () => {
  await runtime.dispose();
  server.stop(true);
});

test("a refused point read is unavailable and closes its connection instead of draining it", async () => {
  const result = await runtime.runPromise(
    Effect.flatMap(Ledger, (ledger) => ledger.readEntry(Bun.randomUUIDv7()))
  );
  const answeredAt = performance.now();
  expect(result.status).toBe("UNAVAILABLE");
  // Give a draining read time to show itself: several more chunks would be sent by now.
  await Bun.sleep(CHUNK_INTERVAL_MS * 6);
  expect(body.finished).toBe(false);
  expect(body.cancelledAt).toBeDefined();
  expect((body.cancelledAt ?? Number.POSITIVE_INFINITY) - answeredAt).toBeLessThan(
    CHUNK_INTERVAL_MS * 4
  );
  expect(body.sent).toBeLessThan(CHUNKS / 2);
});

test("an invalid provider head cannot establish a transaction for a point read", async () => {
  const id = Bun.randomUUIDv7();
  try {
    reply = () => Response.json([]);
    for (head of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(await runtime.runPromise(Effect.flatMap(Ledger, (l) => l.readEntry(id)))).toEqual({
        status: "UNAVAILABLE",
      });
    }
    head = 0;
    expect(await runtime.runPromise(Effect.flatMap(Ledger, (l) => l.end))).toBe(0);
  } finally {
    head = 7;
    reply = undefined;
  }
});

test("a failed command projection stays unavailable even if the subject exists", async () => {
  const operation = Bun.randomUUIDv7();
  try {
    for (const fail of [
      () => new Response(null, { status: 503 }),
      () => new Response('[["command",'),
      () => new Response("[]".padEnd(256 * 1024 + 1)),
      () => Response.json([["command", 8]]), // Beyond the selected commit.
    ]) {
      reply = (text) => (text.includes('"?json"') ? fail() : Response.json(["bus:command"]));
      const result = await runtime.runPromise(
        Effect.flatMap(Ledger, (l) => l.readCommand(operation))
      );
      expect(result).toEqual({ status: "UNAVAILABLE" });
    }
  } finally {
    reply = undefined;
  }
});

test("a whole-entry point read cannot prove absence past its 32 MiB budget", async () => {
  const id = Bun.randomUUIDv7();
  const read = Effect.flatMap(Ledger, (l) => l.readEntry(id));
  try {
    reply = () => new Response("[]".padEnd(32 * 1024 * 1024));
    expect((await runtime.runPromise(read)).status).toBe("ABSENT");
    reply = () => new Response("[]".padEnd(32 * 1024 * 1024 + 1));
    expect((await runtime.runPromise(read)).status).toBe("UNAVAILABLE");
  } finally {
    reply = undefined;
  }
});

test("a witness response over the point-read limit cannot prove absence", async () => {
  const operation = Bun.randomUUIDv7();
  const read = Effect.flatMap(Ledger, (l) => makePublicationStore(l).readWitness(operation));
  try {
    reply = () => new Response("[]".padEnd(256 * 1024));
    expect((await runtime.runPromise(read)).status).toBe("ABSENT");
    reply = () => new Response("[]".padEnd(256 * 1024 + 1));
    expect((await runtime.runPromise(read)).status).toBe("UNAVAILABLE");
  } finally {
    reply = undefined;
  }
});

test("a point read distinguishes an absent subject, a partial result and a replaced ledger", async () => {
  const id = Bun.randomUUIDv7();
  const readers = [
    () => runtime.runPromise(Effect.flatMap(Ledger, (l) => l.readCommand(id))),
    () => runtime.runPromise(Effect.flatMap(Ledger, (l) => l.readEntry(id))),
    () =>
      runtime.runPromise(Effect.flatMap(Ledger, (l) => makePublicationStore(l).readWitness(id))),
  ];
  try {
    for (const read of readers) {
      reply = () => Response.json([]);
      expect(await read()).toEqual({ status: "ABSENT", cut: { head: 7, incarnation: initial } });
      reply = (text) =>
        Response.json([text.includes('"?intent"') ? Array(7).fill(null) : [null, null]]);
      expect((await read()).status).toBe("MALFORMED");
      reply = () => {
        incarnation = "replacement";
        return Response.json([]);
      };
      expect(await read()).toEqual({ status: "UNAVAILABLE" });
      incarnation = initial;
    }
  } finally {
    incarnation = initial;
    reply = undefined;
  }
});
