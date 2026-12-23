// Focused unit tests for what the checker does not reach: names, tokens, paging.
import { expect, test } from "vitest";
import * as M from "../../src/core/merge.ts";
import * as names from "../../src/core/names.ts";
import * as E from "../../src/core/entity.ts";
import * as S from "../../src/core/shard.ts";
import { andThen, getOr, head, map, none, some } from "../../src/core/option.ts";
import type { Option } from "../../src/core/option.ts";
import { LIMITS, defaultRecord } from "../../src/core/pool.ts";
import type { Limits } from "../../src/core/pool.ts";
import { selectTop } from "../../src/core/query.ts";
import type { Cursor, Dir, Order } from "../../src/core/query.ts";
import * as R from "../../src/core/rate.ts";
import * as T from "../../src/core/token.ts";
import type { Row } from "../../src/core/types.ts";

test("names: validate first, then fold; reserved and non-ASCII characters are rejected", () => {
  expect(names.key("Fix-Login")).toEqual(some("fix-login"));
  expect(names.key("FIX-LOGIN")).toEqual(names.key("fix-login"));
  expect(["a/b", "a#1", "a:b", "ａ", "é", "", "x".repeat(129)].map(names.key)).toEqual(Array(7).fill(none));
  expect(names.namespace("x".repeat(65))).toEqual(none);
});

const ACCOUNT_ID = "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const NAMESPACE_ID = "ns_bbbbbbbbbbbbbbbbbbbbbbbbbb";
test("IDs: 128 bits in base32, told apart by their prefix; a reserved account is the only other account ID", () => {
  const [zeros, ones] = [new Uint8Array(names.ID_BYTES), new Uint8Array(names.ID_BYTES).fill(255)];
  expect([names.accountIdFrom(zeros), names.namespaceIdFrom(ones)]).toEqual([some(ACCOUNT_ID), some("ns_7777777777777777777777777y".replace("y", "4"))]);
  expect([names.accountId(NAMESPACE_ID), names.namespaceId(ACCOUNT_ID), names.accountId("acme"), names.accountId("internal-"), names.accountId("internal-a/b"), names.accountId(ACCOUNT_ID.toUpperCase())]).toEqual(Array(6).fill(none));
  expect([names.accountId("internal-canary"), names.internal("internal-canary"), names.internal(ACCOUNT_ID)]).toEqual([some("internal-canary"), true, false]);
});

test("object names: built from IDs, with no class, version or namespace name in them, and a shard's name gives its pool back", () => {
  const made = andThen(names.accountId(ACCOUNT_ID), (a) => andThen(names.namespaceId(NAMESPACE_ID), (id) => andThen(names.namespace("Main"), (n) => map(names.key("Fix-Login"), (k) => [
    names.accountName(a), names.namespaceName(a, n), names.issueName(id, k), names.shardName(names.issuePool(id), 0), names.shardName(names.namespacePool(a), 12),
  ]))));
  expect(made).toEqual(some([ACCOUNT_ID, `${ACCOUNT_ID}/main`, `${NAMESPACE_ID}/fix-login`, `${NAMESPACE_ID}/0`, `${ACCOUNT_ID}/12`]));
  expect([`${NAMESPACE_ID}/0`, `${ACCOUNT_ID}/12`, `${NAMESPACE_ID}/01`, NAMESPACE_ID, "a/b/0"].map(names.parseShard)).toEqual([some({ pool: NAMESPACE_ID, n: 0 }), some({ pool: ACCOUNT_ID, n: 12 }), none, none, none]);
});

const claims: T.Claims = { token_id: "t", ancestors: [], account_id: ACCOUNT_ID, jurisdiction: "", location_hint: "", scope: "main", actions: ["read", "write", "mint"], issued_at: 100, root_issued_at: 100, expires_at: 1_000_000 };

test("tokens: scope levels and actions", () => {
  expect(T.allows(claims, "read", "main")).toBe(true);
  expect(T.allows(claims, "read", "main/k1")).toBe(true);
  expect(T.allows(claims, "read", "mainx")).toBe(false);
  expect(T.allows(claims, "read", "other/k1")).toBe(false);
  expect(T.allows(claims, "read", "")).toBe(false); // account-level calls need "*"
  expect(T.allows(claims, "admin", "main")).toBe(false);
  expect(T.allows({ ...claims, scope: "*" }, "read", "")).toBe(true);
  expect(T.allows({ ...claims, scope: "main/k1" }, "write", "main")).toBe(false);
});

