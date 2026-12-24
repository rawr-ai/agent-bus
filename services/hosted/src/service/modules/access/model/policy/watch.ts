import {
  MAX_WAKE_OBSERVATION_BYTES,
  sameWakeBinding,
  WakeBinding,
  WakeCoverage,
} from "@agent-bus/protocol/wake";
import { Schema } from "effect";

const decodeBinding = Schema.decodeUnknownSync(WakeBinding, { onExcessProperty: "error" });
const decodeCoverage = Schema.decodeUnknownSync(WakeCoverage, { onExcessProperty: "error" });
const hash = (value: unknown) =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
const bindingKey = (binding: WakeBinding) => [
  binding.address,
  binding.session,
  binding.runtime,
  binding.installation,
  binding.incarnation,
  binding.run,
];

export function scopedBinding(
  resource: string,
  address: string,
  scope: { readonly resource: string; readonly binding: unknown }
) {
  if (scope.resource !== resource) return;
  const binding = decodeBinding(scope.binding);
  return binding.address === address && binding.runtime === "other" ? binding : undefined;
}

export function previousCoverage(checkpoint: unknown, binding: WakeBinding) {
  if (checkpoint === undefined) return;
  const previous = decodeCoverage(checkpoint);
  if (
    !sameWakeBinding(previous.binding, binding) ||
    new Set(previous.rung).size !== previous.rung.length ||
    !Number.isSafeInteger(previous.cursor) ||
    Buffer.byteLength(JSON.stringify(previous), "utf8") > MAX_WAKE_OBSERVATION_BYTES
  )
    throw new Error("Invalid wake checkpoint.");
  return previous;
}

export function occurrenceIdentity(binding: WakeBinding, coverage: WakeCoverage, at: string) {
  return {
    partition: hash(bindingKey(binding)),
    id: hash([bindingKey(binding), coverage.cursor, [...coverage.rung].sort(), at]),
  };
}
