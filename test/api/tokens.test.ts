// What a token can learn about itself, and what an account's admin can learn about the account's tokens
// (README "Tokens"): GET /v1/tokens/self and GET /v1/tokens.
import { afterEach, expect, test, vi } from "vitest";
import { array, bool, object, str, tri } from "../../src/core/decode.ts";
import { andThen, getOr, map, none, option } from "../../src/core/option.ts";
import type { Option } from "../../src/core/option.ts";
import type { Decoder } from "../../src/core/decode.ts";
import { door } from "../../src/rpc.ts";
import { errorCode, get, header, read, send } from "../support/client.ts";
import type { Got } from "../support/client.ts";
import { TEST_MAGIC_TOKEN } from "../support/fixtures.ts";

const pass = door.pass;
afterEach(() => {
  vi.restoreAllMocks();
});

const issued = object({ token: str, token_id: str });
type Issued = Readonly<{ token: string; token_id: string }>;
const NONE: Issued = { token: "", token_id: "" };
const root = async (account: string): Promise<Issued> =>
  getOr(read(await send(TEST_MAGIC_TOKEN, "POST", "/v1/tokens", { account, scope: "*", actions: ["read", "write", "admin", "mint"], ttl_seconds: 600 }), issued), NONE);
const child = async ({ from, scope, actions }: Readonly<{ from: Issued; scope: string; actions: readonly string[] }>): Promise<Issued> =>
  getOr(read(await send(from.token, "POST", "/v1/tokens", { scope, actions, ttl_seconds: 300 }), issued), NONE);

// A field that is null when there is nothing: read as none.
const nullOr = <T>(decoder: Decoder<T>): Decoder<Option<T>> => (u) => map(tri(decoder)(u), (held) => getOr(held, none));

test("a token sees its own claims, whatever its actions, and is refused like anywhere else once revoked", async () => {
  const admin = await root("tokens-self");
  const reader = await child({ from: admin, scope: "web", actions: ["read"] });
  const seen = await get(reader.token, "/v1/tokens/self");
  const claims = object({ token_id: str, account: str, scope: str, actions: array(str), issued_at: str, expires_at: str, parent: str, ancestors: array(str), jurisdiction: nullOr(str) });
  expect([seen.status, header(seen, "cache-control"), map(read(seen, claims), (c) => [c.token_id, c.account, c.scope, c.actions, c.parent, c.ancestors, c.jurisdiction.t, Date.parse(c.expires_at) > Date.parse(c.issued_at)])]).toEqual([
    200,
    "private, no-cache",
    { t: "some", value: [reader.token_id, "tokens-self", "web", ["read"], admin.token_id, [admin.token_id], "none", true] },
  ]);
  // A query, a body or an operator token is refused as on any other read.
  expect([(await get(reader.token, "/v1/tokens/self?x=1")).status, (await get(TEST_MAGIC_TOKEN, "/v1/tokens/self")).status]).toEqual([400, 403]);
  expect((await send(admin.token, "POST", "/v1/tokens/revoke", { token_id: reader.token_id })).status).toBe(200);
  const refused = await get(reader.token, "/v1/tokens/self");
  expect([refused.status, errorCode(refused)]).toEqual([401, "token_revoked"]);
});

const listed = object({ token_id: str, parent: nullOr(str), scope: str, actions: array(str), issued_at: str, expires_at: str, revoked: bool, revocation: nullOr(object({ by: str, token_id: str })) });
type Listed = Readonly<{ token_id: string; parent: Option<string>; revoked: boolean; revocation: Option<Readonly<{ by: string; token_id: string }>> }>;
const page = object({ items: array(listed), recorded_since: str });
const nextOf = (got: Got): Option<string> => andThen(option(/<https:\/\/issues\.test([^>]+)>; rel="next"/.exec(header(got, "link"))), (found) => option(found[1]));
// Every item of every page, following each page's Link header (at most 20 items: the test lists 4).
const walk = async ({ token, path, seen }: Readonly<{ token: string; path: string; seen: readonly Listed[] }>): Promise<readonly Listed[]> => {
  const got = await get(token, path);
  const items = [...seen, ...getOr(map(read(got, page), (p) => p.items), [])];
  const next = nextOf(got);
  return got.status === 200 && next.t === "some" && items.length < 20 ? walk({ token, path: next.value, seen: items }) : items;
};

