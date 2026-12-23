// The export's walk (src/core/export.ts): its cursor reads back exactly and strictly, and a page's bounds.
import { expect, test } from "vitest";
import { b64url } from "../../src/core/decode.ts";
import type { Walk } from "../../src/core/export.ts";
import { START, decodeWalk, encodeWalk, fits, full, intoComments, intoNamespace, nextShard, pastIssue, pastNamespace } from "../../src/core/export.ts";
import * as names from "../../src/core/names.ts";
import { andThen, getOr, map, none, some } from "../../src/core/option.ts";

test("an export cursor is the walk's position: it reads back as written, and names in it must be names", () => {
  const walks: readonly Walk[] = getOr(
    map(names.namespace("alpha"), (namespace): readonly Walk[] => {
      const inside = intoNamespace({ shard: 1, mark: { at: 1_796_000_000_000, namespace } });
      const commenting = inside.t === "issues" ? [intoComments({ walk: inside, issue: { at: 5, key: "Fix-Login" }, after: 7 })] : [];
      return [START, inside, ...commenting, ...commenting.map((walk) => pastIssue({ space: walk.space, shard: walk.shard, issue: walk.issue })), ...(inside.t === "issues" ? [nextShard(inside), pastNamespace(inside.space)] : []), { t: "done" }];
    }),
    [],
  );
  expect(walks.length).toBe(7);
  expect(walks.map((walk) => decodeWalk(encodeWalk(walk)))).toEqual(walks.map(some));
  // After a namespace the walk goes on after that namespace's row, in the shard it was found in.
  expect(andThen(decodeWalk(encodeWalk(getOr(map(names.namespace("alpha"), (namespace) => pastNamespace({ shard: 3, at: 9, namespace })), START))), (walk) => (walk.t === "namespaces" ? map(walk.after, (mark) => [walk.shard, mark.at, mark.namespace]) : none))).toEqual(some([3, 9, "alpha"]));
  const forged = (walk: unknown): boolean => decodeWalk(b64url(JSON.stringify(walk))).t === "none";
  const space = { shard: 0, at: 0, namespace: "alpha" };
  expect([
    forged({ t: "issues", space: { ...space, namespace: "Alpha" }, shard: 0, after: { t: "none" } }), // not as the service folds it
    forged({ t: "issues", space: { ...space, namespace: "a/b" }, shard: 0, after: { t: "none" } }),
    forged({ t: "comments", space, shard: 0, issue: { at: 0, key: "ns_aaaaaaaaaaaaaaaaaaaaaaaaaa/x" }, after: 0 }), // an object's name is not a key
    forged({ t: "comments", space, shard: -1, issue: { at: 0, key: "x" }, after: 0 }),
    forged({ t: "elsewhere" }),
    forged({ t: "comments", space, shard: 0, issue: { at: 0, key: "x" }, after: 0 }),
  ]).toEqual([true, true, true, true, true, false]);
});

test("an export page ends before the item that would pass its count or its bytes, and always holds one", () => {
  const bounds = { items: 3, bytes: 100 };
  expect([
    fits({ held: { items: 0, bytes: 0 }, bytes: 5_000, bounds }), // one item, however large
    fits({ held: { items: 1, bytes: 60 }, bytes: 40, bounds }),
    fits({ held: { items: 1, bytes: 60 }, bytes: 41, bounds }),
    fits({ held: { items: 3, bytes: 10 }, bytes: 1, bounds }),
    full({ held: { items: 3, bytes: 10 }, bounds }),
    full({ held: { items: 1, bytes: 100 }, bounds }),
    full({ held: { items: 2, bytes: 99 }, bounds }),
  ]).toEqual([true, true, false, false, true, true, false]);
});
