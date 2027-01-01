import type { DaemonIssue } from "@agent-bus/native/contract";
import {
  fixedInspection,
  recoverDesktopStore,
  recoverOrdinaryStore,
} from "@agent-bus/native/providers/codex";
import {
  DispatchDecision,
  DispatchObservation,
  type DispatchRequest,
  DispatchSettlement,
  MAX_DISPATCH_BYTES,
  type NextVisit,
  VisitResult,
} from "@agent-bus/protocol/wake";
import { createClient, type Deps } from "@agent-bus/station/client";
import { Effect, Schema } from "effect";
import { dispatchExchange, dispatchUrl, type StationLink } from "./station-transport";

const unknown = { status: "UNKNOWN" } as const;

async function responseBody(response: Response) {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error("Dispatch unavailable.");
  }
  const stream = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await stream.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_DISPATCH_BYTES) throw new Error("Dispatch response too large.");
      chunks.push(next.value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } finally {
    await stream.cancel();
  }
}

// Only the live callback can consume a grant. A transport error, including
// a lost successful response, never asks the authority to issue it again.
export function dispatchAuthority(
  exchange: (request: Request) => Promise<Response>
): Deps["authority"] & {
  readonly next: (request: NextVisit) => Effect.Effect<VisitResult>;
} {
  const call = <A>(request: DispatchRequest, schema: Schema.Codec<A>) =>
    Effect.tryPromise(async (signal) => {
      const body = JSON.stringify(request);
      if (Buffer.byteLength(body) > MAX_DISPATCH_BYTES)
        throw new Error("Dispatch request too large.");
      const response = await exchange(
        new Request(dispatchUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal,
          body,
        })
      );
      return Schema.decodeUnknownSync(schema, { onExcessProperty: "error" })(
        await responseBody(response)
      );
    }).pipe(
      Effect.timeout(request.method === "next" ? "26 seconds" : "6 seconds"),
      Effect.orElseSucceed(() => unknown)
    );
  return {
    next: (request) => call(request, VisitResult),
    observe: (binding, joinId) => call({ method: "observe", binding, joinId }, DispatchObservation),
    decide: (key) => call({ method: "decide", key }, DispatchDecision),
    retire: (terminal) => call({ method: "retire", terminal }, DispatchSettlement),
  };
}

type DispatchRoute = Parameters<typeof createClient>[0]["route"];

function localAuthority(link: StationLink, route: DispatchRoute) {
  if (route.binding.installation !== link.target.station)
    throw new Error("Unexpected dispatch installation.");
  return dispatchAuthority(dispatchExchange(link));
}

/** One locally selected original per lifetime. */
export function openDispatch(link: StationLink, route: DispatchRoute) {
  return createClient({ route, authority: localAuthority(link, route) }).dispatch.dispatch;
}

/** Queue and daemon issue share the same local selection and journal. */
export function openOrdinaryDispatch(
  link: StationLink,
  route: Extract<DispatchRoute, { kind: "ordinary" }>
) {
  let issue: DaemonIssue | undefined;
  const client = createClient({
    route,
    authority: localAuthority(link, route),
    attachIssue: (capability) => {
      issue = capability;
    },
  });
  if (!issue) throw new Error("Missing ordinary dispatch permission.");
  return { dispatch: client.dispatch.dispatch, issue };
}

/** The operator holds only the original journal and the right to retire its actions. */
export const openFixedRecovery = Effect.fnUntraced(function* (link: StationLink, root: string) {
  const store = yield* recoverDesktopStore(root, link.target.station);
  const { retire } = dispatchAuthority(dispatchExchange(link));
  return createClient({ store, authority: { retire } }).dispatch;
});

export const openOrdinaryRecovery = Effect.fnUntraced(function* (link: StationLink, root: string) {
  const store = yield* recoverOrdinaryStore(root, link.target.station);
  const { retire } = dispatchAuthority(dispatchExchange(link));
  return createClient({ store, authority: { retire } }).dispatch;
});

/** Use the local installation's fixed configuration. The case carries no home path or routing rights. */
export const openHomeRecovery = Effect.fnUntraced(function* (
  root: string,
  installation: string,
  desktops: unknown,
  executable?: string
) {
  const journal = yield* recoverDesktopStore(root, installation);
  const inspection = fixedInspection(journal, desktops, executable);
  return createClient({ journal, inspection }).homes;
});
