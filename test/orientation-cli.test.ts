import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "@agent-bus/store/contract";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import { BusFixture, layerBus } from "./bus-fixture.ts";
import { layerJsonl } from "./jsonl-ledger.ts";
import { mailboxPosition } from "./mailbox-position.ts";
import * as Serve from "./serve.ts";

const associations = '[{"directory":"bus","concerns":["orientation"]}]';
const joinCli = async (
  port: number,
  owner: string,
  associated: boolean,
  ...extra: ReadonlyArray<string>
) => {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "../apps/agent-bus/src/bin.ts"),
      "join",
      "--address",
      "other/cli",
      "--runtime",
      "other",
      "--session",
      owner,
      ...(associated ? ["--associations", associations] : []),
      ...extra,
    ],
    {
      timeout: 20_000,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, AGENT_BUS_PORT: String(port) },
    }
  );
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out: (stdout + stderr).trim() };
};
const cli = (port: number, owner: string, ...extra: ReadonlyArray<string>) =>
  joinCli(port, owner, true, ...extra);

const arraySchema = {
  type: "array",
  items: {
    type: "object",
    properties: {
      directory: { type: "string" },
      concerns: { type: "array", items: { type: "string" } },
    },
    required: ["directory", "concerns"],
  },
};
const Request = Schema.Struct({
  id: Schema.Number,
  method: Schema.String,
  params: Schema.optionalKey(
    Schema.Struct({
      name: Schema.optionalKey(Schema.String),
      arguments: Schema.optionalKey(Schema.Unknown),
    })
  ),
});

test("a failed post-join orientation reports the committed join and retries read-only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-bus-orientation-join-"));
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = Number(probe.url.port);
  probe.stop(true);
  const platform = Layer.mergeAll(BunFileSystem.layer, BunPath.layer);
  const bus = layerBus("test-installation").pipe(
    Layer.provideMerge(layerJsonl(join(dir, "ledger.jsonl"))),
    Layer.provide(platform)
  );
  const runtime = ManagedRuntime.make(
    Serve.layerHttp({ port, version: "test" }).pipe(Layer.provideMerge(bus))
  );
  try {
    await runtime.runPromise(Effect.void);
    const result = await cli(port, "owner", "--orient");
    expect(result.code).toBe(0);
    expect(result.out).toContain("joined as other/cli");
    expect(result.out).toContain('"status":"UNAVAILABLE"');
    const before = await runtime.runPromise(
      Effect.gen(function* () {
        const ledger = yield* Ledger;
        const presence = yield* Effect.map(ledger.presenceAt(), (read) => read.entries);
        expect(presence).toHaveLength(1);
        return { head: yield* ledger.end, cursor: yield* mailboxPosition("other/cli") };
      })
    );
    const retry = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../apps/agent-bus/src/bin.ts"), "orient"],
      {
        timeout: 20_000,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, AGENT_BUS_PORT: String(port) },
      }
    );
    const [code, stdout] = await Promise.all([retry.exited, new Response(retry.stdout).text()]);
    expect(code).toBe(0);
    expect(stdout).toContain('"status":"UNAVAILABLE"');
    const after = await runtime.runPromise(
      Effect.gen(function* () {
        const ledger = yield* Ledger;
        return { head: yield* ledger.end, cursor: yield* mailboxPosition("other/cli") };
      })
    );
    expect(after).toEqual(before);
  } finally {
    await runtime.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A recording protocol peer can advertise one contract and deliberately violate its echo. */
const recordingServer = (
  mode:
    | "publish"
    | "no-output"
    | "missing"
    | "mismatch"
    | "transport"
    | "orient-missing-output"
    | "orient-missing-read"
    | "orient-missing-echo",
  publishProperties: Record<string, unknown> = {},
  publishedId: string | null = "committed"
) => {
  const calls: Array<unknown> = [];
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests++;
      const message = Schema.decodeUnknownSync(Request)(await request.json());
      const base = { resultType: "complete", ttlMs: 0, cacheScope: "private" };
      let result: unknown;
      if (message.method === "server/discover") {
        result = { ...base, supportedVersions: ["2026-07-28"], capabilities: { tools: {} } };
      } else if (mode === "publish" && message.method === "tools/list") {
        result = {
          ...base,
          tools: [
            { name: "bus_publish", inputSchema: { type: "object", properties: publishProperties } },
          ],
        };
      } else if (mode === "publish" && message.method === "tools/call") {
        calls.push(message.params);
        if (publishedId === null) return new Response(null, { status: 504 });
        const sent = {
          id: publishedId,
          wake: {
            t: 7,
            lacking: [{ address: "fixture/to", standing: "future-state" }],
            unlisted: 3,
          },
        };
        result = {
          resultType: "complete",
          content: [{ type: "text", text: JSON.stringify(sent) }],
          structuredContent: sent,
        };
      } else if (message.method === "tools/list") {
        const orientMode = mode.startsWith("orient-");
        const outputSchema = {
          type: "object",
          properties: {
            associations: arraySchema,
            ...(orientMode && mode !== "orient-missing-output"
              ? {
                  orientation: {
                    type: "object",
                    properties: { status: { type: "string" } },
                    required: ["status"],
                  },
                }
              : {}),
          },
          required: ["associations"],
        };
        result = {
          ...base,
          tools: [
            {
              name: "bus_join",
              inputSchema: {
                type: "object",
                properties: {
                  associations: arraySchema,
                  ...(orientMode ? { orient: { type: "boolean" } } : {}),
                },
              },
              ...(mode === "no-output" ? {} : { outputSchema }),
            },
            ...(orientMode && mode !== "orient-missing-read"
              ? [{ name: "bus_orient", inputSchema: { type: "object", properties: {} } }]
              : []),
          ],
        };
      } else if (message.method === "tools/call") {
        calls.push(message.params?.arguments);
        if (mode === "transport") return new Response(null, { status: 503 });
        const joined = {
          address: "other/cli",
          topics: [],
          cursor: 42,
          ...(mode === "mismatch" ? { associations: [{ directory: "bus", concerns: [] }] } : {}),
        };
        result = {
          resultType: "complete",
          content: [{ type: "text", text: JSON.stringify(joined) }],
          structuredContent: joined,
        };
      } else {
        return new Response(null, { status: 204 });
      }
      return Response.json({ jsonrpc: "2.0", id: message.id, result });
    },
  });
  return { server, calls, requests: () => requests };
};

