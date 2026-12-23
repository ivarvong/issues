// The touch ledger (spec.md, "Touch ledger"): which Durable Objects each operation may call.
// In test mode every response lists its touches in X-Touched. Only `via: "direct"` is counted: vitest does
// not run Workers Cache, so every cached config read misses here and shows as `cache_miss`.
import { expect, test } from "vitest";
import { object, str } from "../../src/core/decode.ts";
import { getOr, map, none } from "../../src/core/option.ts";
import type { Touched } from "../../src/core/types.ts";
import { accountId, call, get, header, idem, mint, read, send, world } from "../support/client.ts";
import type { Got } from "../support/client.ts";
import { TEST_MAGIC_TOKEN } from "../support/fixtures.ts";

type Counts = Readonly<{ issue: number; namespace: number; shard: number; config: number }>;
const count = (touched: Touched): Counts => {
  const of = (cls: string): number => touched.filter((t) => t.via === "direct" && t.cls === cls).length;
  return { issue: of("issue"), namespace: of("namespace"), shard: of("shard"), config: of("config") };
};
// A response with no readable X-Touched header counts as -1 everywhere, so it can satisfy no row.
const MISSING: Counts = { issue: -1, namespace: -1, shard: -1, config: -1 };
const direct = (got: Got): Counts => getOr(map(got.touched, count), MISSING);

test("minting a token touches the account object once, to record the mint, by any route", async () => {
  const minted = await send(TEST_MAGIC_TOKEN, "POST", "/v1/tokens", { account_id: await accountId("acme"), scope: "*", actions: ["read", "mint"], ttl_seconds: 600 });
  const token = getOr(map(read(minted, object({ token: str })), (b) => b.token), "");
  const again = await send(token, "POST", "/v1/tokens", { scope: "*", actions: ["read"], ttl_seconds: 60 });
  expect([minted.status, direct(minted), again.status, direct(again)]).toEqual([201, { issue: 0, namespace: 0, shard: 0, config: 1 }, 201, { issue: 0, namespace: 0, shard: 0, config: 1 }]);
});

test("revoking a token touches the account object once", async () => {
  const w = await world("ledger-revoke");
  const revoked = await send(w.token, "POST", "/v1/tokens/revoke", { before: "1970-01-01T00:00:00.000Z" });
  expect([revoked.status, direct(revoked)]).toEqual([200, { issue: 0, namespace: 0, shard: 0, config: 1 }]);
});

test("reading an issue or its comments touches exactly one issue object", async () => {
  const w = await world("ledger-read");
  await send(w.token, "PUT", `${w.namespace}/issues/one`, { title: "One" }, idem("a"));
  const one = { issue: 1, namespace: 0, shard: 0, config: 0 };
  const got = await get(w.token, `${w.namespace}/issues/one`);
  expect([got.status, direct(got)]).toEqual([200, one]);
  expect(direct(await get(w.token, `${w.namespace}/issues/one`, { "if-none-match": header(got, "etag") }))).toEqual(one);
  expect(direct(await get(w.token, `${w.namespace}/issues/one/comments`))).toEqual(one);
  expect(direct(await get(w.token, `${w.namespace}/issues/absent`))).toEqual(one);
});

test("creating an issue touches one issue object and at most one shard", async () => {
  const w = await world("ledger-create");
  const put = await send(w.token, "PUT", `${w.namespace}/issues/one`, { title: "One" }, idem("a"));
  const post = await send(w.token, "POST", `${w.namespace}/issues`, { title: "Two" }, idem("b"));
  expect([put.status, post.status]).toEqual([201, 201]);
  [put, post].forEach((got) => {
    const c = direct(got);
    expect({ ...c, shard: 0 }).toEqual({ issue: 1, namespace: 0, shard: 0, config: 0 });
    expect(c.shard).toBeGreaterThanOrEqual(0);
    expect(c.shard).toBeLessThanOrEqual(1);
    expect(c.shard).toBe(header(got, "x-indexed") === "true" ? 1 : c.shard); // an indexed write made its one put
  });
});

test("a patch touches one issue object and at most one shard, whatever it changes", async () => {
  const w = await world("ledger-patch");
  await send(w.token, "PUT", `${w.namespace}/issues/one`, { title: "One" }, idem("a"));
  const listed = await Promise.all([{ title: "One, renamed" }, { state: "closed" }, { state: "open", labels: ["bug"] }, { body: "Body only." }].map((change) => send(w.token, "PATCH", `${w.namespace}/issues/one`, change)));
  listed.forEach((got) => {
    const c = direct(got);
    expect([got.status, { ...c, shard: 0 }]).toEqual([200, { issue: 1, namespace: 0, shard: 0, config: 0 }]);
    expect(c.shard).toBeGreaterThanOrEqual(0);
    expect(c.shard).toBeLessThanOrEqual(1);
  });
});