test("tokens: expiry and revocation", () => {
  expect(T.validity(claims, 999_999, T.noRevocations)).toBe("valid");
  expect(T.validity(claims, 1_000_000, T.noRevocations)).toBe("expired");
  expect(T.validity(claims, 500, { revoked_before: 0, revoked: ["t"] })).toBe("revoked");
  expect(T.validity(claims, 500, { revoked_before: 101, revoked: [] })).toBe("revoked");
  expect(T.validity(claims, 500, { revoked_before: 100, revoked: [] })).toBe("valid"); // strictly before
});

test("tokens: two roots issued in the same millisecond are kept or ended together by time, and separated by token id", () => {
  const old: T.Claims = { ...claims, token_id: "old" };
  const replacement: T.Claims = { ...claims, token_id: "replacement" };
  const judged = (r: T.Revocations): readonly T.Validity[] => [old, replacement].map((c) => T.validity(c, 500, r));
  expect(old.root_issued_at).toBe(replacement.root_issued_at);
  expect(judged({ revoked_before: replacement.root_issued_at, revoked: [] })).toEqual(["valid", "valid"]); // before is exclusive
  expect(judged({ revoked_before: replacement.root_issued_at + 1, revoked: [] })).toEqual(["revoked", "revoked"]);
  expect(judged({ revoked_before: 0, revoked: ["old"] })).toEqual(["revoked", "valid"]);
});

test("tokens: a revocation by time is judged on the root's issue time, so a rotation keeps the replacement and ends the old family", () => {
  const ask = { scope: "*", actions: ["read", "admin", "mint"] as const, ttl_seconds: 600, jurisdiction: none, location_hint: none };
  const rootAt = (now: number, token_id: string): T.Claims => {
    const made = T.mint({ t: "magic" }, { ...ask, account_id: some(ACCOUNT_ID) }, { now, token_id });
    return made.t === "ok" ? made.value : claims;
  };
  const childAt = (parent: T.Claims, now: number): T.Claims => {
    const made = T.mint({ t: "token", claims: parent }, { ...ask, account_id: none, ttl_seconds: 60 }, { now, token_id: `${parent.token_id}-child-${now}` });
    return made.t === "ok" ? made.value : claims;
  };
  // Two roots one millisecond apart in the same second. The operator revokes before the replacement's issue time.
  const [old, replacement] = [rootAt(5_000_100, "old"), rootAt(5_000_101, "replacement")];
  const cut: T.Revocations = { revoked_before: replacement.issued_at, revoked: [] };
  const before = childAt(old, 5_000_100);
  // Minted after the cut by the revoked root (an isolate still holding the old record lets the mint through).
  const after = childAt(old, 5_009_000);
  const grandchild = childAt(after, 5_009_500);
  expect([after.issued_at > cut.revoked_before, after.root_issued_at, grandchild.root_issued_at]).toEqual([true, old.issued_at, old.issued_at]);
  expect([old, before, after, grandchild].map((c) => T.validity(c, 5_010_000, cut))).toEqual(Array(4).fill("revoked"));
  expect([replacement, childAt(replacement, 5_000_101), childAt(replacement, 5_009_000)].map((c) => T.validity(c, 5_010_000, cut))).toEqual(Array(3).fill("valid"));
  // Claims that lie about the root are not claims: a root whose root time is not its own, a child older than its root.
  expect([{ ...old, root_issued_at: old.issued_at + 1 }, { ...old, root_issued_at: old.issued_at - 1 }, { ...after, root_issued_at: after.issued_at + 1 }].map(T.decodeClaims)).toEqual(Array(3).fill(none));
});

test("tokens: parse round-trips and rejects malformed input", () => {
  const token = `${T.signingInput("k1", claims)}.mac`;
  expect(T.parse(token)).toMatchObject({ t: "some", value: { kid: "k1", mac: "mac", claims } });
  expect([token.replace("iss_v6", "iss_v5"), "a.b.c", `iss_v6.k1.${btoa("{}")}.m`, ""].map(T.parse)).toEqual(Array(4).fill(none));
});