for (const mode of ["no-output", "missing", "mismatch"] as const) {
  test(`association CLI handles ${mode} output without a second join`, async () => {
    const { server, calls } = recordingServer(mode);
    try {
      const result = await cli(Number(server.url.port), "owner");
      expect(result.code).toBe(1);
      if (mode === "no-output") {
        expect(result.out).toContain("no join was sent");
        expect(calls).toEqual([]);
      } else {
        expect(result.out).toContain("Joined as other/cli");
        expect(result.out).toContain("do not automatically rejoin");
        expect(calls).toHaveLength(1);
      }
    } finally {
      server.stop(true);
    }
  });
}

test("CLI refuses an unsupported requested orientation before sending any join", async () => {
  const { server, calls } = recordingServer("missing");
  try {
    const result = await joinCli(Number(server.url.port), "owner", false, "--orient");
    expect(result.code).toBe(1);
    expect(result.out).toContain("no join was sent");
    expect(calls).toEqual([]);
  } finally {
    server.stop(true);
  }
});

test("an ordinary join remains usable with an older descriptor", async () => {
  const { server, calls } = recordingServer("missing");
  try {
    const result = await joinCli(Number(server.url.port), "owner", false);
    expect(result.code).toBe(0);
    expect(result.out).toContain("joined as other/cli");
    expect(calls).toHaveLength(1);
  } finally {
    server.stop(true);
  }
});

for (const mode of [
  "orient-missing-output",
  "orient-missing-read",
  "orient-missing-echo",
] as const) {
  test(`join orientation handles ${mode} without rejoining`, async () => {
    const { server, calls } = recordingServer(mode);
    try {
      const result = await joinCli(Number(server.url.port), "owner", false, "--orient");
      expect(result.code).toBe(1);
      if (mode === "orient-missing-echo") {
        expect(result.out).toContain("Joined as other/cli");
        expect(result.out).toContain("do not automatically rejoin");
        expect(calls).toHaveLength(1);
      } else {
        expect(result.out).toContain("no join was sent");
        expect(calls).toEqual([]);
      }
    } finally {
      server.stop(true);
    }
  });
}

