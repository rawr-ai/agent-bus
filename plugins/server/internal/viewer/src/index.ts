import { viewerService } from "@agent-bus/viewer/client";
import { observations as rpc } from "@agent-bus/viewer-contract/rpc";
import {
  defineServerInternalPlugin,
  implementServerInternalPlugin,
  type ServerPluginContext,
  useService,
} from "@habitat-ai/sdk/plugins/server";
import { Cause, Effect, Exit } from "effect";

const services = { viewer: useService(viewerService) };
type Context = ServerPluginContext<typeof services>;
const leaves = implementServerInternalPlugin(rpc).$context<Context>();
const observations = (context: Context) =>
  context.clients.viewer.withInvocation({ invocation: undefined }).observations;

// Forward cancellation to the inner read. Await its finalizers before releasing
// the HTTP admission slot, even if the transport has already disconnected.
async function invoke<A, E>(context: Context, read: Effect.Effect<A, E>) {
  const result = await Effect.runPromiseExitWith(context["effect/context"])(read);
  if (Exit.isSuccess(result)) return result.value;
  const [reason] = result.cause.reasons;
  if (reason && Cause.isFailReason(reason) && result.cause.reasons.length === 1) throw reason.error;
  throw new Error("Observation failed");
}

const router = leaves.router({
  history: leaves.history.handler(({ context, input, signal }) =>
    invoke(context, observations(context).history(input, { signal }))
  ),
  peers: leaves.peers.handler(({ context, input, signal }) =>
    invoke(context, observations(context).peers(input, { signal }))
  ),
  thread: leaves.thread.handler(({ context, input, signal }) =>
    invoke(context, observations(context).thread(input, { signal }))
  ),
  investigationPage: leaves.investigationPage.handler(({ context, input, signal }) =>
    invoke(context, observations(context).investigationPage(input, { signal }))
  ),
});

export const viewerRpc = defineServerInternalPlugin.factory()({
  capability: "viewer",
  services,
  routeBase: "/rpc",
  errorStatuses: {
    OBSERVATION_CANCELLED: 499,
    OBSERVATION_TIMEOUT: 504,
    UPSTREAM_UNAVAILABLE: 503,
    BUS_ERROR: 502,
    PAGE_REJECTED: 502,
    IDENTITY_MISMATCH: 502,
  },
  internal: () => router,
})();
