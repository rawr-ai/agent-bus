import { Schema } from "effect";

const labels = Schema.Array(
  Schema.Struct({
    key: Schema.String,
    value: Schema.Struct({ stringValue: Schema.String }),
  })
);
export const packet = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      resourceSpans: Schema.Array(
        Schema.Struct({
          resource: Schema.Struct({ attributes: labels }),
          scopeSpans: Schema.Array(
            Schema.Struct({
              spans: Schema.Array(
                Schema.Struct({
                  name: Schema.String,
                  traceId: Schema.String,
                  spanId: Schema.String,
                  parentSpanId: Schema.optionalKey(Schema.String),
                  kind: Schema.Number,
                  attributes: labels,
                  events: Schema.optionalKey(
                    Schema.Array(
                      Schema.Struct({ name: Schema.String, timeUnixNano: Schema.String })
                    )
                  ),
                  startTimeUnixNano: Schema.String,
                  endTimeUnixNano: Schema.String,
                  status: Schema.Struct({ code: Schema.Number }),
                })
              ),
            })
          ),
        })
      ),
    })
  )
);

export function orderedSpans(batches: string[]) {
  const spans = batches.flatMap((batch) =>
    packet(batch).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((scope) => scope.spans))
  );
  return spans.sort((a, b) => Number(BigInt(a.startTimeUnixNano) - BigInt(b.startTimeUnixNano)));
}

const logPacket = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      resourceLogs: Schema.Array(
        Schema.Struct({
          scopeLogs: Schema.Array(
            Schema.Struct({
              logRecords: Schema.Array(
                Schema.Struct({ eventName: Schema.String, attributes: labels })
              ),
            })
          ),
        })
      ),
    })
  )
);

export function logValues(logs: string[], eventName: string, key: string) {
  return logs.flatMap((batch) =>
    logPacket(batch).resourceLogs.flatMap((resource) =>
      resource.scopeLogs.flatMap((scope) =>
        scope.logRecords
          .filter((record) => record.eventName === eventName)
          .map((record) => record.attributes.find((attr) => attr.key === key)?.value.stringValue)
      )
    )
  );
}

export function nativeCollector() {
  const wire: string[] = [];
  const batches: string[] = [];
  const logs: string[] = [];
  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.text();
      wire.push(JSON.stringify(request.headers.toJSON()), body);
      const path = new URL(request.url).pathname;
      if (path === "/v1/traces") batches.push(body);
      if (path === "/v1/logs") logs.push(body);
      return Response.json({});
    },
  });
  return { collector, wire, batches, logs };
}