test("an ordinary join transport failure warns that it may have committed", async () => {
  const { server, calls } = recordingServer("transport");
  try {
    const result = await joinCli(Number(server.url.port), "owner", false);
    expect(result.code).toBe(1);
    expect(result.out).toContain("may have committed");
    expect(result.out).toContain("do not automatically rejoin");
    expect(calls).toHaveLength(1);
  } finally {
    server.stop(true);
  }
});

test("association CLI preserves a real owner refusal without changing presence or cursor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-bus-orientation-cli-"));
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = Number(probe.url.port);
  probe.stop(true);
  const platform = Layer.mergeAll(BunFileSystem.layer, BunPath.layer);
  const bus = layerBus("test-installation").pipe(
    Layer.provideMerge(layerJsonl(join(dir, "ledger.jsonl"))),
    Layer.provide(platform)
  );
  const runtime = ManagedRuntime.make(
    Serve.layerHttp({ port, version: "test" }).pipe(Layer.provideMerge(bus))
  );
  try {
    const before = await runtime.runPromise(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        const ledger = yield* Ledger;
        yield* bus.join({
          address: "other/cli",
          runtime: "other",
          session: "current-owner",
          cwd: process.cwd(),
        });
        return { end: yield* ledger.end, cursor: yield* mailboxPosition("other/cli") };
      })
    );
    const refused = await cli(port, "competitor");
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("held by another session");
    expect(refused.out).toContain("holder");
    const refusedPlain = await joinCli(port, "competitor", false);
    expect(refusedPlain.code).toBe(1);
    expect(refusedPlain.out).toContain("held by another session");
    expect(refusedPlain.out).toContain("holder");
    const after = await runtime.runPromise(
      Effect.gen(function* () {
        const ledger = yield* Ledger;
        return { end: yield* ledger.end, cursor: yield* mailboxPosition("other/cli") };
      })
    );
    expect(after).toEqual(before);
  } finally {
    await runtime.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

const publishFixture = (
  properties?: Record<string, unknown>,
  entry: "bin" | "station-bin" = "bin",
  publishedId?: string | null
) => {
  const dir = mkdtempSync(join(tmpdir(), "bus-cli-caller-"));
  const { server, calls, requests } = recordingServer("publish", properties, publishedId);
  const invoke = async (...args: string[]) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        join(import.meta.dir, `../apps/agent-bus/src/${entry}.ts`),
        ...args,
      ],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 8000,
        env: {
          ...(entry === "bin" ? process.env : {}),
          AGENT_BUS_DIR: dir,
          AGENT_BUS_PORT: server.url.port,
          CODEX_THREAD_ID: "codex-id",
          CLAUDE_CODE_SESSION_ID: "claude-id",
          AGENT_BUS_SESSION: "other-id",
        },
      }
    );
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, out, err };
  };
  const publish = ["publish", "--from", "fixture/from", "--to", "fixture/to", "--body", "hello"];
  return {
    invoke,
    publish,
    calls,
    requests,
    close: () => {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
};

test("publish rejects invalid references locally and refuses to drop them on older writers", async () => {
  const { invoke, publish, calls, requests, close } = publishFixture();
  try {
    const issue = { namespace: "linear/workspace", id: "BUS-5" };
    const pr = { namespace: "github/github.com/org/repo", id: "5" };
    for (const [flag, value] of [
      ["--issue-ref", "{"],
      ["--pr-ref", JSON.stringify({ ...pr, extra: true })],
      ["--issue-ref", JSON.stringify({ ...issue, namespace: "linear" })],
      ["--issue-ref", JSON.stringify({ ...issue, url: "https://example.org/?private" })],
    ] as const) {
      const result = await invoke(...publish, flag, value);
      expect(result.code).toBe(1);
      expect(result.err).toContain(flag);
      expect(requests()).toBe(0);
    }
    for (const [flag, ref] of [
      ["--issue-ref", issue],
      ["--pr-ref", pr],
    ] as const) {
      const before = requests();
      const result = await invoke(...publish, "--session", "given", flag, JSON.stringify(ref));
      expect(result.code).toBe(1);
      expect(result.err).toContain("No publish was sent");
      expect(requests()).toBeGreaterThan(before);
      expect(calls).toEqual([]);
    }
  } finally {
    close();
  }
}, 30000);

test("publish requires support for each supplied field and sends only the requested reference", async () => {
  const { invoke, publish, calls, close } = publishFixture({
    issueRef: {
      type: "object",
      properties: { namespace: { type: "string" }, id: { type: "string" } },
      required: ["namespace", "id"],
    },
  });
  try {
    const issueRef = { namespace: "linear/workspace", id: "BUS-5" };
    const send = (issue: object) =>
      invoke(...publish, "--session", "given", "--issue-ref", JSON.stringify(issue));
    const refused = await send({ ...issueRef, url: "https://example.org/BUS-5" });
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("No publish was sent");
    expect(calls).toEqual([]);
    expect((await send(issueRef)).code).toBe(0);
    expect(calls).toEqual([
      {
        name: "bus_publish",
        arguments: {
          from: "fixture/from",
          to: ["fixture/to"],
          body: "hello",
          session: "given",
          issueRef,
        },
      },
    ]);
  } finally {
    close();
  }
}, 30000);

test("explicit callers publish once despite a new wake standing and inherited ids", async () => {
  const { invoke, publish, calls, requests, close } = publishFixture();
  try {
    expect(await invoke("initialize-installation")).toEqual({ code: 0, out: "", err: "" });
    expect((await invoke(...publish, "--session", "")).code).toBe(1);
    expect(requests()).toBe(0);
    for (const [args, session] of [
      [["--session", "given"], "given"],
      [["--runtime", "claude", "--session", "given"], "given"],
      [["--runtime", "codex"], "codex-id"],
    ] as const) {
      expect(await invoke(...publish, ...args)).toEqual({
        code: 0,
        out: "committed\n",
        err: "fixture/to: future-state at t=7\n3 more not listed at t=7\n",
      });
      expect(calls.splice(0)).toEqual([
        {
          name: "bus_publish",
          arguments: { from: "fixture/from", to: ["fixture/to"], body: "hello", session },
        },
      ]);
    }
  } finally {
    close();
  }
}, 30000);

test("a legacy publish without a reply offers inspection only", async () => {
  const { invoke, publish, calls, close } = publishFixture({}, "bin", null);
  try {
    const lost = await invoke(...publish, "--session", "given");
    expect(lost.code).toBe(1);
    expect(lost.out).toBe("");
    expect(lost.err).toMatch(/history/i);
    expect(lost.err).not.toContain("--operation");
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty("arguments.operation");
  } finally {
    close();
  }
}, 30000);

test("station CLI refuses an unsupported retry before dispatch and has no writer commands", async () => {
  const { invoke, publish, calls, requests, close } = publishFixture(undefined, "station-bin");
  try {
    const help = await invoke("--help");
    expect(help.code).toBe(0);
    expect(help.out).toContain("verify-station-binding");
    expect(help.out).toContain("compact-context");
    expect(help.out).toContain("claude-wake");
    expect(help.out).not.toMatch(
      /initialize-installation|bind-existing-ledger|verify-serve-binding|codex-path|check-desktop-routes|\brex\b/
    );
    expect((await invoke(...publish, "--session", "")).code).toBe(1);
    expect(requests()).toBe(0);

    const operation = Bun.randomUUIDv7();
    const refused = await invoke(...publish, "--session", "given", "--operation", operation);
    expect(refused.code).toBe(1);
    expect(refused.out).toBe("");
    expect(refused.err).toContain("No publish was sent");
    expect(calls).toEqual([]);
  } finally {
    close();
  }
}, 30000);

test("a different publication ID requires inspection before another send", async () => {
  const operation = Bun.randomUUIDv7();
  const reported = Bun.randomUUIDv7();
  const { invoke, publish, calls, close } = publishFixture(
    { operation: { type: "string" } },
    "station-bin",
    reported
  );
  try {
    const result = await invoke(...publish, "--session", "given", "--operation", operation);
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain(operation);
    expect(result.err).toContain(reported);
    expect(result.err).toMatch(/do not resend/i);
    expect(calls).toEqual([
      {
        name: "bus_publish",
        arguments: {
          from: "fixture/from",
          to: ["fixture/to"],
          body: "hello",
          session: "given",
          operation,
        },
      },
    ]);
  } finally {
    close();
  }
}, 30000);
