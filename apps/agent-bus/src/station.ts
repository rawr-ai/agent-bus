import { timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readPrivateInstallationRecord } from "@agent-bus/installation-files/private-record";
import { BUILD } from "@agent-bus/protocol/version";
import { BunHttpServer } from "@effect/platform-bun";
import { Cause, type Context, Effect, Exit, Layer, Scope } from "effect";
import { McpProtocol, McpServer } from "effect/ai";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { IDLE_TIMEOUT_SECONDS } from "./listener";

export interface Station {
  readonly root: string;
  readonly installation: string;
  readonly peer: string;
}

interface StationEndpoint extends Station {
  readonly instructions: string;
  readonly caller: (installation: string) => Context.Context<never>;
}

const path = "/station/v1/mcp";
const protocol = McpProtocol.v2026_07_28;

// A station key is independent of the database token and the old paired scan key.
// Reopen on each request so revocation applies even on an existing connection.
async function credential({ root, peer }: Station) {
  const directory = lstatSync(root);
  const file = join(root, `${peer}.key`);
  const uid = process.getuid?.();
  if (
    !directory.isDirectory() ||
    directory.uid !== uid ||
    (directory.mode & 0o777) !== 0o700 ||
    lstatSync(file).uid !== uid
  )
    throw new Error("Invalid station enrollment.");
  const key = (await readPrivateInstallationRecord(file))?.trim();
  if (!key || !/^[0-9a-f]{64}$/.test(key)) throw new Error("Invalid station key.");
  return Buffer.from(`Bearer ${key}`);
}

const admission = (station: StationEndpoint) =>
  HttpRouter.middleware(
    Effect.succeed((next) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const { headers } = request;
        if (
          request.method !== "POST" ||
          request.url !== path ||
          headers.host !== "localhost" ||
          headers.origin !== undefined ||
          headers["mcp-session-id"] !== undefined ||
          headers["mcp-protocol-version"] !== protocol.protocolVersion
        ) {
          return HttpServerResponse.empty({ status: 400 });
        }
        const provided = Buffer.from(headers.authorization ?? "");
        const allowed = yield* Effect.tryPromise(() => credential(station)).pipe(
          Effect.match({
            onFailure: () => false,
            onSuccess: (expected) =>
              provided.length === expected.length && timingSafeEqual(provided, expected),
          })
        );
        if (!allowed) return HttpServerResponse.empty({ status: 403 });
        return yield* Effect.provideContext(next, station.caller(station.peer));
      })
    ),
    { global: true }
  );

/** A separate, stateless MCP surface with the same Habitat service lifetime. */
const mount = <R, E>(station: StationEndpoint, registrations: Layer.Layer<never, E, R>) =>
  Effect.gen(function* () {
    const unix = join(station.root, "bus.sock");
    if (
      !isAbsolute(station.root) ||
      Buffer.byteLength(unix) > 103 ||
      station.installation === station.peer ||
      lstatSync(unix, { throwIfNoEntry: false })
    ) {
      return yield* Effect.die(new Error("Invalid or occupied station socket."));
    }
    yield* Effect.tryPromise(() => credential(station)).pipe(
      Effect.catch(() => Effect.die(new Error("Cannot verify station enrollment.")))
    );
    const endpoint = McpServer.layerHttp({
      name: "agent-bus",
      version: BUILD,
      instructions: station.instructions,
      path,
      protocols: [protocol],
      allowSubscriptions: false,
      registrations,
    });
    yield* Layer.build(
      HttpRouter.serve(Layer.mergeAll(endpoint, admission(station)), {
        disableLogger: true,
      }).pipe(
        Layer.provide(
          BunHttpServer.layer({
            unix,
            development: false,
            maxRequestBodySize: 64 * 1024,
            idleTimeout: IDLE_TIMEOUT_SECONDS,
            gracefulShutdownTimeout: "2 seconds",
          })
        ),
        Layer.fresh
      )
    );
    chmodSync(unix, 0o600);
  });

// A bad enrollment or a stale path closes only this optional route. Close
// partial acquisitions immediately and preserve cancellation of the writer.
export const listenStation = <R, E>(
  station: StationEndpoint,
  registrations: Layer.Layer<never, E, R>,
  parent: Scope.Scope
) =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(parent);
    yield* mount(station, registrations).pipe(
      Scope.provide(scope),
      Effect.catchCause((cause) =>
        Scope.close(scope, Exit.failCause(cause)).pipe(
          Effect.andThen(
            Cause.hasInterrupts(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning(
                  "Private station unavailable. Check enrollment and the station socket before restarting the writer."
                )
          )
        )
      )
    );
  });
