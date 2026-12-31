import { timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { ServeBinding } from "@agent-bus/installation-files/contract";
import { BUILD } from "@agent-bus/protocol/version";
import { BunHttpServer } from "@effect/platform-bun";
import { Cause, type Context, Effect, Exit, Layer, Scope } from "effect";
import { McpProtocol, McpServer } from "effect/ai";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { IDLE_TIMEOUT_SECONDS } from "./listener";

import {
  credential,
  expectedTarget,
  serverIdentity,
  stationHost,
  stationPath,
  stationRequestBytes,
  targetHeader,
} from "./station-transport";

export interface Station {
  readonly root: string;
  readonly binding: ServeBinding;
  readonly peer: string;
}

interface StationEndpoint extends Station {
  readonly instructions: string;
  readonly caller: (installation: string) => Context.Context<never>;
}

const protocol = McpProtocol.v2026_07_28;

// Removing an enrollment closes the next request even on an existing link.
const admission = (station: StationEndpoint, expected: string) =>
  HttpRouter.middleware(
    Effect.succeed((next) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const { headers } = request;
        if (
          request.method !== "POST" ||
          request.url !== stationPath ||
          headers.host !== stationHost ||
          headers.origin !== undefined ||
          headers["mcp-session-id"] !== undefined ||
          headers["mcp-protocol-version"] !== protocol.protocolVersion
        ) {
          return HttpServerResponse.empty({ status: 400 });
        }
        const provided = Buffer.from(headers.authorization ?? "");
        const allowed = yield* Effect.tryPromise(async () =>
          Buffer.from(await credential(station.root, station.peer))
        ).pipe(
          Effect.match({
            onFailure: () => false,
            onSuccess: (bearer) =>
              provided.length === bearer.length && timingSafeEqual(provided, bearer),
          })
        );
        if (!allowed) return HttpServerResponse.empty({ status: 403 });
        if (headers[targetHeader] !== expected) return HttpServerResponse.empty({ status: 412 });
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
      lstatSync(unix, { throwIfNoEntry: false })
    ) {
      return yield* Effect.die(new Error("Invalid or occupied station socket."));
    }
    const expected = expectedTarget({
      ...station.binding,
      authority: station.binding.installation,
      station: station.peer,
    });
    const tls = yield* Effect.tryPromise(async () => {
      await credential(station.root, station.peer);
      return serverIdentity(station.root);
    }).pipe(Effect.catch(() => Effect.die(new Error("Cannot verify station enrollment."))));
    const endpoint = McpServer.layerHttp({
      name: "agent-bus",
      version: BUILD,
      instructions: station.instructions,
      path: stationPath,
      protocols: [protocol],
      allowSubscriptions: false,
      registrations,
    });
    yield* Layer.build(
      HttpRouter.serve(Layer.mergeAll(endpoint, admission(station, expected)), {
        disableLogger: true,
      }).pipe(
        Layer.provide(
          BunHttpServer.layer({
            unix,
            tls,
            development: false,
            maxRequestBodySize: stationRequestBytes,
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