test("tokens: a token cannot mint wider scope, more actions, a later expiry or another account", () => {
  const minter: T.Minter = { t: "token", claims };
  const env = { now: 200, token_id: "new" };
  const ask = (over: Partial<T.MintRequest>): string =>
    T.mint(minter, { account_id: none, scope: "main/k1", actions: ["read"], ttl_seconds: 100, jurisdiction: none, location_hint: none, ...over }, env).t;
  expect(ask({})).toBe("ok");
  expect(ask({ scope: "main" })).toBe("ok");
  expect([ask({ scope: "*" }), ask({ scope: "other" }), ask({ actions: ["admin"] }), ask({ ttl_seconds: 1001 }), ask({ account_id: some("internal-evil") })]).toEqual(
    Array(5).fill("err"),
  );
  expect(T.mint({ t: "token", claims: { ...claims, actions: ["read"] } }, { account_id: none, scope: "main", actions: ["read"], ttl_seconds: 1, jurisdiction: none, location_hint: none }, env).t).toBe("err");
  expect(T.mint({ t: "magic" }, { account_id: some("internal-any"), scope: "*", actions: ["admin", "mint"], ttl_seconds: T.MAX_TTL_S, jurisdiction: none, location_hint: none }, env).t).toBe("ok");
  expect(T.mint({ t: "magic" }, { account_id: some("internal-any"), scope: "*", actions: ["admin"], ttl_seconds: T.MAX_TTL_S + 1, jurisdiction: none, location_hint: none }, env).t).toBe("err");
});

test("tokens: a child that overshoots its minter only by rounding to the second is given the minter's expiry", () => {
  // Minted 1 ms before a second ends, for 60 s: it expires on the whole second, 999 ms sooner than 60 s imply.
  const parent: T.Claims = { ...claims, scope: "*", issued_at: 5_000_999, root_issued_at: 5_000_999, expires_at: 5_060_000 };
  const child = ({ now, ttl_seconds }: Readonly<{ now: number; ttl_seconds: number }>): number | T.MintError => {
    const made = T.mint({ t: "token", claims: parent }, { account_id: none, scope: "*", actions: ["read"], ttl_seconds, jurisdiction: none, location_hint: none }, { now, token_id: "child" });
    return made.t === "ok" ? made.value.expires_at : made.error;
  };
  // The same 60 s: 0 ms after, 1 ms after across a second, 999 ms after.
  expect([5_000_999, 5_001_000, 5_001_998].map((now) => child({ now, ttl_seconds: 60 }))).toEqual(Array(3).fill(parent.expires_at));
  // 1,000 ms or more past what the parent's lifetime implies is refused.
  expect([child({ now: 5_001_999, ttl_seconds: 60 }), child({ now: 5_000_999, ttl_seconds: 61 })]).toEqual(["forbidden", "forbidden"]);
});

// 1,000 rows spread over 2 shards with ties in the sort value; walk every page through the real list machine.
const rows: readonly Row[] = Array.from({ length: 1000 }, (_, i) => ({
  id: `k${String(i).padStart(4, "0")}`,
  display_id: `K${i}`,
  revision: 1,
  created_at: 1000 + Math.floor(i / 3),
  updated_at: 5000 - Math.floor(i / 7),
  state: i % 4 === 0 ? "closed" : "open",
  title: "t",
  creator: "u",
  assignee: none,
  comment_count: 0,
  labels: [],
}));
const record = defaultRecord(NAMESPACE_ID);
const shardRows = (shard: string): readonly Row[] => rows.filter((_, i) => (i % 5 < 2 ? 0 : 1) === record.listable.indexOf(shard));

const page = (q: M.ListQ): M.Page => {
  const run = (st: M.ListStep, pending: readonly M.ListEffect[]): M.ListReply =>
    st.reply.t !== "pending"
      ? st.reply
      : run(
          ...((): [M.ListStep, readonly M.ListEffect[]] => {
            const e = head(pending);
            const next =
              e.t === "some" && e.value.t === "top"
                ? M.listStep(st.state, {
                    t: "read",
                    shard: e.value.shard,
                    result: some({ rows: selectTop(shardRows(e.value.shard), e.value.q), version: 1, pool_version: 0 }),
                  })
                : M.listStep(st.state, { t: "pool", record: none });
            return [next, [...pending.slice(1), ...next.effects]];
          })(),
        );
  const start = M.listStart(q, record);
  const reply = run(start, start.effects);
  return reply.t === "page" ? reply.page : { rows: [], next: none, etag: "", k: 0, pool_version: 0, stats: start.state.stats };
};

