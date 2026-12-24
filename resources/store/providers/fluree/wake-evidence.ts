import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Effect, Schema, type Scope, Semaphore } from "effect";
import { LedgerError } from "../../../../src/domain.ts";
import { HISTORY_DEADLINE } from "../../../../src/history-windows.ts";
import { Ledger } from "../../../../src/Ledger.ts";
import { readPrivateInstallationRecord } from "../../../../src/mailbox-bootstrap.ts";
import type { ServeBinding } from "../../../../src/serve-binding.ts";
import { BUILD } from "../../../../src/version.ts";
import type { WakeScanHandler } from "../../contract.ts";

export interface WakeEvidence {
  readonly root: string;
  readonly role: "serve" | "request";
  readonly peer: string;
}

const path = "/wake-scan";
const maxInput = 64 * 1024;
const maxOutput = 4 * 1024 * 1024;
const refused = () => new LedgerError({ message: "The private wake scan could not be verified." });
const text = Schema.Array(Schema.String);
const input = Schema.Struct({
  from: Schema.Int,
  cut: Schema.Struct({ incarnation: Schema.String, head: Schema.Int }),
  address: Schema.String,
  topics: text,
  commit: Schema.String,
  basis: Schema.String,
  nonce: Schema.String,
});
const output = Schema.Struct({
  routes: Schema.Array(
    Schema.Struct({
      end: Schema.Int,
      message: Schema.Struct({
        id: Schema.String,
        ts: Schema.String,
        to: text,
        pierce: Schema.optionalKey(text),
      }),
    })
  ),
  upper: Schema.optionalKey(Schema.String),
});
const parse = { onExcessProperty: "error" } as const;
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(input), parse);
const decodeResponse = Schema.decodeUnknownSync(Schema.fromJsonString(output), parse);

const privateFile = (file: string, type: "socket" | "directory" | "key") => {
  const stat = lstatSync(file);
  if (
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0 ||
    !(type === "socket"
      ? stat.isSocket()
      : type === "directory"
        ? stat.isDirectory()
        : stat.isFile())
  )
    throw refused();
};

// Each side must know the pair's private key. The response authenticates this exact
// request (including fresh nonce, receipt basis and cut), even on a reused connection.
const channel = async (binding: ServeBinding, { root, role, peer }: WakeEvidence) => {
  const unix = join(root, "scan.sock");
  const file = join(root, "key");
  if (!isAbsolute(root) || Buffer.byteLength(unix) > 103 || binding.installation === peer)
    throw refused();
  privateFile(root, "directory");
  privateFile(file, "key");
  const secret = (await readPrivateInstallationRecord(file))?.trim();
  if (!secret || !/^[a-f0-9]{64}$/.test(secret)) throw refused();
  const pair = role === "serve" ? [peer, binding.installation] : [binding.installation, peer];
  const scope = JSON.stringify([
    "wake-scan-v1",
    BUILD,
    binding.ledger,
    binding.incarnation,
    ...pair,
  ]);
  const key = Buffer.from(secret, "hex");
  const tag = (direction: string, body: string) =>
    createHmac("sha256", key).update(scope).update(direction).update(body).digest("hex");
  const check = (headers: Headers, expected: string) => {
    const actual = headers.get("x-wake-proof");
    if (
      !actual ||
      !/^[0-9a-f]{64}$/.test(actual) ||
      !timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
    )
      throw refused();
  };
  return { unix, tag, check };
};
type Channel = Awaited<ReturnType<typeof channel>>;

