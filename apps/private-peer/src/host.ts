import { forwardingResource } from "@agent-bus/forwarding/runtime";
import type { Identity } from "@agent-bus/identity/contract";
import type { OpenIdentity } from "@agent-bus/identity/providers/clerk";
import { identityResource } from "@agent-bus/identity/runtime";
import { busSkill } from "@agent-bus/protocol/guidance";
import type { Watches } from "@agent-bus/watches/contract";
import { watchesResource } from "@agent-bus/watches/runtime";
import type { NativeIntegrationHarness } from "@habitat-ai/sdk/runtime/harnesses";
import type { DirectTool, EventsProgram, StaticSkill } from "mcp-openapi";
import type { PeerActor } from "../../../src/private-web/identity.ts";
import { peerTools, wakePort } from "../../../src/private-web/peer.ts";
import { harness } from "../runtime/processes";

export interface PeerEvents {
  readonly eventsPath: string;
  readonly resource: string;
  readonly configure: (deps: {
    readonly identity: Identity;
    readonly authority: Watches;
    readonly wake: ReturnType<typeof wakePort>;
  }) => { readonly prepareWatch: DirectTool<PeerActor>; readonly events: EventsProgram };
}
export interface PeerOptions {
  readonly busPort: number;
  readonly expectedBusVersion: string;
  readonly identity: OpenIdentity;
  readonly cwd: string;
  readonly events?: PeerEvents;
  readonly signal?: AbortSignal;
  readonly runHost: (
    tools: ReadonlyArray<DirectTool<PeerActor>>,
    options: {
      readonly resolveContext: Identity["resolvePeer"];
      readonly skills: ReadonlyArray<StaticSkill>;
      readonly events?: EventsProgram;
      readonly signal: AbortSignal;
      readonly onReady: () => void;
    }
  ) => Promise<void>;
}

/** The protected host owns HTTP admission and joins its in-flight work before settling.
 * Keep its own Effect version behind the Promise boundary of the private bundle. */
export function privateHost(options: PeerOptions) {
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;
  let serving: Promise<void> | undefined;
  const host: NativeIntegrationHarness<never> = {
    id: harness,
    roles: ["server"],
    surfaces: [],
    async mount({ processAccess, mountReadyPayloads }) {
      if (mountReadyPayloads.length !== 0 || serving)
        throw new Error("Unexpected private host registration.");
      const identity = processAccess.resource(identityResource);
      const { exchange } = processAccess.resource(forwardingResource);
      const tools: DirectTool<PeerActor>[] = [...peerTools(exchange, options.cwd)];
      const watch = options.events?.configure({
        identity,
        wake: wakePort(exchange),
        authority: processAccess.resource(watchesResource),
      });
      if (watch) tools.push(watch.prepareWatch);
      const ready = Promise.withResolvers<void>();
      serving = options
        .runHost(tools, {
          resolveContext: identity.resolvePeer,
          skills: [busSkill],
          signal,
          onReady: ready.resolve,
          ...(watch ? { events: watch.events } : {}),
        })
        .then(() => {
          if (!signal.aborted) throw new Error("The private host stopped unexpectedly.");
        });
      // The host can fail before readiness, or finish normally when aborted during startup.
      // The race observes late rejection too, even before startApp returns to its caller.
      await Promise.race([ready.promise, serving]);
      return {
        stop: async () => {
          controller.abort();
          await serving;
        },
      };
    },
  };
  return {
    host,
    wait: () => {
      if (!serving) throw new Error("The private host did not mount.");
      return serving;
    },
  };
}
