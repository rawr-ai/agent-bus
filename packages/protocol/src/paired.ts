import { Schema } from "effect";

/** The peer authenticates the envelope. Only the scan and its pinned commit
 * cross the private service boundary. No transport field selects the caller. */
const text = Schema.Array(Schema.String);
export const WakeRange = Schema.Struct({
  from: Schema.Int,
  cut: Schema.Struct({ incarnation: Schema.String, head: Schema.Int }),
  address: Schema.String,
  topics: text,
});
export const WakeScan = Schema.Struct({ ...WakeRange.fields, commit: Schema.String });
export const WakeEnvelope = Schema.Struct({
  ...WakeScan.fields,
  basis: Schema.String,
  nonce: Schema.String,
});

export const WakeScanResult = Schema.Struct({
  routes: Schema.Array(
    Schema.Struct({
      end: Schema.Int,
      message: Schema.Struct({
        id: Schema.String,
        ts: Schema.String,
        to: text,
        pierce: Schema.optionalKey(text),
      }),
    })
  ),
  /** Greatest typed subject in closed windows. Absent when unsafe to reuse. */
  upper: Schema.optionalKey(Schema.String),
});
