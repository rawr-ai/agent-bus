import { forwardingResource } from "@agent-bus/forwarding/runtime";
import { identityResource } from "@agent-bus/identity/runtime";
import { watchesResource } from "@agent-bus/watches/runtime";
import { defineProcessCatalog } from "@habitat-ai/sdk/app";
import { requireResource } from "@habitat-ai/sdk/runtime/resources";

export const harness = "private.http";
const common = [
  requireResource({ resource: identityResource, reason: "Verify each invocation" }),
  requireResource({ resource: forwardingResource, reason: "Forward to the local writer" }),
];
export const watch = requireResource({
  resource: watchesResource,
  reason: "Require existing authority before Events discovery",
});
export const processes = defineProcessCatalog({
  tools: { id: "tools", roles: ["server"], harness, resourceRequirements: common },
  events: { id: "events", roles: ["server"], harness, resourceRequirements: [...common, watch] },
});
