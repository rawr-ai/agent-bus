import {
  BeforeDispatch,
  type Exchange,
  type ExchangeResult,
  HOSTED_RESULT_BYTES,
  VersionMismatch,
} from "@agent-bus/forwarding/contract";
import { createClient } from "@agent-bus/hosted/client";
import * as native from "@agent-bus/protocol/mcp";
import { Predicate, Schema, Struct } from "effect";
import { wire } from "./wire";
export interface PeerActor {
  readonly session?: string | undefined;
}

const specs = [
  native.Join,
  native.Takeover,
  native.Publish,
  native.SetActivity,
  native.Directory,
  native.Bulletin,
  native.Orient,
  native.Attention,
  native.Read,
  native.Wait,
  native.Ack,
  native.Owned,
  native.ListPeers,
  native.History,
  native.Query,
  native.RunQuery,
  native.Queries,
  native.Leave,
] as const;
const failure = (message: string) => ({
  isError: true,
  content: [{ type: "text", text: message }],
});

const includeWorkRefs = Schema.optionalKey(
  Schema.Boolean.annotate({
    description: "Include issueRef and prRef when present. Omitted by default for older clients.",
  })
);

// A cached hosted schema rejects new message keys even after a read has committed.
// Project only the two new fields out of both channels, leaving receipt evidence intact.
const legacyMessage = (message: unknown) => {
  if (!Predicate.isObject(message)) throw new Error("Invalid message.");
  return Struct.omit(message, ["issueRef", "prRef"]);
};
const legacyResult = (result: ExchangeResult): ExchangeResult => {
  const data = result.structuredContent;
  if (!data) throw new Error("Missing message result.");
  const structuredContent = { ...data };
  if (Array.isArray(data.messages)) {
    structuredContent.messages = data.messages.map(legacyMessage);
  } else if (Array.isArray(data.items)) {
    structuredContent.items = data.items.map((item: unknown) => {
      if (!Predicate.isObject(item)) throw new Error("Invalid attention item.");
      return { ...item, message: legacyMessage(item.message) };
    });
  } else throw new Error("Invalid message result.");
  return {
    ...result,
    structuredContent,
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
  };
};

/** Ownership parameters are never accepted from a caller, even as excess input. */
export const peerTools = (exchange: Exchange, cwd: string) =>
  specs.map((tool) => {
    const hidden = native.hostedFields[tool.name];
    const name = tool.name;
    const compact =
      name === "bus_read" ||
      name === "bus_wait" ||
      name === "bus_history" ||
      name === "bus_attention";
    const parameters = wire(
      compact
        ? Schema.Struct({ ...tool.parametersSchema.fields, includeWorkRefs })
        : tool.parametersSchema,
      hidden
    );
    const description =
      name === "bus_join"
        ? "Join a chatgpt/ address for this conversation. Rejoin your own address deliberately to update topics, associations or note; a read does not need a rejoin. Another conversation's holding is refused. Without an accepted optional Events watch, read interactively or wait for an expected reply."
        : name === "bus_owned_addresses"
          ? "List addresses held by this conversation as runtime other. This read does not change mail, activity or ownership."
          : name === "bus_activity"
            ? "Set your address's activity, mutes or both. Inactive holds back ambient wake eligibility; direct mail from another peer reactivates the address and is eligible to wake it. A hosted wake requires an accepted optional Events watch; otherwise read interactively. mutes replaces your muted scopes, whatever your activity. Supply a UUIDv7 operation; a retry with it returns the original receipt. Retry an UNKNOWN only with the identical intent and the same operation."
            : (tool.description ?? "");
    const readLimit =
      name === "bus_read" || name === "bus_wait"
        ? ` The ${HOSTED_RESULT_BYTES / (1024 * 1024)} MiB result budget reserves framing and counts origin even though the inbox omits it. Whole oldest messages only; the rest stay unread. If the first commit cannot fit, the cursor does not move.`
        : "";
    return {
      name,
      description: `${description}${readLimit} Calls that act for an address bind conversation identity automatically; joins and takeovers use the bridge directory. Join and takeover only chatgpt/ addresses; take over only on explicit human instruction.`,
      annotations: {
        openWorldHint: false,
        readOnlyHint: [
          "bus_attention",
          "bus_orient",
          "bus_owned_addresses",
          "bus_peers",
          "bus_history",
          "bus_query",
          "bus_run_query",
          "bus_queries",
        ].includes(name),
        destructiveHint: name === "bus_takeover",
      },
      timeoutMs: 70_000,
      parameters,
      outputSchema: wire(tool.successSchema, []),
      execute: async (
        input: unknown,
        context: { readonly actor: PeerActor; readonly signal: AbortSignal }
      ) => {
        const checked = parameters["~standard"].validate(input);
        if (
          !("value" in checked) ||
          typeof checked.value !== "object" ||
          checked.value === null ||
          Array.isArray(checked.value)
        )
          return failure("Invalid tool input.");
        if (context.signal.aborted) return failure("Invocation was cancelled before the Bus call.");
        const { includeWorkRefs: requested, ...inputArgs } = checked.value;
        const { signal } = context;
        const client = createClient({
          deps: {},
          invocation: { signal, tool: { session: context.actor.session, cwd } },
        });
        const prepared = await client.access
          .prepareTool({ name, args: inputArgs }, { signal })
          .catch(() => undefined);
        if (signal.aborted) return failure("Invocation was cancelled before the Bus call.");
        if (!prepared) return failure("Invalid tool input.");
        if ("refusal" in prepared) {
          if (prepared.refusal === "conversation")
            return failure(
              "This call requires supported conversation correlation metadata. No Bus call was sent."
            );
          if (prepared.refusal === "address")
            return failure("Hosted joins and takeovers require a chatgpt/ address.");
          return failure("Invalid tool input.");
        }
        const { args } = prepared;
        try {
          if (compact && requested === true)
            return await exchange(name, args, context.signal, "work-references");
          const result = await exchange(name, args, context.signal);
          return compact && !result.isError ? legacyResult(result) : result;
        } catch (error) {
          if (error instanceof VersionMismatch)
            return failure(
              error.confirmed
                ? "The Bus call was not sent; the hosted bridge and the native Bus run different versions. An operator must rebind or upgrade the bridge before this call can succeed."
                : "The Bus call was not sent; the hosted bridge could not confirm the native Bus version it is bound to. An operator must check the binding and rebind or upgrade the bridge before this call can succeed."
            );
          if (error instanceof BeforeDispatch)
            return failure(
              "The Bus call was not sent; the connection or required tool is unavailable."
            );
          if (name === "bus_attention")
            return failure(
              "The attention result is unavailable. Nothing was marked read; retry for a fresh observation."
            );
          return failure(
            name === "bus_read" || name === "bus_wait"
              ? "The Bus result is unavailable. The read may have consumed messages: repeat it with the same readId to get its batch back; without one, inspect bus_history before reading again."
              : name === "bus_ack"
                ? "The Bus result is unavailable. The acknowledgement may have committed: repeat bus_ack with the same receipt."
                : "The Bus result is unavailable. The operation may have committed or consumed messages; inspect state and do not automatically retry an ambiguous write."
          );
        }
      },
    };
  });
