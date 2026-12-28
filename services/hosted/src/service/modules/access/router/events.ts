import { MAX_WAIT_SECONDS } from "@agent-bus/protocol/limits";
import { MAX_WAKE_OBSERVATION_BYTES } from "@agent-bus/protocol/wake";
import {
  bindWatchAuthority,
  occurrenceIdentity,
  previousCoverage,
  scopedBinding,
} from "../model/policy";
import { module } from "../module";

export const prepare = module.prepare.handler(async ({ context, input: { address }, errors }) => {
  const { access, resource, wake, watches, cancellation } = context;
  if (!resource || !wake || !watches) throw errors.FORBIDDEN();
  const actor = await access.authorize().catch(() => undefined);
  if (!actor?.session || cancellation.aborted) throw errors.FORBIDDEN();
  const { principal, session } = actor;
  const result = await bindWatchAuthority(watches, resource)
    .prepare(
      { address, principal, session },
      async (signal) =>
        (
          await wake.observe(
            { address, session, maxResultBytes: MAX_WAKE_OBSERVATION_BYTES },
            signal
          )
        ).binding,
      cancellation
    )
    .catch(() => undefined);
  if (!result || cancellation.aborted) throw errors.FORBIDDEN();
  return result;
});

export const subscribe = module.subscribe.handler(async ({ context, input: { address } }) => {
  const { access, resource, wake, watches, subscription, cancellation } = context;
  const actor = await access.authorize().catch(() => undefined);
  if (cancellation.aborted) return { outcome: "cancelled" } as const;
  if (!actor || !subscription) return { outcome: "context_refused" } as const;
  if (actor.principal !== subscription.principal) return { outcome: "account_mismatch" } as const;
  if (!resource || !wake || !watches) return { outcome: "watch_authority_refused" } as const;
  const binding = await bindWatchAuthority(watches, resource)
    .resolve({ address, principal: actor.principal, ticket: subscription.ticket }, cancellation)
    .catch(() => undefined);
  if (cancellation.aborted) return { outcome: "cancelled" } as const;
  if (!binding) return { outcome: "watch_authority_refused" } as const;
  if (actor.session !== undefined && actor.session !== binding.session)
    return { outcome: "correlation_mismatch" } as const;
  const observed = await wake
    .observe(
      {
        address,
        session: binding.session,
        expectedBinding: binding,
        maxResultBytes: MAX_WAKE_OBSERVATION_BYTES,
      },
      cancellation
    )
    .catch(() => undefined);
  if (cancellation.aborted) return { outcome: "cancelled" } as const;
  if (!observed) return { outcome: "native_observation_failed" } as const;
  return {
    outcome: "scope_returned",
    scope: { principal: actor.principal, resource, binding: observed.binding },
  } as const;
});

// Once admitted, the host holds the exact binding. Only a refresh consults the ticket map.
export const delivery = module.delivery.handler(async ({ context, input: { address } }) => {
  const { access, resource, wake, watch, cancellation } = context;
  if (cancellation.aborted) return "cancelled";
  if (!resource || !wake || !watch) return "scope_refused";
  const binding = scopedBinding(resource, address, watch);
  if (!binding) return "scope_refused";
  const granted = await access.granted(watch.principal);
  if (cancellation.aborted) return "cancelled";
  if (!granted) return "grant_refused";
  try {
    await wake.check({ address, session: binding.session, expectedBinding: binding }, cancellation);
    return cancellation.aborted ? "cancelled" : "allowed";
  } catch {
    return cancellation.aborted ? "cancelled" : "native_binding_failed";
  }
});

export const sample = module.sample.handler(async ({ context, input }) => {
  const { access, resource, wake, watch, cancellation } = context;
  const { address, waitMs, checkpoint } = input;
  const binding = resource && watch ? scopedBinding(resource, address, watch) : undefined;
  if (!binding || !watch || !wake || cancellation.aborted)
    throw new Error("Wake observation denied.");
  if (!(await access.granted(watch.principal)) || cancellation.aborted)
    throw new Error("Wake observation denied.");
  const previous = previousCoverage(checkpoint, binding);
  const observed = await wake.observe(
    {
      address,
      session: binding.session,
      expectedBinding: binding,
      ...(previous === undefined ? {} : { previousCoverage: previous }),
      maxResultBytes: MAX_WAKE_OBSERVATION_BYTES,
      timeoutSeconds: Math.min(waitMs / 1000, MAX_WAIT_SECONDS),
    },
    cancellation
  );
  if (cancellation.aborted) throw new Error("Wake observation denied.");
  if (!observed.ready || !observed.news) return { kind: "idle" } as const;
  const { nextCoverage: coverage, latestEligibleAt: timestamp } = observed;
  if (coverage === undefined || timestamp === undefined)
    throw new Error("Incomplete wake observation.");
  return {
    kind: "occurrence",
    ...occurrenceIdentity(binding, coverage, timestamp),
    timestamp,
    coverage,
  } as const;
});
