import { QueryGateway } from "@agent-bus/store/contract";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { Effect, Layer, ManagedRuntime } from "effect";
import { FetchHttpClient } from "effect/http";
import { logAt } from "../../services/bus/src/service/model/policy/activity-read.ts";
import { commandIri } from "../../services/bus/src/service/model/policy/entry-identity.ts";
import { startFileFlureeServer } from "../../test/fluree-file-server.ts";
import { layerFluree } from "../../test/fluree-fixture.ts";

const commandCount = 5_048;
const rounds = 24;
const context = { bus: "https://rawr.ai/ns/agent-bus#" };
const shell = (args: string[]) => {
  const run = Bun.spawnSync(args, { stderr: "ignore", timeout: 3_000 });
  if (!run.success) throw new Error(`Fixture command failed (${args[0]}).`);
  return run.stdout.toString().trim();
};
const digest = (value: unknown) =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");

const provider = Bun.which("fluree");
const lsof = Bun.which("lsof");
const ps = Bun.which("ps");
if (provider === null || lsof === null || ps === null)
  throw new Error("This example requires fluree, lsof and ps on PATH.");
const version = shell([provider, "--version"]);
const server = await startFileFlureeServer(provider);
const config = server.freshLedger("synthetic-command-cost");
let arm: "setup" | "prime" | "reference-a" | "same-cut-reply" | "reference-b" = "setup";
let requests = 0;
let reply: { readonly key: string; readonly bytes: ArrayBuffer } | undefined;
const fetchFixture = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== config.url)
    throw new Error("The control only contacts its disposable server.");
  if (arm === "setup" || !url.pathname.startsWith("/v1/fluree/query/")) return fetch(input, init);
  const body = init?.body;
  const request =
    typeof body === "string"
      ? body
      : ArrayBuffer.isView(body)
        ? new TextDecoder().decode(body)
        : undefined;
  if (request === undefined) throw new Error("The command projection was not serialized.");
  const key = JSON.stringify([url.pathname, request]);
  if (arm === "same-cut-reply") {
    if (reply?.key !== key) throw new Error("Replay requested a different projection or cut.");
    return new Response(reply.bytes, { headers: { "content-type": "application/json" } });
  }
  requests++;
  const response = await fetch(input, init);
  if (arm === "prime" && response.ok) {
    const bytes = await response.arrayBuffer();
    reply = { key, bytes };
    return new Response(bytes, { headers: { "content-type": "application/json" } });
  }
  return response;
};
const runtime = ManagedRuntime.make(
  layerFluree(config).pipe(
    Layer.provide(
      Layer.mergeAll(
        BunFileSystem.layer,
        BunPath.layer,
        FetchHttpClient.layer.pipe(
          Layer.provide(
            Layer.succeed(
              FetchHttpClient.Fetch,
              Object.assign(fetchFixture, { preconnect: fetch.preconnect })
            )
          )
        )
      )
    )
  )
);
try {
  const gateway = await runtime.runPromise(
    Effect.gen(function* () {
      return yield* QueryGateway;
    })
  );
  const ledger = encodeURIComponent(config.ledger);
  const request = async (route: string, body?: unknown) => {
    const response = await fetch(`${config.url}/v1/fluree/${route}`, {
      headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(4_000),
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`The disposable provider refused the request (HTTP ${response.status}).`);
    }
    return response;
  };
  for (let from = 0; from < commandCount; from += 256) {
    const graph = Array.from({ length: Math.min(commandCount - from, 256) }, (_, offset) => ({
      "@id": commandIri(Bun.randomUUIDv7()),
      "@type": "bus:AddressCommand",
      "bus:command": JSON.stringify({
        address: `codex/fixture-${from + offset}`,
        runtime: "codex",
        session: `session-${from + offset}`,
        run: `run-${from + offset}`,
        activity: "inactive",
      }),
    }));
    await (
      await request(`insert?ledger=${ledger}`, { "@context": context, "@graph": graph })
    ).body?.cancel();
  }
  const state = async () => {
    const response = await request(
      `info/${ledger}?realtime_property_details=false&include_property_datatypes=false`
    );
    const info = (await response.json()) as {
      t: number;
      commitId: string;
      ledger: { "index-t": number };
    };
    return { head: info.t, index: info.ledger["index-t"], commit: info.commitId };
  };
  let cut = await state();
  for (let i = 0; cut.head !== cut.index && i < 30; i++) {
    await Bun.sleep(100);
    cut = await state();
  }
  if (
    !Number.isSafeInteger(cut.head) ||
    cut.head <= 0 ||
    cut.head !== cut.index ||
    typeof cut.commit !== "string"
  )
    throw new Error("The synthetic index did not settle at the requested cut.");
  const listenPid = () =>
    shell([lsof, "-nP", "-t", `-iTCP:${new URL(server.url).port}`, "-sTCP:LISTEN"]);
  const pid = listenPid();
  if (!/^[1-9]\d*$/.test(pid)) throw new Error("The fixture listener PID was ambiguous.");
  const started = () => shell([ps, "-p", pid, "-o", "lstart="]);
  const identity = started();
  const cpu = () =>
    shell([ps, "-p", pid, "-o", "time="])
      .split(":")
      .reduce((seconds, field) => 60 * seconds + Number(field), 0);
  const read = () => runtime.runPromise(logAt(gateway, cut.head, []));
  arm = "prime";
  const warm = await read();
  if (warm.length !== commandCount || reply === undefined || requests !== 1)
    throw new Error("The synthetic command projection was incomplete.");
  const expected = digest(warm);
  console.log(JSON.stringify({ version, commandCount, rounds, head: cut.head, index: cut.index }));
  for (const next of ["reference-a", "same-cut-reply", "reference-b"] as const) {
    arm = next;
    requests = 0;
    const before = cpu();
    const began = performance.now();
    for (let i = 0; i < rounds; i++) {
      const result = await read();
      if (digest(result) !== expected) throw new Error("The folded command result changed.");
    }
    const wallMs = Math.round(performance.now() - began);
    const cpuSeconds = Number((cpu() - before).toFixed(3));
    const observed = await state();
    if (
      !Number.isFinite(cpuSeconds) ||
      cpuSeconds < 0 ||
      listenPid() !== pid ||
      started() !== identity ||
      observed.head !== cut.head ||
      observed.index !== cut.index ||
      observed.commit !== cut.commit
    )
      throw new Error("The provider or cut changed during the control.");
    if (requests !== (arm === "same-cut-reply" ? 0 : rounds))
      throw new Error("The comparison dispatched an unexpected number of provider queries.");
    console.log(JSON.stringify({ arm, requests, cpuSeconds, wallMs, sameOutput: true }));
  }
} finally {
  try {
    await runtime.dispose();
  } finally {
    await server.stop();
  }
}
