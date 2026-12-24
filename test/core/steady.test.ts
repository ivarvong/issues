// Who answered a pinned request, and how long a version must have answered alone (bin/steady.ts).
import { expect, test } from "vitest";
import { STEADY, fromAnother, steady } from "../../bin/steady.ts";

test("a pinned answer from another version, or that names none, fails, whatever its status; only a 401 need not say", () => {
  const judged = (status: number, build: string): boolean => fromAnother({ version: "new", status, build });
  expect([200, 201, 304, 400, 404, 405, 503].map((status) => [judged(status, "new"), judged(status, "old"), judged(status, "")])).toEqual([200, 201, 304, 400, 404, 405, 503].map(() => [false, true, true]));
  expect(judged(401, "")).toBe(false);
});

// `bad`: which answers, counted from 0, are not good. A pause moves the clock; nothing else does.
const waited = async ({ bad, bound_ms }: Readonly<{ bad: (n: number) => boolean; bound_ms: number }>): Promise<Readonly<{ is: boolean; asked: number; took_ms: number }>> => {
  const now = { ms: 0, asked: 0 };
  const good = (): Promise<boolean> => Promise.resolve(!bad(now.asked++));
  const pause = (ms: number): Promise<void> => Promise.resolve(void (now.ms += ms));
  const is = await steady({ ...STEADY, good, bound_ms, clock: () => now.ms, pause });
  return { is, asked: now.asked, took_ms: now.ms };
};

test("a version is taken as serving after 400 good answers in a row, and one bad answer starts the count again", async () => {
  const never = (): boolean => false;
  expect(await waited({ bad: never, bound_ms: 300_000 })).toEqual({ is: true, asked: 400, took_ms: 24_500 });
  // Three good answers and then stragglers, as on 2026-12-23.
  expect(await waited({ bad: (n) => n === 3 || n === 390, bound_ms: 300_000 })).toEqual({ is: true, asked: 792, took_ms: 49_000 });
});

test("the wait ends at its bound, and says that it failed", async () => {
  expect(await waited({ bad: (n) => n % 100 === 0, bound_ms: 60_000 })).toEqual({ is: false, asked: 968, took_ms: 60_000 });
  expect((await waited({ bad: () => true, bound_ms: 0 })).is).toBe(false);
});
