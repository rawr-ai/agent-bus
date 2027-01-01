#!/usr/bin/env -S bun --no-env-file
import { defaultCodex } from "@agent-bus/native/providers/codex/helper";
import { defined } from "@agent-bus/protocol/commands";
import { BUILD } from "@agent-bus/protocol/version";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, Layer, Logger, Option } from "effect";
import { CliOutput, Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import type { OperatorCommands } from "../cli";
import { fail, participantCommands, port } from "./participant-commands";

const endpoint = `http://127.0.0.1:${port}/mcp`;

// Load a process only after its command parses. Hooks stay on their latency-sensitive path.
const writer = Effect.promise(() => import("./serve"));
const operator = <K extends keyof OperatorCommands>(command: K, input: OperatorCommands[K]) =>
  Effect.flatMap(
    Effect.promise(() => import("../cli")),
    (app) => app.runInstallation(command, input)
  );

const codexPath = Command.make("codex-path", {}, () => Console.log(defaultCodex())).pipe(
  Command.withDescription("Print the default Codex helper path for this Bus installation")
);

const checkDesktopRoutes = Command.make(
  "check-desktop-routes",
  {
    routes: Flag.String("routes").pipe(
      Flag.withDescription("Absolute path to the complete proposed Desktop route file")
    ),
  },
  ({ routes }) =>
    Effect.gen(function* () {
      const { checkDesktopFiles } = yield* Effect.promise(() => import("./installation"));
      yield* checkDesktopFiles(routes);
      yield* Console.log("Desktop route files are consistent. Live admission was not checked.");
    })
).pipe(
  Command.withDescription("Check Desktop routes against local enrollment without activating them")
);

const serve = Command.make(
  "serve",
  {
    codex: Flag.String("codex").pipe(
      Flag.withDescription(
        "The Codex CLI whose app-server queues nudges (default: the Bus release's pinned CLI)"
      ),
      Flag.optional
    ),
  },
  (input) => Effect.flatMap(writer, (actions) => actions.serve(input, port))
).pipe(
  Command.withDescription(
    `Run this machine's bus: MCP over HTTP at ${endpoint}, and native delivery to this installation's Codex and Claude peers (run one per machine)`
  )
);

const rexTopic = Flag.String("topic").pipe(
  Flag.withDescription("Case-sensitive Bus topic, with or without a leading #")
);
const rexSession = Flag.String("session").pipe(
  Flag.withDescription("Full existing Rex session ID (session:<uuid>)")
);
const rexOperation = Flag.String("operation").pipe(
  Flag.withDescription("A lowercase UUID (v4 or v7) that identifies one link and all its retries")
);
const rex = Command.make("rex").pipe(
  Command.withDescription(
    "Manage private links between topics and existing Rex sessions on this installation"
  ),
  Command.withSubcommands([
    Command.make(
      "enroll",
      {
        socket: Flag.String("socket").pipe(
          Flag.withDescription("Absolute path to the private Unix socket of a running Rex server")
        ),
      },
      (input) => operator("rex-enroll", input)
    ).pipe(
      Command.withDescription("Enroll the local Rex host once using the installed rex command")
    ),
    Command.make(
      "link",
      { topic: rexTopic, session: rexSession, operation: rexOperation },
      (input) => operator("rex-link", input)
    ).pipe(
      Command.withDescription(
        "Link a topic and a session. Reuse the same operation only for the same pair."
      )
    ),
    Command.make(
      "inspect",
      {
        topic: Flag.optional(rexTopic),
        session: Flag.optional(rexSession),
        operation: Flag.optional(rexOperation),
      },
      (input) =>
        operator(
          "rex-inspect",
          defined({
            topic: Option.getOrUndefined(input.topic),
            session: Option.getOrUndefined(input.session),
            operation: Option.getOrUndefined(input.operation),
          })
        )
    ).pipe(Command.withDescription("Look up a link by exactly one topic, session or operation")),
    Command.make("retire", { operation: rexOperation }, (input) =>
      operator("rex-retire", input)
    ).pipe(
      Command.withDescription(
        "Retire the recorded link by operation. Leave the Rex session and Bus topic alone."
      )
    ),
  ])
);

const verifyServeBinding = Command.make(
  "verify-serve-binding",
  {
    allowFirstCreate: Flag.Boolean("allow-first-create").pipe(
      Flag.withDescription("Also recognize a local, unspent targeted first-create reservation"),
      Flag.withDefault(false)
    ),
    expectedRecoveryHead: Flag.Int("expected-recovery-head").pipe(Flag.optional),
    expectedRecoveryCommit: Flag.String("expected-recovery-commit").pipe(Flag.optional),
  },
  (input) =>
    operator("verify", {
      allowFirstCreate: input.allowFirstCreate,
      ...defined({
        expectedRecoveryHead: Option.getOrUndefined(input.expectedRecoveryHead),
        expectedRecoveryCommit: Option.getOrUndefined(input.expectedRecoveryCommit),
      }),
    })
).pipe(
  Command.withDescription("Check the local serving binding without creating or starting anything")
);

const bindExistingLedger = Command.make(
  "bind-existing-ledger",
  {
    expectedInstallation: Flag.String("expected-installation"),
    expectedIncarnation: Flag.String("expected-incarnation"),
    expectedHead: Flag.Int("expected-head"),
    expectedCommit: Flag.String("expected-commit"),
  },
  (input) => operator("attach", input)
).pipe(
  Command.withDescription(
    "Bind a newly initialized installation to an independently pinned existing ledger"
  )
);

const initialize = Command.make(
  "initialize-installation",
  {
    flureeUrl: Flag.String("fluree-url").pipe(
      Flag.withDescription("Exact intended Fluree origin for a new installation"),
      Flag.optional
    ),
    flureeLedger: Flag.String("fluree-ledger").pipe(
      Flag.withDescription("Exact intended Fluree ledger for a new installation"),
      Flag.optional
    ),
  },
  (input) =>
    operator(
      "initialize",
      defined({
        flureeUrl: Option.getOrUndefined(input.flureeUrl),
        flureeLedger: Option.getOrUndefined(input.flureeLedger),
      })
    )
).pipe(
  Command.withDescription(
    "Create this bus installation's native delivery identity once; do not replace an existing identity"
  )
);

const prepareStation = Command.make("prepare-station", {}, () =>
  Effect.gen(function* () {
    const app = yield* Effect.promise(() => import("../cli"));
    yield* Console.log(yield* app.stationInstallation("prepare"));
  })
).pipe(Command.withDescription("Reserve a new manual station identity for operator pairing"));

const claimStation = Command.make("claim-station", {}, () =>
  Effect.flatMap(
    Effect.promise(() => import("../cli")),
    (app) => app.stationInstallation("claim").pipe(Effect.asVoid)
  )
).pipe(
  Command.withDescription("Verify the paired authority and claim the reserved manual station")
);

const cli = Command.make("agent-bus").pipe(
  Command.withDescription("Pub/sub message bus between Claude and Codex sessions"),
  Command.withSubcommands([
    serve,
    codexPath,
    checkDesktopRoutes,
    rex,
    verifyServeBinding,
    bindExistingLedger,
    initialize,
    prepareStation,
    claimStation,
    ...participantCommands,
  ])
);

Command.run(cli, { version: BUILD }).pipe(
  // Keep failed checks off stdout and avoid echoing private arguments on parse errors.
  Effect.provideService(CliOutput.Presenter, {
    present: (event) =>
      event._tag === "InvalidInvocation" && event.commandPath.at(-1) === checkDesktopRoutes.name
        ? Console.error("Usage: agent-bus check-desktop-routes --routes <absolute path>")
        : CliOutput.defaultPresenter.present(event),
  }),
  // A refused or failed bus call, a missing store or an incomplete installation is an
  // answer, not a crash:
  // its message alone, and status 1.
  Effect.catchTags({
    BusCallError: fail,
    LedgerError: fail,
    NoStore: fail,
    InstallationError: fail,
  }),
  Effect.provide(Layer.mergeAll(BunServices.layer, FetchHttpClient.layer)),
  Effect.provide(Layer.succeed(Logger.LogToStderr)(true)),
  BunRuntime.runMain
);
