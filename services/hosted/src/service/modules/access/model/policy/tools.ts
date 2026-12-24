import { HOSTED_READ_BYTES } from "@agent-bus/forwarding/contract";

// The same fields are omitted from the public schema and refused in caller input.
const trustedFields = {
  bus_join: ["session", "runtime", "cwd", "codexThreadId"],
  bus_takeover: ["session", "runtime", "cwd", "codexThreadId"],
  bus_publish: ["session"],
  bus_activity: ["session"],
  bus_directory: ["session"],
  bus_bulletin: ["session"],
  bus_orient: [],
  bus_attention: ["session"],
  bus_read: ["session", "maxResultBytes"],
  bus_wait: ["session", "maxResultBytes"],
  bus_ack: ["session"],
  bus_owned_addresses: ["session", "runtime"],
  bus_peers: [],
  bus_history: [],
  bus_query: [],
  bus_run_query: [],
  bus_queries: [],
  bus_leave: ["session"],
} as const;
type HostedTool = keyof typeof trustedFields;

export const hiddenFields = (name: HostedTool): readonly string[] => trustedFields[name];

/** Bind only the current actor. An explicit orientation cwd is caller data. */
export function prepareHostedCall(
  name: HostedTool,
  input: Record<string, unknown>,
  session: string | undefined,
  cwd: string
) {
  const fields = hiddenFields(name);
  if (fields.some((key) => key in input)) return { refusal: "invalid" } as const;
  if (fields.includes("session") && !session) return { refusal: "conversation" } as const;
  const args = { ...input };
  if (name === "bus_join" || name === "bus_takeover") {
    if (
      typeof args.address !== "string" ||
      !args.address.startsWith("chatgpt/") ||
      args.address.length <= 8
    )
      return { refusal: "address" } as const;
    Object.assign(args, { session, runtime: "other", cwd });
  } else if (name === "bus_owned_addresses") {
    Object.assign(args, { session, runtime: "other" });
  } else if (fields.includes("session")) {
    Object.assign(args, { session });
  }
  if (name === "bus_read" || name === "bus_wait") args.maxResultBytes = HOSTED_READ_BYTES;
  return { args } as const;
}
