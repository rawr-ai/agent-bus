import { hookCalls } from "@agent-bus/upstream/providers/loopback/hooks";
import { claudeWake } from "./claude";
import { compactRecovery, readCompactInput } from "./compact";

/** Native hooks have a direct, read-only path to the resident writer. */
export const wake = (port: number, input: string) => claudeWake(input, hookCalls(port).wake);
export const compact = (
  port: number,
  runtime: "claude" | "codex",
  stdin: () => ReadableStream<Uint8Array>
) => compactRecovery(runtime, readCompactInput(stdin), hookCalls(port).ownedAddresses);
