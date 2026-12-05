// The touch ledger (spec.md, "Touch ledger"): which Durable Objects each operation may call.
// In test mode every response lists its touches in X-Touched. Only `via: "direct"` is counted: vitest does
// not run Workers Cache, so every cached config read misses here and shows as `cache_miss`.
import { expect, test } from "vitest";
import { getOr, map, none } from "../../src/core/option.ts";
import type { Touched } from "../../src/core/types.ts";
import { call, get, header, send, world } from "../support/client.ts";
import type { Got } from "../support/client.ts";
import { TEST_MAGIC_TOKEN } from "../support/fixtures.ts";

type Counts = Readonly<{ issue: number; ns: number; shard: number; config: number }>;
const count = (touched: Touched): Counts => {
  const of = (cls: string): number => touched.filter((t) => t.via === "direct" && t.cls === cls).length;
  return { issue: of("issue"), ns: of("ns"), shard: of("shard"), config: of("config") };
};
// A response with no readable X-Touched header counts as -1 everywhere, so it can satisfy no row.
const MISSING: Counts = { issue: -1, ns: -1, shard: -1, config: -1 };
const direct = (got: Got): Counts => getOr(map(got.touched, count), MISSING);
const idem = (key: string): Readonly<Record<string, string>> => ({ "idempotency-key": key });

test("minting a token touches nothing, by any route", async () => {
  const minted = await send(TEST_MAGIC_TOKEN, "POST", "/v1/tokens", { acc: "acme", scope: "*", act: ["read"], ttl_seconds: 60 });
  expect([minted.status, getOr(minted.touched, [{ cls: "config", name: "missing header", via: "direct" }])]).toEqual([201, []]);
});

test("revoking a token touches the account config object once", async () => {
  const w = await world("ledger-revoke");
  const revoked = await send(w.token, "POST", "/v1/tokens/revoke", { before: 0 });
  expect([revoked.status, direct(revoked)]).toEqual([200, { issue: 0, ns: 0, shard: 0, config: 1 }]);
});

test("reading an issue or its comments touches exactly one issue object", async () => {
  const w = await world("ledger-read");
  await send(w.token, "PUT", `${w.ns}/issues/one`, { title: "One" }, idem("a"));
  const one = { issue: 1, ns: 0, shard: 0, config: 0 };
  const got = await get(w.token, `${w.ns}/issues/one`);
  expect([got.status, direct(got)]).toEqual([200, one]);
  expect(direct(await get(w.token, `${w.ns}/issues/one`, { "if-none-match": header(got, "etag") }))).toEqual(one);
  expect(direct(await get(w.token, `${w.ns}/issues/one/comments`))).toEqual(one);
  expect(direct(await get(w.token, `${w.ns}/issues/absent`))).toEqual(one);
});

test("creating an issue touches one issue object and at most one shard", async () => {
  const w = await world("ledger-create");
  const put = await send(w.token, "PUT", `${w.ns}/issues/one`, { title: "One" }, idem("a"));
  const post = await send(w.token, "POST", `${w.ns}/issues`, { title: "Two" }, idem("b"));
  expect([put.status, post.status]).toEqual([201, 201]);
  [put, post].forEach((got) => {
    const c = direct(got);
    expect({ ...c, shard: 0 }).toEqual({ issue: 1, ns: 0, shard: 0, config: 0 });
    expect(c.shard).toBeGreaterThanOrEqual(0);
    expect(c.shard).toBeLessThanOrEqual(1);
    expect(c.shard).toBe(header(got, "x-indexed") === "true" ? 1 : c.shard); // an indexed write made its one put
  });
});

test("patching listed fields touches one issue object and at most one shard; a body-only patch touches no shard", async () => {
  const w = await world("ledger-patch");
  await send(w.token, "PUT", `${w.ns}/issues/one`, { title: "One" }, idem("a"));
  const listed = await Promise.all([{ title: "One, renamed" }, { state: "closed" }, { state: "open", labels: ["bug"] }].map((change) => send(w.token, "PATCH", `${w.ns}/issues/one`, change)));
  listed.forEach((got) => {
    const c = direct(got);
    expect([got.status, { ...c, shard: 0 }]).toEqual([200, { issue: 1, ns: 0, shard: 0, config: 0 }]);
    expect(c.shard).toBeGreaterThanOrEqual(0);
    expect(c.shard).toBeLessThanOrEqual(1);
  });
  const body = await send(w.token, "PATCH", `${w.ns}/issues/one`, { body: "Body only." });
  expect([body.status, direct(body)]).toEqual([200, { issue: 1, ns: 0, shard: 0, config: 0 }]);
});

