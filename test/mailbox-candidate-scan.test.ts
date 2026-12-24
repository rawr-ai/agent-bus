import { expect, test } from "bun:test";
import { LedgerError } from "@agent-bus/protocol/errors";
import { Effect } from "effect";
import { scanMailboxCandidates } from "../services/bus/src/service/db/stores/mailbox-candidate-scan.ts";

const overflow = new LedgerError({ message: "routing response exceeded byte limit" });
const invalid = () => new LedgerError({ message: "invalid response" });
const routing = (subject: string, t: number) =>
  (["id", "from"] as const).map(
    (p) => [subject, `bus:${p}`, subject, t, true, "xsd:string"] as const
  );

test.each([499, 500])(
  "one window of %i commits reads routes once and keeps damage at its original commit",
  async (span) => {
    const head = 7 + span;
    const typeRequests: Array<unknown> = [];
    const routeRequests: Array<unknown> = [];
    const rows = await Effect.runPromise(
      scanMailboxCandidates(
        7,
        head,
        500,
        (start, stop) => {
          typeRequests.push([start, stop]);
          return Effect.succeed([
            ["a", 8, true],
            ["b", 8, true],
          ]);
        },
        (start, stop, subjects) => {
          routeRequests.push([start, stop, subjects]);
          return Effect.succeed([
            ...routing("a", 8),
            ["a", "bus:to", "inbox", 8, true, "xsd:string"],
            ...routing("unrelated", 10),
            ...routing("b", 8),
            ["b", "bus:to", "other", 8, true, "xsd:string"],
            ["b", "bus:to", "other", head - 1, false, "xsd:string"],
            ["b", "bus:to", "other", head, true, "xsd:string"],
          ]);
        },
        overflow,
        invalid
      )
    );
    expect(typeRequests).toEqual([[8, head]]);
    expect(routeRequests).toEqual([[8, head, undefined]]);
    expect(rows).toEqual([
      { subject: "a", end: 8, routing: { id: "a", from: "a", to: ["inbox"] } },
      { subject: "b", end: 8 },
    ]);
  }
);

test("an unrelated route beyond the cut fails the scan without a retry", async () => {
  const requests: Array<unknown> = [];
  await expect(
    Effect.runPromise(
      scanMailboxCandidates(
        7,
        507,
        500,
        () =>
          Effect.succeed([
            ["a", 8, true],
            ["b", 8, true],
          ]),
        (start, stop, subjects) => {
          requests.push([start, stop, subjects]);
          return Effect.succeed(routing("unrelated", 508));
        },
        overflow,
        invalid
      )
    )
  ).rejects.toThrow("invalid response");
  expect(requests).toEqual([[8, 507, undefined]]);
});

test.each([
  { name: "empty cut", head: 7, typed: [], typeRequests: [], routeRequests: [] },
  { name: "no types", head: 507, typed: [], typeRequests: [[8, 507]], routeRequests: [] },
  {
    name: "one subject asserted and retracted",
    head: 507,
    typed: [
      ["a", 8, true],
      ["a", 507, false],
    ],
    typeRequests: [[8, 507]],
    routeRequests: [[8, 507, ["a"]]],
  },
  {
    name: "two early subjects in two windows",
    head: 508,
    typed: [
      ["a", 8, true],
      ["b", 8, true],
    ],
    typeRequests: [
      [8, 507],
      [508, 508],
    ],
    routeRequests: [[8, 508, ["a", "b"]]],
  },
  {
    name: "two late subjects in two windows",
    head: 508,
    typed: [
      ["a", 508, true],
      ["b", 508, true],
    ],
    typeRequests: [
      [8, 507],
      [508, 508],
    ],
    routeRequests: [[508, 508, ["a", "b"]]],
  },
] as const)("restricted routing dispatch with $name", async ({ head, typed, ...expected }) => {
  const typeRequests: Array<unknown> = [];
  const routeRequests: Array<unknown> = [];
  const rows = await Effect.runPromise(
    scanMailboxCandidates(
      7,
      head,
      500,
      (start, stop) => {
        typeRequests.push([start, stop]);
        return Effect.succeed(typed.filter(([, t]) => t >= start && t <= stop));
      },
      (start, stop, subjects) => {
        routeRequests.push([start, stop, subjects]);
        return Effect.succeed(
          typed.flatMap(([subject, t, asserted]) => (asserted ? routing(subject, t) : []))
        );
      },
      overflow,
      invalid
    )
  );
  expect<ReadonlyArray<unknown>>(typeRequests).toEqual(expected.typeRequests);
  expect<ReadonlyArray<unknown>>(routeRequests).toEqual(expected.routeRequests);
  expect(rows).toEqual(
    typed.map(([subject, end, asserted]) =>
      asserted
        ? { subject, end, routing: { id: subject, from: subject, to: [] } }
        : { subject, end }
    )
  );
});

