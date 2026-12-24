/**
 * Exact JSON bytes of a duplicated public MCP result, excluding the JSON-RPC envelope: the
 * structured content once as itself and once as escaped text, both counted. Key order does not
 * change the count.
 */
export const carrierBytes = (structuredContent: object) =>
  Buffer.byteLength(
    JSON.stringify({
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
      structuredContent,
      isError: false,
    }),
    "utf8"
  );