const request =
  ({ unix, tag, check }: Channel): NonNullable<Ledger["Service"]["remoteWakeScan"]> =>
  (range, commit, basis) =>
    Effect.tryPromise({
      try: async (signal) => {
        privateFile(unix, "socket");
        const body = JSON.stringify({
          ...range,
          commit,
          basis: createHash("sha256").update(basis).digest("hex"),
          nonce: randomUUID(),
        });
        if (Buffer.byteLength(body) > maxInput) throw refused();
        const signature = tag("request", body);
        const response = await fetch(`http://localhost${path}`, {
          unix,
          method: "POST",
          body,
          signal,
          redirect: "error",
          decompress: false,
          headers: { "x-wake-proof": signature, "accept-encoding": "identity" },
        });
        const length = Number(response.headers.get("content-length"));
        if (
          response.status !== 200 ||
          !Number.isSafeInteger(length) ||
          length <= 0 ||
          length > maxOutput ||
          response.headers.has("transfer-encoding") ||
          response.headers.has("content-encoding")
        ) {
          await response.body?.cancel();
          throw refused();
        }
        const reply = await response.text();
        if (Buffer.byteLength(reply) !== length) throw refused();
        check(response.headers, tag(signature, reply));
        const result = decodeResponse(reply);
        if (result.routes.some(({ end }) => end <= range.from || end > range.cut.head))
          throw refused();
        return result;
      },
      catch: refused,
    }).pipe(Effect.withSpan("Ledger.remoteWakeScan"));

// A single active scan protects the local writer. Never convert contention,
// partial data or an interruption into an empty delivery decision.
const serve = (scan: WakeScanHandler, { unix, tag, check }: Channel) => {
  if (lstatSync(unix, { throwIfNoEntry: false })) throw refused();
  const owner = new AbortController();
  let active: Promise<Response> | undefined;
  const handle = async (req: Request) => {
    const body = await req.text();
    const signature = tag("request", body);
    check(req.headers, signature);
    const { from, cut, address, topics, commit } = decodeRequest(body);
    const signal = AbortSignal.any([owner.signal, req.signal]);
    signal.throwIfAborted();
    const operation = scan({ from, cut, address, topics }, commit).pipe(
      Effect.timeout(HISTORY_DEADLINE)
    );
    const result = await Effect.runPromise(operation, { signal });
    const reply = JSON.stringify(result);
    if (Buffer.byteLength(reply) > maxOutput) throw refused();
    return new Response(reply, { headers: { "x-wake-proof": tag(signature, reply) } });
  };
  const server = Bun.serve({
    unix,
    development: false,
    maxRequestBodySize: maxInput,
    fetch(req, server) {
      server.timeout(req, 12);
      if (
        owner.signal.aborted ||
        active ||
        req.method !== "POST" ||
        new URL(req.url).pathname !== path
      )
        return new Response(null, { status: 503 });
      active = handle(req)
        .catch(() => new Response(null, { status: 503 }))
        .finally(() => {
          active = undefined;
        });
      return active;
    },
  });
  try {
    chmodSync(unix, 0o600);
    privateFile(unix, "socket");
  } catch (error) {
    void server.stop(true);
    throw error;
  }
  return async () => {
    owner.abort();
    await Promise.all([server.stop(true), active]);
  };
};

const endpoint = (ledger: Ledger["Service"], binding: ServeBinding, options: WakeEvidence) =>
  !ledger.mailboxRouteSubjectsAt || ledger.instance !== binding.incarnation
    ? Effect.fail(refused())
    : Effect.tryPromise({ try: () => channel(binding, options), catch: refused });

export const attachRequester = (
  ledger: Ledger["Service"],
  binding: ServeBinding,
  options: WakeEvidence
): Effect.Effect<Ledger["Service"], LedgerError> =>
  Effect.gen(function* () {
    if (options.role !== "request") return yield* refused();
    const scan = request(yield* endpoint(ledger, binding, options));
    // Attention and wake share the peer's single scan slot. Waiting counts
    // against the caller's deadline and cancellation drops a queued request.
    const slot = yield* Semaphore.make(1);
    return Ledger.of({
      ...ledger,
      remoteWakeScan: (range, commit, basis) =>
        scan(range, commit, basis).pipe(slot.withPermits(1)),
    });
  });

export const listenForEvidence = (
  ledger: Ledger["Service"],
  binding: ServeBinding,
  options: WakeEvidence,
  scan: WakeScanHandler
): Effect.Effect<void, LedgerError, Scope.Scope> =>
  Effect.gen(function* () {
    if (options.role !== "serve") return yield* refused();
    const transport = yield* endpoint(ledger, binding, options);
    yield* Effect.acquireRelease(
      Effect.try({ try: () => serve(scan, transport), catch: refused }),
      (stop) => Effect.promise(stop)
    );
  });
