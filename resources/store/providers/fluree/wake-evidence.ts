import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { ServeBinding } from "@agent-bus/installation-files/contract";
import { readPrivateInstallationRecord } from "@agent-bus/installation-files/private-record";
import { LedgerError } from "@agent-bus/protocol/errors";
import { WakeScanResult } from "@agent-bus/protocol/paired";
import { BUILD } from "@agent-bus/protocol/version";
import { Effect, Schema, type Scope, Semaphore } from "effect";
import type { Ledger, MailboxHistorySource, WakeDispatch } from "../../contract.ts";

export interface WakeEvidence {
  readonly root: string;
  readonly role: "serve" | "request";
  readonly peer: string;
}

const path = "/wake-scan";
const maxInput = 64 * 1024;
const maxOutput = 4 * 1024 * 1024;
const refused = () => new LedgerError({ message: "The private wake scan could not be verified." });
const parse = { onExcessProperty: "error" } as const;
const decodeResponse = Schema.decodeUnknownSync(Schema.fromJsonString(WakeScanResult), parse);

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
const serve = (dispatch: WakeDispatch, { unix, tag, check }: Channel) => {
  if (lstatSync(unix, { throwIfNoEntry: false })) throw refused();
  const owner = new AbortController();
  let active: Promise<Response> | undefined;
  const handle = async (req: Request) => {
    const body = await req.text();
    const signature = tag("request", body);
    check(req.headers, signature);
    const signal = AbortSignal.any([owner.signal, req.signal]);
    signal.throwIfAborted();
    // Authenticate the exact bytes first. Forward only the fixed local route.
    const response = await dispatch(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal,
      })
    );
    signal.throwIfAborted();
    if (!response || response.status !== 200) throw refused();
    const reply = await response.text();
    signal.throwIfAborted();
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

type PeerSource = {
  readonly instance: string;
  readonly history: Pick<MailboxHistorySource, "unfiltered">;
};

const endpoint = (
  { instance, history }: PeerSource,
  binding: ServeBinding,
  options: WakeEvidence
) =>
  !history.unfiltered || instance !== binding.incarnation
    ? Effect.fail(refused())
    : Effect.tryPromise({ try: () => channel(binding, options), catch: refused });

export const attachRequester = (
  source: PeerSource,
  binding: ServeBinding,
  options: WakeEvidence
): Effect.Effect<Required<Pick<Ledger["Service"], "remoteWakeScan">>, LedgerError> =>
  Effect.gen(function* () {
    if (options.role !== "request") return yield* refused();
    const scan = request(yield* endpoint(source, binding, options));
    // Attention and wake share the peer's single scan slot. Waiting counts
    // against the caller's deadline and cancellation drops a queued request.
    const slot = yield* Semaphore.make(1);
    return {
      remoteWakeScan: (range, commit, basis) =>
        scan(range, commit, basis).pipe(slot.withPermits(1)),
    };
  });

export const listenForEvidence = (
  source: PeerSource,
  binding: ServeBinding,
  options: WakeEvidence,
  dispatch: WakeDispatch
): Effect.Effect<void, LedgerError, Scope.Scope> =>
  Effect.gen(function* () {
    if (options.role !== "serve") return yield* refused();
    const transport = yield* endpoint(source, binding, options);
    yield* Effect.acquireRelease(
      Effect.try({ try: () => serve(dispatch, transport), catch: refused }),
      (stop) => Effect.promise(stop)
    );
  });
