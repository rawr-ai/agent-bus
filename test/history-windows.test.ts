import { expect, test } from "bun:test";
import { LedgerError } from "@agent-bus/protocol/errors";
import { Effect } from "effect";
import { historyWindows } from "../services/bus/src/service/db/stores/history-windows.ts";

const overflow = new LedgerError({ message: "response too large" });
const invalid = () => new LedgerError({ message: "invalid range" });

test("a broad scan can skip selective windows without losing duplicates or changing the cut", async () => {
  const reads: Array<[number, number]> = [];
  const window = historyWindows(
    26,
    2,
    true,
    (start, stop) => {
      reads.push([start, stop]);
      return Effect.succeed(start === 4 ? [19, 8, 8, 4] : [26, 20]);
    },
    (t) => t,
    overflow,
    invalid
  );
  for (const [start, stop, rows] of [
    [4, 5, [4]],
    [8, 9, [8, 8]],
    [10, 11, []],
    [18, 19, [19]],
    [20, 21, [20]],
    [26, 26, [26]],
  ] as const) {
    expect(await Effect.runPromise(window(start, stop))).toEqual([...rows]);
  }
  expect(reads).toEqual([
    [4, 19],
    [20, 26],
  ]);
});

test("a single-window overflow still reaches the subject fallback, while other failures never retry", async () => {
  for (const failure of [overflow, new LedgerError({ message: overflow.message })]) {
    const reads: Array<[number, number]> = [];
    const window = historyWindows<number>(
      26,
      2,
      true,
      (start, stop) => {
        reads.push([start, stop]);
        return Effect.fail(failure);
      },
      (t) => t,
      overflow,
      invalid
    );
    expect(await Effect.runPromise(Effect.flip(window(4, 5)))).toBe(failure);
    expect(reads).toEqual(
      failure === overflow
        ? [
            [4, 19],
            [4, 5],
          ]
        : [[4, 19]]
    );
  }
});

test("a misplaced row refuses the first window before any of the batch can be used", async () => {
  for (const outside of [3, 20]) {
    const window = historyWindows(
      26,
      2,
      true,
      () => Effect.succeed([4, outside]),
      (t) => t,
      overflow,
      invalid
    );
    await expect(Effect.runPromise(window(4, 5))).rejects.toMatchObject({
      message: "invalid range",
    });
  }
});