const walk = (order: Order, dir: Dir, after: Option<Cursor>, seen: readonly string[]): readonly string[] => {
  const p = page({ order, dir, filter: M.noFilter, after, per_page: 30 });
  const all = [...seen, ...p.rows.map((r) => r.id)];
  return p.next.t === "some" ? walk(order, dir, p.next, all) : all;
};

test.each([
  ["created", "desc"],
  ["created", "asc"],
  ["updated", "desc"],
  ["updated", "asc"],
] as const)("paging: a %s %s walk over 1,000 rows returns each exactly once, in order", (order, dir) => {
  const ids = walk(order, dir, none, []);
  expect(ids.length).toBe(1000);
  expect(new Set(ids).size).toBe(1000);
  const expected = selectTop(rows, { order, dir, filter: M.noFilter, after: none, limit: 1000 }).map((r) => r.id);
  expect(ids).toEqual(expected);
});

test("cursor round-trips; garbage decodes to none", () => {
  expect(M.decodeCursor(M.encodeCursor([123, "k1"]))).toEqual(some([123, "k1"]));
  expect(M.decodeCursor("!!!")).toEqual(none);
});

test("index retries are bounded without a counter: waits grow with the change's age and stop at the horizon", () => {
  const live = (updated_at: number): E.Live => ({
    t: "live",
    identity: { account_id: "a", namespace_id: "i", namespace: "n", id: "k", display: "k", create_token: "t", create_hash: "", creator: "u", created_at: 0 },
    data: { t: "namespace", archived: false, importing: false, place: T.ANYWHERE },
    updated_at,
    last_op: "t",
    sync: { revision: 1, indexed_revision: 0, home: none },
  });
  const wait = (age: number): number => getOr(map(E.retryAt(live(0), age), (at) => at - age - LIMITS.rpc_shard_write_ms), -1);
  expect([0, 500, 4_000, 60_000, LIMITS.retry_horizon_ms].map(wait)).toEqual([1_000, 1_000, 4_000, 60_000, LIMITS.retry_horizon_ms]);
  expect(E.retryAt(live(0), LIMITS.retry_horizon_ms + 1)).toEqual(none);
});

test("a shard's version is stored as a lease: one meta row per wake, and no version is ever given for two contents", () => {
  const row = (revision: number): Row => ({ id: "k", display_id: "k", revision, created_at: 1, updated_at: revision, state: "open", title: "t", creator: "u", assignee: none, comment_count: 0, labels: ["kept"] });
  // What the shell does: apply a put, keep the meta row it was told to store, and wake from that row alone.
  type Run = Readonly<{ shard: S.Shard; stored: Option<S.Meta>; held: Option<Row>; metas: number; labels: number; versions: readonly number[] }>;
  const put = (run: Run, revision: number): Run => {
    const step = S.put({ shard: run.shard, existing: run.held, row: row(revision), env: { now: 0 }, limits: LIMITS });
    const metas = step.effects.flatMap((effect) => (effect.t === "meta" ? [effect.meta] : []));
    return { shard: step.shard, stored: getOr(map(head(metas), some), run.stored), held: some(row(revision)), metas: run.metas + metas.length, labels: run.labels + step.effects.filter((effect) => effect.t === "label_add" || effect.t === "label_del").length, versions: [...run.versions, step.shard.meta.version] };
  };
  const wake = (run: Run): Run => {
    const shard = getOr(map(run.stored, (stored) => S.woken(0, stored)), S.initial(0));
    return { ...run, shard, versions: [...run.versions, shard.meta.version] };
  };
  const fresh: Run = { shard: S.initial(0), stored: none, held: none, metas: 0, labels: 0, versions: [] };
  // Three puts, a wake, a wake with no put, two puts, a wake: each content has its own version, in rising order.
  const ran = wake([4, 5].reduce(put, wake(wake([1, 2, 3].reduce(put, fresh)))));
  // The same version twice only where nothing was put in between (the second wake).
  const lease = S.VERSION_LEASE;
  expect(ran.versions).toEqual([1, 2, 3, 1 + lease, 1 + lease, 2 + lease, 3 + lease, 2 + 2 * lease]);
  // One meta row for each wake that put something (2), not one per put (5); the label the row kept was written once.
  expect([ran.metas, ran.labels]).toEqual([2, 1]);
});

