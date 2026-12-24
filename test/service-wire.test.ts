import { expect, test } from "bun:test";
import { wire } from "@agent-bus/protocol/wire";
import { standard } from "@habitat-ai/sdk/service/schema";
import { Schema } from "effect";

test("service validation resolves named children and rejects extra fields inside them", async () => {
  const peer = Schema.Struct({ address: Schema.String }).annotate({ identifier: "Peer" });
  const { validate } = standard(wire(Schema.Struct({ peer })))["~standard"];
  const input = { peer: { address: "test/reader" } };
  const result = await validate(input);
  expect("value" in result && result.value).toBe(input);
  const extra = { peer: { ...input.peer, unknown: true } };
  expect((await validate(extra)).issues?.length).toBeGreaterThan(0);
});
