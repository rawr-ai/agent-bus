import { expect } from "bun:test";
import { Effect, Schema } from "effect";
import type { modernHttp } from "../scripts/private-modern-http.ts";

/** One disposable writer. Publish orientation before the reader joins so only the direct mail wakes it. */
export function participantProof(client: ReturnType<typeof modernHttp>) {
  const call = (name: string, args: object) =>
    Effect.promise(() => client.callTool({ name, arguments: args }));
  const ok = (name: string, args: object) =>
    Effect.gen(function* () {
      const reply = yield* call(name, args);
      if (reply.isError || !reply.structuredContent) throw new Error(`${name} did not succeed`);
      return reply.structuredContent;
    });
  const refused = (name: string, args: object) =>
    Effect.gen(function* () {
      const reply = yield* call(name, args);
      expect(reply.isError).toBe(true);
      return JSON.stringify(reply.content);
    });

  return Effect.gen(function* () {
    expect(yield* refused("bus_wake", {})).toContain("$CLAUDE_CODE_SESSION_ID");
    const cwd = "/workspace/project";
    const publisher = { from: "fixture/publisher", session: "publisher-session" };
    yield* ok("bus_join", {
      address: publisher.from,
      session: publisher.session,
      runtime: "other",
      cwd,
    });
    const directory = Bun.randomUUIDv7();
    const bulletin = Bun.randomUUIDv7();
    expect(
      yield* ok("bus_directory", {
        ...publisher,
        operation: directory,
        expected: null,
        audience: ["fixture/observer"],
        directory: {
          id: "project",
          name: "Project",
          aliases: [cwd],
          concerns: [{ id: "delivery", name: "Delivery", topic: "delivery" }],
        },
      })
    ).toMatchObject({ status: "APPLIED", revision: directory });
    expect(
      yield* ok("bus_bulletin", {
        ...publisher,
        operation: bulletin,
        expected: null,
        scope: { kind: "programme" },
        action: "publish",
        body: "Fixture handoff",
      })
    ).toMatchObject({ status: "APPLIED", revision: bulletin });

    const address = "fixture/reader";
    const original = { address, session: "reader-original" };
    const successor = { address, session: "reader-successor" };
    const joining = { runtime: "claude", cwd, orient: true };
    const joined = yield* ok("bus_join", { ...original, ...joining });
    const orientation = {
      status: "COMPLETE",
      programme: { revision: bulletin, body: "Fixture handoff" },
    };
    expect(joined.orientation).toMatchObject({
      ...orientation,
      selection: { state: "SELECTED", basis: "alias", directory: "project" },
    });
    expect(yield* ok("bus_orient", { directory: "project", concern: "delivery" })).toMatchObject({
      ...orientation,
      directory: { revision: directory },
      concern: { id: "delivery", state: "REGISTERED" },
    });

    expect(
      yield* ok("bus_activity", {
        ...original,
        operation: Bun.randomUUIDv7(),
        activity: "inactive",
      })
    ).toMatchObject({ status: "APPLIED", activity: "inactive" });
    const operation = Bun.randomUUIDv7();
    const mail = { ...publisher, operation, to: [address], body: "Direct handoff" };
    const sent = yield* ok("bus_publish", mail);
    expect(sent).toMatchObject({ id: operation, ts: expect.any(String) });
    expect(yield* ok("bus_publish", mail)).toMatchObject({
      id: operation,
      ts: sent.ts,
      replayed: true,
    });

    const observed = yield* ok("bus_observe_wake", original);
    expect(observed).toMatchObject({
      ready: true,
      news: true,
      nextCoverage: { rung: [operation] },
      binding: { ...original, runtime: "claude" },
    });
    const expectedBinding = observed.binding;
    expect(yield* ok("bus_check_wake_binding", { ...original, expectedBinding })).toMatchObject({
      binding: expectedBinding,
    });

    // No rejoin occurred, so the first join in the observed run is still the holder.
    const { run: holder } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ run: Schema.String })
    )(expectedBinding);
    const claim = { ...successor, ...joining };
    const reason = yield* refused("bus_join", claim);
    expect(reason).toContain(holder);
    expect(reason).not.toContain(original.session);
    expect(yield* ok("bus_takeover", { ...claim, holder })).toMatchObject({
      address,
      cursor: joined.cursor,
      orientation,
    });
    const owned = (session: string) => ok("bus_owned_addresses", { session, runtime: "claude" });
    expect(yield* owned(original.session)).toEqual({ addresses: [] });
    expect(yield* owned(successor.session)).toEqual({ addresses: [address] });
    expect(yield* refused("bus_check_wake_binding", { ...successor, expectedBinding })).toContain(
      "binding is stale"
    );

    expect(yield* ok("bus_wake", { session: successor.session })).toEqual({
      addresses: [address],
      owns: true,
      superseded: false,
    });
    expect(yield* ok("bus_read", successor)).toMatchObject({
      messages: [{ id: operation, from: publisher.from, body: mail.body }],
    });
    expect(yield* ok("bus_leave", successor)).toEqual({ address });
    expect(yield* owned(successor.session)).toEqual({ addresses: [] });
  });
}
