#!/usr/bin/env -S bun --no-env-file
import { defaultCodex } from "@agent-bus/native/providers/codex/helper";
import { defined } from "@agent-bus/protocol/commands";
import { Runtime } from "@agent-bus/protocol/identity";
import { BUILD } from "@agent-bus/protocol/version";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, Layer, Logger, Option } from "effect";
import { CliOutput, Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import type { Commands, OperatorCommands } from "../cli";

const port = Number(process.env.AGENT_BUS_PORT ?? 8096);
const endpoint = `http://127.0.0.1:${port}/mcp`;

// Load a process only after its command parses. Hooks stay on their latency-sensitive path.
const writer = Effect.promise(() => import("./serve"));
const operator = <K extends keyof OperatorCommands>(command: K, input: OperatorCommands[K]) =>
  Effect.flatMap(
    Effect.promise(() => import("../cli")),
    (app) => app.runInstallation(command, input)
  );
const participant = <K extends keyof Commands>(command: K, input: Commands[K]) =>
  Effect.flatMap(
    Effect.promise(() => import("../cli")),
    (app) => app.run(port, command, input)
  );

const address = Flag.String("address").pipe(Flag.withDescription("Your bus address"));
const session = Flag.String("session").pipe(
  Flag.withDescription(
    "Your session id; defaults by runtime to $CODEX_THREAD_ID, $CLAUDE_CODE_SESSION_ID or $AGENT_BUS_SESSION"
  ),
  Flag.optional
);
const runtimeFlag = Flag.Literals("runtime", Runtime.literals);
const optionalRuntime = runtimeFlag.pipe(
  Flag.withDescription("Your runtime, which picks the session id; defaults to the address's"),
  Flag.optional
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

const joinCommand = Command.make(
  "join",
  {
    address,
    runtime: runtimeFlag,
    session,
    takeover: Flag.String("takeover").pipe(
      Flag.withDescription(
        "Replace an ended session: the holder's join id from the refusal (only when the human says so)"
      ),
      Flag.optional
    ),
    topics: Flag.String("topics").pipe(
      Flag.withDescription("Comma-separated topic names (optional #); an empty string clears them"),
      Flag.optional
    ),
    associations: Flag.String("associations").pipe(
      Flag.withDescription(
        'JSON array of explicit directory/concern associations; [] clears them, e.g. [{"directory":"bus","concerns":["orientation"]}]'
      ),
      Flag.optional
    ),
    orient: Flag.Boolean("orient").pipe(
      Flag.withDescription("Read orientation after the join commits"),
      Flag.withDefault(false)
    ),
    codexThread: Flag.String("codex-thread").pipe(
      Flag.withDescription("Codex thread id the bus wakes"),
      Flag.optional
    ),
    note: Flag.String("note").pipe(Flag.withDescription("What you are working on"), Flag.optional),
    replay: Flag.Boolean("replay").pipe(
      Flag.withDescription("Also deliver messages sent before joining"),
      Flag.withDefault(false)
    ),
  },
  (input) =>
    participant("join", {
      address: input.address,
      runtime: input.runtime,
      cwd: process.cwd(),
      orient: input.orient,
      replay: input.replay,
      ...defined({
        session: Option.getOrUndefined(input.session),
        takeover: Option.getOrUndefined(input.takeover),
        topics: Option.getOrUndefined(input.topics),
        associations: Option.getOrUndefined(input.associations),
        codexThread: Option.getOrUndefined(input.codexThread),
        note: Option.getOrUndefined(input.note),
      }),
    })
).pipe(Command.withDescription("Join the bus as an address, from this directory"));

const orientCommand = Command.make(
  "orient",
  {
    directory: Flag.String("directory").pipe(
      Flag.withDescription("Select a directory by id"),
      Flag.optional
    ),
    concern: Flag.String("concern").pipe(
      Flag.withDescription("Include a selected concern's bulletin"),
      Flag.optional
    ),
    cwd: Flag.String("cwd").pipe(
      Flag.withDescription("Absolute checkout path to discover; defaults to this directory"),
      Flag.optional
    ),
    t: Flag.Int("t").pipe(Flag.withDescription("Historical ledger commit"), Flag.optional),
    candidateCursor: Flag.String("candidate-cursor").pipe(
      Flag.withDescription("Continue candidate discovery at its original cut"),
      Flag.optional
    ),
  },
  (input) =>
    participant("orient", {
      cwd: Option.getOrUndefined(input.cwd) ?? process.cwd(),
      ...defined({
        directory: Option.getOrUndefined(input.directory),
        concern: Option.getOrUndefined(input.concern),
        t: Option.getOrUndefined(input.t),
        candidateCursor: Option.getOrUndefined(input.candidateCursor),
      }),
    })
).pipe(Command.withDescription("Read current orientation without joining or moving a cursor"));

const publish = Command.make(
  "publish",
  {
    from: Flag.String("from"),
    runtime: optionalRuntime,
    session,
    to: Flag.String("to").pipe(Flag.withDescription("Comma-separated addresses, #topics or *")),
    body: Flag.String("body"),
    subject: Flag.String("subject").pipe(Flag.optional),
    replyTo: Flag.String("reply-to").pipe(Flag.optional),
    issueRef: Flag.String("issue-ref").pipe(
      Flag.withDescription(
        `Issue as JSON with optional HTTPS URL, e.g. '{"namespace":"linear/11111111-1111-4111-8111-111111111111","id":"22222222-2222-4222-8222-222222222222"}'`
      ),
      Flag.optional
    ),
    prRef: Flag.String("pr-ref").pipe(
      Flag.withDescription(
        `Pull request as JSON with optional HTTPS URL, e.g. '{"namespace":"github/github.com/org/repo","id":"5"}'`
      ),
      Flag.optional
    ),
    operation: Flag.String("operation").pipe(
      Flag.withDescription(
        "A lowercase UUIDv7 naming this send and its retries; repeat it to retry an unconfirmed send"
      ),
      Flag.optional
    ),
  },
  (input) =>
    participant("publish", {
      from: input.from,
      to: input.to,
      body: input.body,
      ...defined({
        runtime: Option.getOrUndefined(input.runtime),
        session: Option.getOrUndefined(input.session),
        subject: Option.getOrUndefined(input.subject),
        replyTo: Option.getOrUndefined(input.replyTo),
        issueRef: Option.getOrUndefined(input.issueRef),
        prRef: Option.getOrUndefined(input.prRef),
        operation: Option.getOrUndefined(input.operation),
      }),
    })
).pipe(Command.withDescription("Send a message"));

const peers = Command.make("peers", {}, () => participant("peers", {})).pipe(
  Command.withDescription("List joined peers")
);

const claudeWakeHook = Command.make("claude-wake", {}, () =>
  Effect.gen(function* () {
    // An unreadable input is no session: the hook exits quietly.
    const input = yield* Effect.tryPromise(() => Bun.stdin.text()).pipe(
      Effect.orElseSucceed(() => "")
    );
    const { wake } = yield* Effect.promise(() => import("./hooks"));
    const nudge = yield* wake(port, input);
    if (Option.isNone(nudge)) return;
    // An asyncRewake hook that exits 2 wakes the session, which is shown its stderr.
    yield* Console.error(nudge.value);
    process.exitCode = 2;
  })
).pipe(
  Command.withDescription(
    "The Claude Code plugin's asyncRewake hook: wait for new mail for this session's addresses, then wake it (exit 2) with a nudge to read it (reads the hook input on stdin)"
  )
);

const compactContext = Command.make(
  "compact-context",
  { runtime: Flag.Literals("runtime", ["claude", "codex"]) },
  ({ runtime }) =>
    Effect.gen(function* () {
      const { compact } = yield* Effect.promise(() => import("./hooks"));
      const context = yield* compact(port, runtime, () => Bun.stdin.stream());
      if (Option.isSome(context)) yield* Console.log(context.value);
    })
).pipe(
  Command.withDescription(
    "The plugin's synchronous compact hook: recover held addresses and the current-guidance route, without changing bus state"
  )
);

const fail = (error: { readonly message: string }) =>
  Console.error(error.message).pipe(
    Effect.andThen(
      Effect.sync(() => {
        process.exitCode = 1;
      })
    )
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
    joinCommand,
    orientCommand,
    publish,
    peers,
    claudeWakeHook,
    compactContext,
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
