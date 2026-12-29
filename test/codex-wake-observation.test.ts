import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";

const thread = "00000000-0000-4000-8000-000000000001";
const turn = "00000000-0000-4000-8000-000000000002";
const other = "00000000-0000-4000-8000-000000000003";
const status = (type: string, activeFlags?: ReadonlyArray<string>, id = thread) => ({
  id: 2,
  result: { thread: { id, status: { type, activeFlags }, turns: [] } },
});
const ended = (state: string, codexErrorInfo: string) => ({
  method: "turn/completed",
  params: {
    threadId: thread,
    turn: {
      id: turn,
      status: state,
      items: [],
      error: { message: "private error text", codexErrorInfo },
    },
  },
});

const inspect = (input: unknown, ...args: ReadonlyArray<string>): unknown => {
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "../scripts/inspect-codex-wake.ts"),
      "--thread",
      thread,
      "--synthetic",
      ...args,
    ],
    { stdin: Buffer.from(input === undefined ? "" : JSON.stringify(input)) }
  );
  expect(exitCode).toBe(0);
  expect(stderr.toString()).toBe("");
  expect(stdout.toString()).not.toContain("private error text");
  return JSON.parse(stdout.toString());
};

test("an identified owner's observed idle, running and waiting are distinct", () => {
  expect(inspect(status("idle"), "--owner")).toMatchObject({ runtime: "idle" });
  expect(inspect(status("active", []), "--owner")).toMatchObject({ runtime: "running" });
  expect(inspect(status("active", ["waitingOnApproval", "waitingOnUserInput"]), "--owner")).toEqual(
    {
      observer: "owner-confirmed-by-operator",
      synthetic: true,
      runtime: "waiting",
      waitingFor: ["waitingOnApproval", "waitingOnUserInput"],
    }
  );
});

test("no reply from an identified holder is not evidence it released the thread", () => {
  expect(inspect(undefined, "--owner")).toMatchObject({ runtime: "unverified" });
  expect(
    inspect({ id: 2, error: { code: -32600, message: "already has an active writer" } })
  ).toMatchObject({
    runtime: "unverified",
  });
});

test("an inaccessible Desktop cannot be inferred from another observer or a different thread", () => {
  expect(inspect(status("notLoaded"))).toEqual({
    observer: "independent",
    synthetic: true,
    runtime: "unverified",
  });
  expect(inspect(status("idle"))).toMatchObject({ runtime: "unverified" });
  expect(inspect(status("idle", undefined, other), "--owner")).toMatchObject({
    runtime: "unverified",
  });
});

test("a projected interruption is not a matched terminal budget decision", () => {
  const projected = {
    id: 2,
    result: {
      thread: {
        id: thread,
        status: { type: "notLoaded" },
        turns: [{ id: turn, status: "interrupted" }],
      },
    },
  };
  expect(inspect(projected, "--turn", turn, "--owner")).toMatchObject({ turn: "unverified" });
  expect(
    inspect(ended("failed", "sessionBudgetExceeded"), "--turn", turn, "--owner")
  ).toMatchObject({
    turn: "failed",
    error: "session-budget",
  });
});

test("an exact synthetic provider-limit record is not proof of quota on the intended route", () => {
  const limit = ended("failed", "usageLimitExceeded");
  expect(inspect(limit, "--turn", turn, "--owner")).toEqual({
    observer: "owner-confirmed-by-operator",
    synthetic: true,
    turn: "failed",
    error: "limit-reported",
  });
  expect(inspect(limit, "--turn", other, "--owner")).toMatchObject({ turn: "unverified" });
  expect(inspect({ ...limit, method: "error" }, "--turn", turn, "--owner")).toMatchObject({
    turn: "unverified",
  });
});

test("an exact policy-refusal record is distinct from a limit or a model access error", () => {
  expect(inspect(ended("failed", "inferenceHookDenied"), "--turn", turn, "--owner")).toMatchObject({
    turn: "failed",
    error: "policy-refusal",
  });
  expect(inspect(ended("failed", "modelNotFound"), "--turn", turn, "--owner")).toMatchObject({
    turn: "failed",
    error: "model-not-found",
  });
});

test("only an owner's exact user input matches one of two identical reminders", () => {
  const text = 'private error text — "read"';
  const part = { type: "text", text, text_elements: [] };
  const item = { type: "userMessage", id: other, clientId: Bun.randomUUIDv7(), content: [part] };
  const params = { threadId: thread, turnId: turn, item };
  const event = { method: "item/started", params };
  const reference = (client: string, id = thread) =>
    createHash("sha256")
      .update(JSON.stringify(["agent-bus.codex.add.v1", id, client, text]))
      .digest("hex");
  const args = ["--turn", turn, "--match"];
  const first = reference(item.clientId);
  const match = (input: unknown, ref = first) => inspect(input, "--owner", ...args, ref);
  const owner = { observer: "owner-confirmed-by-operator", synthetic: true };
  const matched = { ...owner, nudgeInput: "matched" };
  expect(match(event)).toEqual(matched);
  const startedAtMs = 1_790_000_000_000;
  const completedAtMs = startedAtMs + 1;
  const started = {
    method: "item/started",
    emittedAtMs: startedAtMs,
    params: { ...params, startedAtMs, item: { ...item, startedAtMs, completedAtMs: null } },
  };
  const completed = {
    method: "item/completed",
    emittedAtMs: completedAtMs,
    params: {
      ...params,
      completedAtMs,
      contentTokenCount: null,
      item: { ...item, startedAtMs, completedAtMs },
    },
  };
  expect([match(started), match(completed)]).toEqual([matched, matched]);

  const second = { ...item, clientId: Bun.randomUUIDv7() };
  const reminder = { ...event, params: { ...params, item: second } };
  expect(match(reminder, reference(second.clientId))).toEqual(matched);
  const unverified = { ...owner, nudgeInput: "unverified" };
  const sibling = { ...event, params: { ...params, threadId: other } };
  expect(match(sibling, reference(item.clientId, other))).toEqual(unverified);
  for (const input of [
    reminder,
    { ...event, params: { ...params, turnId: other } },
    {
      ...event,
      params: { ...params, item: { ...item, content: [{ ...part, text: text + " " }] } },
    },
    { ...event, params: { ...params, item: { ...item, content: [part, part] } } },
    {
      ...event,
      params: { ...params, item: { ...item, content: [{ ...part, text_elements: [{}] }] } },
    },
    { ...event, method: "turn/completed" },
  ])
    expect(match(input)).toEqual(unverified);
  expect(inspect(event, ...args, first)).toEqual({
    observer: "independent",
    synthetic: true,
    nudgeInput: "unverified",
  });
});
