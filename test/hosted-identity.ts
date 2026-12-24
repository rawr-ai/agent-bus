import { identityEvidence } from "@agent-bus/identity/providers/clerk";
import { bindIdentity } from "@agent-bus/private-peer/server";

export const PEER_PERMISSION = "agent-bus:peer";
type Fixtures = Parameters<typeof identityEvidence>[0];

export const accessFor = (fixtures: Fixtures) => bindIdentity(identityEvidence(fixtures));
export const resolveFor = (fixtures: Fixtures) => accessFor(fixtures).resolvePeer;
