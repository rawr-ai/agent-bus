import { HOSTED_READ_BYTES } from "@agent-bus/forwarding/contract";
import { hostedFields } from "@agent-bus/protocol/mcp";

type HostedTool = keyof typeof hostedFields;
const reserved = [...new Set(Object.values(hostedFields).flat())];

/** Bind only the current actor. An explicit orientation cwd is caller data. */
export function prepareHostedCall(
  name: HostedTool,
  input: Record<string, unknown>,
  session: string | undefined,
  cwd: string
) {
  const fields: readonly string[] = hostedFields[name];
  if (reserved.some((key) => key in input && !(key === "cwd" && name === "bus_orient")))
    return { refusal: "invalid" } as const;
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
