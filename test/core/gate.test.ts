// The release gate's decision (bin/gate.ts): what makes a new version worse than the one before it.
import { expect, test } from "vitest";
import type { Kind, Sample } from "../../bin/gate.ts";
import { worse } from "../../bin/gate.ts";

const KINDS: readonly Kind[] = ["read", "list", "write"];
// 3,000 requests, 1,000 of a kind, from 20 ms to 39 ms; `slow` adds to one kind, and `failed` of them fail.
const as = { slow: 0, kind: "read" as Kind, failed: 0, count: 3_000 };
const samples = ({ slow, kind, failed, count }: typeof as): readonly Sample[] =>
  Array.from({ length: Math.ceil(count / 3) }, (_, n) => KINDS.map((own, k) => ({ kind: own, good: n * 3 + k >= failed, ms: 20 + (n % 20) + (own === kind ? slow : 0) }))).flat().slice(0, count);
const least = 3_000;

test("a version that is as good goes on; one that is slower, fails more, or was not measured enough does not", () => {
  const before = samples(as);
  expect(worse({ before, now: samples(as), least })).toEqual([]);
  expect(worse({ before, now: samples({ ...as, slow: 5 }), least })).toEqual([]);
  expect(worse({ before, now: samples({ ...as, slow: 20, kind: "list" }), least })).toEqual(["the median list is 50 ms, and was 30 ms"]);
  // One kind in three is far slower: its median says so, and so does p95.
  expect(worse({ before, now: samples({ ...as, slow: 100, kind: "write" }), least })).toEqual(["the median write is 130 ms, and was 30 ms", "p95 is 137 ms, and was 39 ms"]);
  expect(worse({ before, now: samples({ ...as, failed: 3 }), least })).toEqual([]);
  expect(worse({ before, now: samples({ ...as, failed: 4 }), least })).toEqual(["4 of 3000 requests failed, and 0 of 3000 did before"]);
  expect(worse({ before, now: samples({ ...as, count: 262 }), least })).toEqual(["only 262 requests were measured, and the gate needs 3000"]);
  // A version that was already failing is not made the measure of nothing: the new one may fail no more than it did.
  expect(worse({ before: samples({ ...as, failed: 40 }), now: samples({ ...as, failed: 40 }), least })).toEqual([]);
});
