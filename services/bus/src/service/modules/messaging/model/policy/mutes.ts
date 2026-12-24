import { MuteScope } from "@agent-bus/protocol/activity";
import { topicName } from "@agent-bus/protocol/identity";
import { Option, Schema } from "effect";

const muteKey = (mute: MuteScope) => {
  switch (mute.scope) {
    case "programme":
      return JSON.stringify([mute.scope]);
    case "topic":
      return JSON.stringify([mute.scope, mute.topic]);
    case "directory":
      return JSON.stringify([mute.scope, mute.directory]);
    case "concern":
      return JSON.stringify([mute.scope, mute.directory, mute.concern]);
  }
};

const decodeMutes = Schema.decodeUnknownOption(Schema.Array(MuteScope), {
  onExcessProperty: "error",
});

/**
 * A mute set in its one stored form: topics named as topicName names them, duplicates merged,
 * in a fixed order. Undefined for anything that is not a set of known scopes.
 */
export const normalizeMutes = (input: unknown): Array<MuteScope> | undefined => {
  const decoded = decodeMutes(input);
  if (Option.isNone(decoded)) return undefined;
  const unique = new Map<string, MuteScope>();
  for (const mute of decoded.value) {
    let normal: MuteScope;
    switch (mute.scope) {
      case "programme":
        normal = { scope: "programme" };
        break;
      case "topic": {
        const topic = topicName(mute.topic);
        if (topic === undefined) return undefined;
        normal = { scope: "topic", topic };
        break;
      }
      case "directory":
        normal = { scope: "directory", directory: mute.directory };
        break;
      case "concern":
        normal = { scope: "concern", directory: mute.directory, concern: mute.concern };
        break;
    }
    unique.set(muteKey(normal), normal);
  }
  return [...unique.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, mute]) => mute);
};