test("RPC bounds nest: a call made inside another gives up first, and a second send is sent in time to be answered", () => {
  const L: Limits = LIMITS;
  // inner before outer: the object behind the cache before the read through it, the fan-out before the gateway's wait for it
  expect([L.rpc_config_source_ms < L.rpc_config_ms, L.rpc_list_run_ms < L.rpc_list_ms, L.rpc_shard_read_ms < L.rpc_list_run_ms, L.rpc_flag_replica_ms < L.rpc_flags_fill_ms]).toEqual([true, true, true, true]);
  // a write waits for its index inside the entity's bound, and is not sent twice while it only waits for that
  expect([L.awaited_create_ms < L.rpc_hedge_ms, L.awaited_put_ms < L.awaited_create_ms]).toEqual([true, true]);
  // the second send has at least half the bound left
  expect([L.rpc_hedge_ms * 2 <= L.rpc_entity_ms, L.rpc_read_hedge_ms * 2 <= L.rpc_entity_read_ms, L.rpc_shard_hedge_ms * 2 <= L.rpc_shard_read_ms]).toEqual([true, true, true]);
  // the list promise (README) is no shorter than the cut-off it follows from
  expect(L.rpc_list_run_ms <= L.list_ms).toBe(true);
});

test("tokens: a place is set by an operator, inherited by every minted token, and never changed", () => {
  const env = { now: 200, token_id: "new" };
  const ask = { account_id: some(ACCOUNT_ID), scope: "*", actions: ["read", "mint"] as const, ttl_seconds: 100 };
  const root = T.mint({ t: "magic" }, { ...ask, jurisdiction: some("eu"), location_hint: some("weur") }, env);
  const rootClaims = root.t === "ok" ? root.value : claims;
  expect([rootClaims.jurisdiction, rootClaims.location_hint]).toEqual(["eu", "weur"]);
  const child = (jurisdiction: Option<T.Jurisdiction>, location_hint: Option<T.Location>) =>
    T.mint({ t: "token", claims: rootClaims }, { account_id: none, scope: "*", actions: ["read"], ttl_seconds: 10, jurisdiction, location_hint }, { now: 201, token_id: "c" });
  const inherited = child(none, none);
  expect(inherited.t === "ok" ? [inherited.value.jurisdiction, inherited.value.location_hint] : []).toEqual(["eu", "weur"]);
  expect([child(some("eu"), some("weur")).t, child(some("us"), none).t, child(none, some("apac")).t, child(some(""), none).t]).toEqual(["ok", "err", "err", "err"]);
  // a token from before places existed decodes as placed nowhere
  expect(map(T.decodeClaims({ token_id: "t", ancestors: [], account_id: ACCOUNT_ID, scope: "*", actions: ["read"], issued_at: 1, root_issued_at: 1, expires_at: 2 }), (c) => [c.jurisdiction, c.location_hint])).toEqual(some(["", ""]));
  expect(T.decodeClaims({ token_id: "t", ancestors: [], account_id: ACCOUNT_ID, jurisdiction: "mars", scope: "*", actions: ["read"], issued_at: 1, root_issued_at: 1, expires_at: 2 })).toEqual(none);
});

test("the isolate memo holds a byte budget: oldest entries go first, and a value over the budget is not kept", async () => {
  const { memo } = await import("../../src/cache.ts");
  const held = memo<string>({ budget_bytes: 100, weigh: (value) => value.length });
  ["a", "b", "c"].forEach((key) => held.set(key, "x".repeat(40), 0));
  expect(["a", "b", "c"].map((key) => held.get(key, 0).t)).toEqual(["none", "some", "some"]);
  held.set("d", "x".repeat(500), 0);
  expect(["b", "c", "d"].map((key) => held.get(key, 0).t)).toEqual(["some", "some", "none"]);
});

test("rate: a probe account (internal-ratelimit-*) is counted like a customer; other internal accounts are exempt", () => {
  const counted = ({ account_id, method }: Readonly<{ account_id: string; method: string }>) => R.countedAs({ account_id, method, tight: ["internal-ratelimit-held"], internal: names.internal(account_id) });
  expect([
    counted({ account_id: "c1", method: "PATCH" }),
    counted({ account_id: "internal-ratelimit-probe", method: "PATCH" }),
    counted({ account_id: "internal-ratelimit-probe", method: "GET" }),
    counted({ account_id: "internal-smoke", method: "PATCH" }),
    counted({ account_id: "internal-ratelimit-held", method: "GET" }),
  ]).toEqual([
    { t: "counted", allowance: "write" },
    { t: "counted", allowance: "write" },
    { t: "counted", allowance: "read" },
    { t: "exempt" },
    { t: "counted", allowance: "tight" },
  ]);
});