test("comments: add and remove touch one issue object and at most one shard, an edit touches no shard", async () => {
  const w = await world("ledger-comments");
  const at = `${w.ns}/issues/one`;
  await send(w.token, "PUT", at, { title: "One" }, idem("a"));
  const added = await send(w.token, "POST", `${at}/comments`, { body: "first" });
  const edited = await send(w.token, "PATCH", `${at}/comments/1`, { body: "first, edited" });
  const removed = await call(w.token, "DELETE", `${at}/comments/1`, none, {});
  expect([added.status, edited.status, removed.status]).toEqual([201, 200, 204]);
  expect(direct(edited)).toEqual({ issue: 1, ns: 0, shard: 0, config: 0 });
  [added, removed].forEach((got) => {
    const c = direct(got);
    expect({ ...c, shard: 0 }).toEqual({ issue: 1, ns: 0, shard: 0, config: 0 });
    expect(c.shard).toBeGreaterThanOrEqual(0);
    expect(c.shard).toBeLessThanOrEqual(1);
  });
});

test("namespaces: create and archive touch one namespace object and at most one shard, a read touches no shard", async () => {
  const w = await world("ledger-ns");
  const created = await call(w.token, "PUT", "/v1/namespaces/ledger-ns-2", none, idem("a"));
  const got = await get(w.token, "/v1/namespaces/ledger-ns-2");
  const archived = await send(w.token, "PATCH", "/v1/namespaces/ledger-ns-2", { archived: true });
  expect([created.status, got.status, archived.status]).toEqual([201, 200, 200]);
  expect(direct(got)).toEqual({ issue: 0, ns: 1, shard: 0, config: 0 });
  [created, archived].forEach((res) => {
    const c = direct(res);
    expect({ ...c, shard: 0 }).toEqual({ issue: 0, ns: 1, shard: 0, config: 0 });
    expect(c.shard).toBeGreaterThanOrEqual(0);
    expect(c.shard).toBeLessThanOrEqual(1);
  });
});

test("a list fan-out reads each shard of the pool and touches no entity or config object", async () => {
  const w = await world("ledger-list");
  await send(w.token, "PUT", `${w.ns}/issues/one`, { title: "One" }, idem("a"));
  const lists = await Promise.all([get(w.token, `${w.ns}/issues?state=all`), get(w.token, `${w.ns}/issues?per_page=0`), get(w.token, "/v1/namespaces")]);
  lists.forEach((got) => {
    const shards = getOr(map(got.touched, (ts) => ts.filter((t) => t.via === "direct" && t.cls === "shard").map((t) => t.name)), []);
    expect([got.status, { ...direct(got), shard: 0 }]).toEqual([200, { issue: 0, ns: 0, shard: 0, config: 0 }]);
    expect(new Set(shards).size).toBe(2); // k = 2: a pool starts with two shards
    expect(shards.length).toBeGreaterThanOrEqual(2); // k reads, plus refills
  });
});

test("no issue path calls a namespace or config object, whatever the outcome", async () => {
  const w = await world("ledger-sweep");
  const at = `${w.ns}/issues/one`;
  const answers = [
    await send(w.token, "PUT", at, { title: "One" }, idem("a")),
    await send(w.token, "PUT", at, { title: "One" }, idem("a")),
    await send(w.token, "PUT", at, { title: "One" }, idem("b")),
    await send(w.token, "PATCH", at, { title: "stale" }, { "if-match": '"7"' }),
    await send(w.token, "PATCH", `${w.ns}/issues/absent`, { title: "x" }),
    await send(w.token, "POST", `${at}/comments`, { body: "c" }),
    await send(w.token, "PATCH", `${at}/comments/9`, { body: "absent" }),
    await get(w.token, at),
    await get(w.token, `${w.ns}/issues?state=all`),
    await send(w.token, "POST", "/v1/namespaces/ledger-sweep-missing/issues", { title: "x" }, idem("c")),
  ];
  expect(answers.map((a) => a.status)).toEqual([201, 200, 409, 412, 404, 201, 404, 200, 200, 404]);
  expect(answers.map((a) => [direct(a).ns, direct(a).config])).toEqual(answers.map(() => [0, 0]));
  expect(answers.map((a) => direct(a).issue)).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 0, 0]);
});