test("an admin lists the account's tokens with their parent and revoked state, a page at a time; a narrower token is 403", async () => {
  const admin = await root("tokens-list");
  const minter = await child({ from: admin, scope: "*", actions: ["read", "mint"] });
  const grandchild = await child({ from: minter, scope: "web", actions: ["read"] });
  const writer = await child({ from: admin, scope: "web", actions: ["read", "write"] });
  expect((await send(admin.token, "POST", "/v1/tokens/revoke", { token_id: minter.token_id })).status).toBe(200);

  const first = await get(admin.token, "/v1/tokens?per_page=2");
  expect([first.status, map(read(first, page), (p) => p.items.length), nextOf(first).t, getOr(andThen(first.body, (b) => option(JSON.stringify(b).includes(admin.token))), true)]).toEqual([200, { t: "some", value: 2 }, "some", false]);
  const all = await walk({ token: admin.token, path: "/v1/tokens?per_page=2", seen: [] });
  const shown = (t: Issued): Option<readonly unknown[]> => map(option(all.find((item) => item.token_id === t.token_id)), (item) => [getOr(item.parent, "root"), item.revoked, getOr(map(item.revocation, (r) => `${r.by}:${r.token_id}`), "")]);
  expect([all.length, shown(admin), shown(minter), shown(grandchild), shown(writer)]).toEqual([
    4,
    { t: "some", value: ["root", false, ""] },
    { t: "some", value: [admin.token_id, true, `token_id:${minter.token_id}`] },
    { t: "some", value: [minter.token_id, true, `token_id:${minter.token_id}`] },
    { t: "some", value: [admin.token_id, false, ""] },
  ]);
  // The list agrees with what each token gets when it is presented.
  const presented = await Promise.all([admin, minter, grandchild, writer].map(async (t) => (await get(t.token, "/v1/tokens/self")).status));
  expect(presented).toEqual([admin, minter, grandchild, writer].map((t) => (getOr(map(option(all.find((item) => item.token_id === t.token_id)), (item) => item.revoked), true) ? 401 : 200)));

  const reader = await child({ from: admin, scope: "*", actions: ["read"] });
  expect([(await get(writer.token, "/v1/tokens")).status, (await get(reader.token, "/v1/tokens")).status, (await get(admin.token, "/v1/tokens?per_page=101")).status, (await get(admin.token, "/v1/tokens?after=nonsense")).status]).toEqual([403, 403, 400, 400]);
});

test("a mint whose record cannot be written issues no token", async () => {
  vi.spyOn(door, "pass").mockImplementation((at, work) => (at === "config.source" ? Promise.reject(new Error("unrecorded")) : pass(at, work)));
  const refused = await send(TEST_MAGIC_TOKEN, "POST", "/v1/tokens", { account: "tokens-unrecorded", scope: "*", actions: ["admin"], ttl_seconds: 60 });
  vi.restoreAllMocks();
  expect([refused.status, header(refused, "retry-after"), errorCode(refused), getOr(andThen(refused.body, (b) => option(JSON.stringify(b).includes("iss_v5"))), true)]).toEqual([503, "1", "unavailable", false]);
  // Nothing was recorded either: the account's first recorded token is the next one, and recording began with it.
  const admin = await root("tokens-unrecorded");
  const issuedAt = getOr(map(read(await get(admin.token, "/v1/tokens/self"), object({ issued_at: str })), (c) => c.issued_at), "");
  const listing = await get(admin.token, "/v1/tokens");
  expect(map(read(listing, page), (p) => [p.items.map((item) => item.token_id), p.recorded_since])).toEqual({ t: "some", value: [[admin.token_id], issuedAt] });
});
