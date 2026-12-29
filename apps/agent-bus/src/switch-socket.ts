import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { SwitchRequest } from "@agent-bus/protocol/switch";
import { Effect, Schema, type Scope } from "effect";

const decode = Schema.decodeUnknownSync(SwitchRequest, { onExcessProperty: "error" });

const maxRequestBodySize = 4096;
const reject = (status: number) => Response.json({ error: "switch request failed" }, { status });

class SwitchSocketError extends Error {
  readonly _tag = "SwitchSocketError";
}

type Dispatch = (request: Request) => Promise<Response | undefined>;
export type SwitchMount = (dispatch: Dispatch) => Effect.Effect<void, never, Scope.Scope>;

async function listen(root: string) {
  const unix = join(root, "control.sock");
  if (!isAbsolute(root) || Buffer.byteLength(unix) > 103)
    throw new SwitchSocketError("Invalid switch socket path");
  const stale = lstatSync(unix, { throwIfNoEntry: false });
  if (stale) {
    if (!stale.isSocket() || stale.uid !== process.getuid?.())
      throw new SwitchSocketError("Unexpected switch socket entry");
    unlinkSync(unix);
  }

  let dispatch: Dispatch | undefined;
  const active = new Set<Promise<unknown>>();
  const server = Bun.serve({
    unix,
    development: false,
    maxRequestBodySize,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/switch" || url.search) return reject(404);
      if (request.method !== "POST") return reject(405);
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? ""))
        return reject(415);

      let input;
      try {
        const body = await request.text();
        if (Buffer.byteLength(body) > maxRequestBodySize) return reject(413);
        input = decode(JSON.parse(body));
        // All keys and values are identifiers. Each extra colon means a duplicate
        // member that JSON.parse would otherwise silently overwrite.
        if (body.split(":").length !== JSON.stringify(input).split(":").length) return reject(400);
      } catch {
        return reject(400);
      }

      if (!dispatch) return reject(503);
      // Only forward the validated command. A lost reply cannot cancel an admitted transition.
      const work = dispatch(
        new Request("http://localhost/switch", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        })
      );
      active.add(work);
      try {
        const reply = await work;
        return reply?.ok ? reply : reject(500);
      } finally {
        active.delete(work);
      }
    },
    error: () => reject(500),
  });
  try {
    chmodSync(unix, 0o600);
  } catch (error) {
    await server.stop(true);
    throw error;
  }
  const drain = async () => {
    dispatch = undefined;
    await Promise.allSettled(active);
  };
  // The inner scope belongs to the verified writer. It drains before native provider release.
  const mount: SwitchMount = (handle) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        if (dispatch) throw new SwitchSocketError("Switch socket already mounted");
        dispatch = handle;
      }),
      () => Effect.promise(drain)
    );
  return { mount, stop: () => server.stop(true) };
}

/** Reserve the socket before selecting the provider so conflicts disable native admission. */
export function switchSocket(root: string): Effect.Effect<SwitchMount, Error, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: () => listen(root),
      catch: (cause) => new SwitchSocketError("Could not start private switch socket", { cause }),
    }),
    ({ stop }) => Effect.promise(stop)
  ).pipe(Effect.map(({ mount }) => mount));
}
