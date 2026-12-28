import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import type { ReadableStreamDefaultReader } from "node:stream/web";
import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Effect, Schema } from "effect";
import type { RexEndpoint, RexObserver } from "../../contract.ts";
import { rexResource } from "../../runtime.ts";

// Keep the inventory and view inside a single CLI connection. Only the fixed
// script runs. Arguments are data, and no preferred session can be substituted.
const inspect = `
local r = rex.args
local p = assert(rex.call("server.whoami")).principal
assert(p.kind == "peer" and p.transport == "unix" and p.uid == r.uid)
local s = assert(rex.call("server.status"))
assert(type(s.host_id) == "string" and s.host_id ~= "")
assert(type(s.instance_id) == "string" and s.instance_id ~= "")
if r.session then
  assert(s.host_id == r.host)
  local b = assert(rex.call("session.bootstrap", {
    event_scope = "session", attach_session_ids = {r.session}
  }))
  assert(b.server_status.host_id == s.host_id and b.server_status.instance_id == s.instance_id)
  assert(b.selected_session == nil or b.selected_session == rex.json.null)
  local a = b.attached_sessions
  local k, item = next(a)
  assert(k == 1 and next(a, k) == nil)
  assert(item.session.session_id == r.session and item.view.session_id == r.session)
  local n = item.view.revision
  assert(type(n) == "number" and n >= 0 and n <= 9007199254740991 and n == math.floor(n))
end
return {host = s.host_id, instance = s.instance_id, session = r.session or ""}
`;

const id = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/));
const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ host: id, instance: id, session: Schema.String })),
  { onExcessProperty: "error" }
);
const fullSession = /^session:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
type Program = Pick<RexEndpoint, "executable" | "socket">;

function check({ executable, socket }: Program, uid: number) {
  if (
    basename(executable) !== "rex" ||
    realpathSync(executable) !== executable ||
    realpathSync(socket) !== socket ||
    /[?#%\x00-\x1f]/.test(socket)
  )
    return;
  const cli = lstatSync(executable);
  const dir = lstatSync(dirname(socket));
  const file = lstatSync(socket);
  if (
    !cli.isFile() ||
    (cli.uid !== uid && cli.uid !== 0) ||
    cli.mode & 0o022 ||
    !dir.isDirectory() ||
    dir.uid !== uid ||
    (dir.mode & 0o777) !== 0o700 ||
    !file.isSocket() ||
    file.uid !== uid ||
    (file.mode & 0o777) !== 0o600
  )
    return;
  return [cli, dir, file].map((s) => `${s.dev}:${s.ino}`).join("/");
}

async function bounded(reader: ReadableStreamDefaultReader<Uint8Array>, limit: number) {
  const bytes = new Uint8Array(limit);
  let used = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used));
    if (value.length > limit - used) throw new Error("Unexpected Rex output");
    bytes.set(value, used);
    used += value.length;
  }
}

function query(program: Program, target?: { host: string; session: string }) {
  return Effect.acquireUseRelease(
    Effect.try(() => {
      const uid = process.getuid?.();
      if (uid === undefined || uid !== process.geteuid?.()) return;
      const before = check(program, uid);
      if (!before) return;
      const child = Bun.spawn(
        [
          program.executable,
          "-S",
          "unix://" + program.socket,
          "--autostart=false",
          "--timeout",
          "3s",
          "--color",
          "never",
          "do",
          "-e",
          inspect,
          "--args",
          JSON.stringify({ uid, ...target }),
          "--json",
        ],
        {
          cwd: "/",
          env: { HOME: "/var/empty", PATH: "/usr/bin:/bin" },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        }
      );
      return { child, out: child.stdout.getReader(), err: child.stderr.getReader(), before, uid };
    }),
    (client) =>
      Effect.tryPromise(async () => {
        if (!client) return;
        const { child, out, err, before, uid } = client;
        const [exit, text] = await Promise.all([child.exited, bounded(out, 512), bounded(err, 0)]);
        if (exit !== 0 || child.signalCode || check(program, uid) !== before) return;
        const reply = decode(text);
        if (reply.session !== (target?.session ?? "") || (target && reply.host !== target.host))
          return;
        return reply;
      }).pipe(Effect.timeout("4 seconds")),
    (client) =>
      Effect.promise(async () => {
        if (!client) return;
        const { child, out, err } = client;
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        } finally {
          await Promise.allSettled([child.exited, out.cancel(), err.cancel()]);
        }
      })
  ).pipe(Effect.orElseSucceed(() => undefined));
}

export function rexObserver(): RexObserver {
  return {
    identify: Effect.fnUntraced(function* (socket) {
      const program = yield* Effect.try(() => {
        if (!isAbsolute(socket) || !lstatSync(socket).isSocket()) return;
        const rex = Bun.which("rex");
        if (rex) return { executable: realpathSync(rex), socket: realpathSync(socket) };
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (!program) return;
      const reply = yield* query(program);
      if (reply) return { ...program, host: reply.host };
    }),
    observe: Effect.fnUntraced(function* (endpoint, session) {
      if (!fullSession.test(session)) return;
      const reply = yield* query(endpoint, { host: endpoint.host, session });
      return reply?.instance;
    }),
  };
}

export const rexProvider = () =>
  defineRuntimeProvider({
    id: "bus.native.rex.cli",
    title: "Rex CLI",
    provides: rexResource,
    requires: [],
    build: () =>
      providerFx.acquireRelease({
        acquire: Effect.sync(rexObserver),
        release: () => Effect.void,
      }),
  });