test("comments: add and remove touch one issue object and at most one shard, an edit touches no shard", async () => {
  const w = await world("ledger-comments");
  const at = `${w.namespace}/issues/one`;
  await send(w.token, "PUT", at, { title: "One" }, idem("a"));
  const added = await send(w.token, "POST", `${at}/comments`, { body: "first" });
  const edited = await send(w.token, "PATCH", `${at}/comments/1`, { body: "first, edited" });
  const removed = await call(w.token, "DELETE", `${at}/comments/1`, none, {});
  expect([added.status, edited.status, removed.status]).toEqual([201, 200, 204]);
  expect(direct(edited)).toEqual({ issue: 1, namespace: 0, shard: 0, config: 0 });
  [added, removed].forEach((got) => {
    const c = direct(got);
    expect({ ...c, shard: 0 }).toEqual({ issue: 1, namespace: 0, shard: 0, config: 0 });
    expect(c.shard).toBeGreaterThanOrEqual(0);
    expect(c.shard).toBeLessThanOrEqual(1);
  });
});

test("namespaces: create and archive touch one namespace object and at most one shard, a read touches no shard", async () => {
  const w = await world("ledger-namespace");
  const created = await call(w.token, "PUT", "/v1/namespaces/ledger-namespace-2", none, idem("a"));
  const got = await get(w.token, "/v1/namespaces/ledger-namespace-2");
  const archived = await send(w.token, "PATCH", "/v1/namespaces/ledger-namespace-2", { archived: true });
  expect([created.status, got.status, archived.status]).toEqual([201, 200, 200]);
  expect(direct(got)).toEqual({ issue: 0, namespace: 1, shard: 0, config: 0 });
  [created, archived].forEach((res) => {
    const c = direct(res);
    expect({ ...c, shard: 0 }).toEqual({ issue: 0, namespace: 1, shard: 0, config: 0 });
    expect(c.shard).toBeGreaterThanOrEqual(0);
    expect(c.shard).toBeLessThanOrEqual(1);
  });
});

test("a list fan-out reads each shard of the pool and touches no entity or account object", async () => {
  const w = await world("ledger-list");
  await send(w.token, "PUT", `${w.namespace}/issues/one`, { title: "One" }, idem("a"));
  const lists = await Promise.all([get(w.token, `${w.namespace}/issues?state=all`), get(w.token, `${w.namespace}/issues?per_page=1`), get(w.token, "/v1/namespaces")]);
  lists.forEach((got) => {
    const shards = getOr(map(got.touched, (ts) => ts.filter((t) => t.via === "direct" && t.cls === "shard").map((t) => t.name)), []);
    expect([got.status, { ...direct(got), shard: 0 }]).toEqual([200, { issue: 0, namespace: 0, shard: 0, config: 0 }]);
    expect(new Set(shards).size).toBe(2); // k = 2: a pool starts with two shards
    expect(shards.length).toBeGreaterThanOrEqual(2); // k reads, plus refills
  });
});

test("no issue path calls a namespace or account object, whatever the outcome", async () => {
  const w = await world("ledger-sweep");
  const at = `${w.namespace}/issues/one`;
  const answers = [
    await send(w.token, "PUT", at, { title: "One" }, idem("a")),
    await send(w.token, "PUT", at, { title: "One" }, idem("a")),
    await send(w.token, "PUT", at, { title: "One" }, idem("b")),
    await send(w.token, "PATCH", at, { title: "stale" }, { "if-match": '"7"' }),
    await send(w.token, "PATCH", `${w.namespace}/issues/absent`, { title: "x" }),
    await send(w.token, "POST", `${at}/comments`, { body: "c" }),
    await send(w.token, "PATCH", `${at}/comments/9`, { body: "absent" }),
    await get(w.token, at),
    await get(w.token, `${w.namespace}/issues?state=all`),
    await send(w.token, "POST", "/v1/namespaces/ledger-sweep-missing/issues", { title: "x" }, idem("c")),
  ];
  expect(answers.map((a) => a.status)).toEqual([201, 200, 409, 412, 404, 201, 404, 200, 200, 404]);
  expect(answers.map((a) => [direct(a).namespace, direct(a).config])).toEqual(answers.map(() => [0, 0]));
  expect(answers.map((a) => direct(a).issue)).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 0, 0]);
});

test("feature flags: a request reads the flag records through the cache, never directly; only the operator's endpoints call the objects", async () => {
  // A new account's first request: its revocations and its flag overrides are read, each a cache miss here.
  const token = await mint("ledger-flags");
  const first = await get(token, "/v1/namespaces/absent");
  const config = getOr(map(first.touched, (ts) => ts.filter((t) => t.cls === "config")), []);
  expect([first.status, direct(first).config, config.length >= 1, config.every((t) => t.via === "cache_miss")]).toEqual([404, 0, true, true]);
  // The operator reads the three replicas of the ruleset, and one account's object.
  const ruleset = await get(TEST_MAGIC_TOKEN, "/v1/flags");
  const replicas = getOr(map(ruleset.touched, (ts) => ts.filter((t) => t.via === "direct").map((t) => t.name).toSorted()), []);
  expect([ruleset.status, replicas, direct(ruleset)]).toEqual([200, ["flags-0", "flags-1", "flags-2"], { issue: 0, namespace: 0, shard: 0, config: 3 }]);
  const account = await get(TEST_MAGIC_TOKEN, `/v1/accounts/${await accountId("ledger-flags")}/flags`);
  expect([account.status, direct(account)]).toEqual([200, { issue: 0, namespace: 0, shard: 0, config: 1 }]);
});
