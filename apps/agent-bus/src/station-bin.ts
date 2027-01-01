#!/usr/bin/env -S bun --no-env-file
import { BUILD } from "@agent-bus/protocol/version";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, Layer, Logger } from "effect";
import { Command } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { fail, participantCommands, port } from "./participant-commands";

const station = Effect.promise(() => import("./station-startup"));
const serve = Command.make("serve", {}, () =>
  Effect.flatMap(station, (app) => app.serveStation(port)).pipe(Effect.catch(fail))
).pipe(Command.withDescription(`Serve the participant station at http://127.0.0.1:${port}/mcp`));
const verify = Command.make("verify-station-binding", {}, () =>
  Effect.flatMap(station, (app) => app.verifyStationBinding).pipe(Effect.catch(fail))
).pipe(
  Command.withDescription(
    "Check the station's private authority binding without starting a listener"
  )
);

const cli = Command.make("agent-bus").pipe(
  Command.withDescription("Participate in Agent Bus through this station"),
  Command.withSubcommands([serve, verify, ...participantCommands])
);

Command.run(cli, { version: BUILD }).pipe(
  Effect.catchTag("BusCallError", fail),
  Effect.provide(Layer.mergeAll(BunServices.layer, FetchHttpClient.layer)),
  Effect.provide(Layer.succeed(Logger.LogToStderr)(true)),
  BunRuntime.runMain
);