test.each(["success", "same message on a different error", "failed final batch"])(
  "whole-window capacity fallback with %s",
  async (scenario) => {
    const ids = Array.from({ length: 101 }, (_, i) => `s${i}`);
    const requests: Array<unknown> = [];
    const result = Effect.runPromise(
      scanMailboxCandidates(
        7,
        507,
        500,
        () => Effect.succeed(ids.map((id) => [id, 8, true] as const)),
        (start, stop, subjects) => {
          requests.push([start, stop, subjects]);
          if (subjects === undefined) {
            const failure =
              scenario === "same message on a different error"
                ? new LedgerError({ message: overflow.message })
                : overflow;
            return Effect.fail(failure);
          }
          if (scenario === "failed final batch" && subjects.length === 1) {
            return Effect.fail(invalid());
          }
          return Effect.succeed(subjects.flatMap((id) => routing(id, 8)));
        },
        overflow,
        invalid
      )
    );
    if (scenario === "success") {
      expect(await result).toEqual(
        ids.map((subject) => ({ subject, end: 8, routing: { id: subject, from: subject, to: [] } }))
      );
    } else {
      await expect(result).rejects.toThrow(
        scenario === "failed final batch" ? "invalid response" : overflow.message
      );
    }
    expect(requests).toEqual(
      scenario === "same message on a different error"
        ? [[8, 507, undefined]]
        : [
            [8, 507, undefined],
            [8, 507, ids.slice(0, 100)],
            [8, 507, ["s100"]],
          ]
    );
  }
);

test("one early type in forty windows takes one subject lookup through the cut, not forty", async () => {
  const types: Array<number> = [];
  const requests: Array<unknown> = [];
  const rows = await Effect.runPromise(
    scanMailboxCandidates(
      3,
      20_003,
      500,
      (start) => {
        types.push(start);
        return Effect.succeed(start === 4 ? [["s", start, true]] : []);
      },
      (start, stop, subjects) => {
        requests.push([start, stop, subjects]);
        return Effect.succeed(routing("s", 4));
      },
      overflow,
      invalid
    )
  );
  expect(types).toEqual(Array.from({ length: 40 }, (_, i) => 4 + 500 * i));
  expect(requests).toEqual([[4, 20_003, ["s"]]]);
  expect(rows).toEqual([{ subject: "s", end: 4, routing: { id: "s", from: "s", to: [] } }]);
});

test("dense windows use disjoint ranges; only a capacity failure retries by bounded subject batches", async () => {
  const ids = Array.from({ length: 101 }, (_, i) => `s${i}`);
  for (const failure of [undefined, overflow, invalid()]) {
    const requests: Array<[number, number, number | undefined]> = [];
    const result = Effect.runPromise(
      scanMailboxCandidates(
        0,
        1000,
        500,
        (start) => Effect.succeed(start === 1 ? ids.map((id) => [id, 1, true] as const) : []),
        (start, stop, subjects) => {
          requests.push([start, stop, subjects?.length]);
          if (start === 501 && failure !== undefined && subjects === undefined)
            return Effect.fail(failure);
          if (start === 1) return Effect.succeed(ids.flatMap((id) => routing(id, 1)));
          return Effect.succeed(
            subjects === undefined || subjects.includes("s100")
              ? [["s100", "bus:from", "s100", 1000, false, "xsd:string"]]
              : []
          );
        },
        overflow,
        invalid
      )
    );
    if (failure !== undefined && failure !== overflow)
      await expect(result).rejects.toThrow("invalid response");
    else {
      const rows = await result;
      expect(rows.length).toBe(101);
      expect(rows[0]?.routing).toEqual({ id: "s0", from: "s0", to: [] });
      expect(rows[100]).toEqual({ subject: "s100", end: 1 });
    }
    expect(requests.slice(0, 2)).toEqual([
      [1, 500, undefined],
      [501, 1000, undefined],
    ]);
    expect(requests.slice(2)).toEqual(
      failure === overflow
        ? [
            [501, 1000, 100],
            [501, 1000, 1],
          ]
        : []
    );
  }
});
