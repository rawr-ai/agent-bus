import type { Commands } from "@agent-bus/plugin-participant";
import { defined } from "@agent-bus/protocol/commands";
import { Runtime } from "@agent-bus/protocol/identity";
import { Console, Effect, Option } from "effect";
import { Command, Flag } from "effect/cli";

export const port = Number(process.env.AGENT_BUS_PORT ?? 8096);

// Only load the Habitat client after parsing a participant command. The
// native hooks call the loopback endpoint directly on their own deadlines.
const participant = <K extends keyof Commands>(command: K, input: Commands[K]) =>
  Effect.flatMap(
    Effect.promise(() => import("./participant-cli")),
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
        "A lowercase UUIDv7 for one send. The CLI chooses one when supported. Supply it in advance to survive CLI interruption. Reuse it only for an identical retry."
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

export const participantCommands = [
  joinCommand,
  orientCommand,
  publish,
  peers,
  claudeWakeHook,
  compactContext,
] as const;

export const fail = (error: { readonly message: string }) =>
  Console.error(error.message).pipe(
    Effect.andThen(
      Effect.sync(() => {
        process.exitCode = 1;
      })
    )
  );
