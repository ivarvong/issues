// API behaviour of the real Worker in workerd, following bin/smoke.ts. One namespace per test.
import { evictAllDurableObjects } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, test } from "vitest";
import { array, int, json, object, str } from "../../src/core/decode.ts";
import { getOr, map, none, some } from "../../src/core/option.ts";
import { firing, runCanary } from "../../src/entry/canary.ts";
import { accountId, call, errorCode, get, header, idem, mint, narrow, raw, read, send, world } from "../support/client.ts";
import type { Got } from "../support/client.ts";
import { TEST_MAGIC_TOKEN } from "../support/fixtures.ts";

const issue = object({ key: str, title: str, body: str, state: str, revision: int, comment_count: int });

test("namespace create is idempotent per key; issues need an existing namespace", async () => {
  const w = await world("api-namespace");
  expect((await call(w.token, "PUT", w.namespace, none, idem("api-namespace"))).status).toBe(200);
  expect((await call(w.token, "PUT", w.namespace, none, idem("another"))).status).toBe(409);
  expect((await get(w.token, w.namespace)).status).toBe(200);
  expect((await get(w.token, `${w.namespace}/issues/nope`)).status).toBe(404);
  expect((await send(w.token, "POST", "/v1/namespaces/api-namespace-missing/issues", { title: "x" }, idem("x"))).status).toBe(404);
});

test("create, get, conditional get", async () => {
  const w = await world("api-create");
  const created = await send(w.token, "PUT", `${w.namespace}/issues/Fix-Login`, { title: "Fix login", labels: ["bug"], body: "It is broken." }, idem("a"));
  expect(created.status).toBe(201);
  expect(read(created, issue)).toEqual(some({ key: "Fix-Login", title: "Fix login", body: "It is broken.", state: "open", revision: 1, comment_count: 0 }));
  const got = await get(w.token, `${w.namespace}/issues/Fix-Login`);
  expect(got.status).toBe(200);
  expect(read(got, issue)).toEqual(read(created, issue));
  expect(header(got, "etag")).toBe('"1"');
  expect((await get(w.token, `${w.namespace}/issues/Fix-Login`, { "if-none-match": header(got, "etag") })).status).toBe(304);
  expect((await send(w.token, "PUT", `${w.namespace}/issues/bad:name`, { title: "x" }, idem("a"))).status).toBe(400);
  expect((await send(w.token, "PUT", `${w.namespace}/issues/no-key`, { title: "x" })).status).toBe(400);
});

test("PUT replay with the same Idempotency-Key is 200, another key is 409, and keys fold case", async () => {
  const w = await world("api-idem");
  expect((await send(w.token, "PUT", `${w.namespace}/issues/Fix-Login`, { title: "Fix login" }, idem("a"))).status).toBe(201);
  const replay = await send(w.token, "PUT", `${w.namespace}/issues/fix-login`, { title: "Fix login" }, idem("a"));
  expect(replay.status).toBe(200);
  expect(map(read(replay, issue), (i) => [i.key, i.revision])).toEqual(some(["Fix-Login", 1]));
  const conflict = await send(w.token, "PUT", `${w.namespace}/issues/FIX-LOGIN`, { title: "Other" }, idem("b"));
  expect([conflict.status, errorCode(conflict)]).toEqual([409, "conflict"]);
  expect(map(read(await get(w.token, `${w.namespace}/issues/FIX-login`), issue), (i) => i.title)).toEqual(some("Fix login"));
});

test("POST generates a key, and the same Idempotency-Key names the same issue", async () => {
  const w = await world("api-post");
  const first = await send(w.token, "POST", `${w.namespace}/issues`, { title: "Generated" }, idem("p1"));
  const again = await send(w.token, "POST", `${w.namespace}/issues`, { title: "Generated" }, idem("p1"));
  expect([first.status, again.status]).toEqual([201, 200]);
  const key = getOr(map(read(first, issue), (i) => i.key), "");
  expect(key).not.toBe("");
  expect(map(read(again, issue), (i) => i.key)).toEqual(some(key));
  expect((await get(w.token, `${w.namespace}/issues/${key}`)).status).toBe(200);
});

test("PATCH honours If-Match: a current revision applies, a stale one is 412", async () => {
  const w = await world("api-patch");
  await send(w.token, "PUT", `${w.namespace}/issues/one`, { title: "One" }, idem("a"));
  const patched = await send(w.token, "PATCH", `${w.namespace}/issues/one`, { title: "One, renamed" }, { "if-match": '"1"' });
  expect(patched.status).toBe(200);
  expect(map(read(patched, issue), (i) => [i.title, i.revision])).toEqual(some(["One, renamed", 2]));
  const stale = await send(w.token, "PATCH", `${w.namespace}/issues/one`, { title: "stale" }, { "if-match": '"1"' });
  expect([stale.status, errorCode(stale)]).toEqual([412, "precondition_failed"]);
  const closed = await send(w.token, "PATCH", `${w.namespace}/issues/one`, { state: "closed", body: "Done." });
  expect(map(read(closed, issue), (i) => [i.title, i.state, i.body, i.revision])).toEqual(some(["One, renamed", "closed", "Done.", 3]));
});

test("comments: add, edit, list, remove", async () => {
  const w = await world("api-comments");
  const comment = object({ seq: int, body: str });
  const at = `${w.namespace}/issues/one`;
  await send(w.token, "PUT", at, { title: "One" }, idem("a"));
  const added = await send(w.token, "POST", `${at}/comments`, { body: "first" });
  expect([added.status, read(added, comment)]).toEqual([201, some({ seq: 1, body: "first" })]);
  await send(w.token, "POST", `${at}/comments`, { body: "second" });
  const edited = await send(w.token, "PATCH", `${at}/comments/1`, { body: "first, edited" });
  expect([edited.status, read(edited, comment)]).toEqual([200, some({ seq: 1, body: "first, edited" })]);
  expect((await call(w.token, "DELETE", `${at}/comments/2`, none, {})).status).toBe(204);
  // A remove sent again is a replay: 204, nothing changes. A seq that was never given is not found.
  const again = await call(w.token, "DELETE", `${at}/comments/2`, none, {});
  expect([again.status, (await call(w.token, "DELETE", `${at}/comments/3`, none, {})).status]).toEqual([204, 404]);
  expect(map(read(await get(w.token, at), issue), (i) => [i.comment_count, i.revision])).toEqual(some([1, 4]));
  const listed = await get(w.token, `${at}/comments`);
  expect([listed.status, read(listed, object({ items: array(comment) }))]).toEqual([200, some({ items: [{ seq: 1, body: "first, edited" }] })]);
  expect(map(read(await get(w.token, at), issue), (i) => i.comment_count)).toEqual(some(1));
  expect((await send(w.token, "PATCH", `${at}/comments/9`, { body: "none" })).status).toBe(404);
});

test("a list after a write includes that write, and no response carries X-Read-Token", async () => {
  const w = await world("api-list");
  const keys = ["a", "b", "c"];
  const writes = await Promise.all(keys.map((k) => send(w.token, "PUT", `${w.namespace}/issues/${k}`, { title: k }, idem(k))));
  expect(writes.map((x) => x.status)).toEqual([201, 201, 201]);
  const closed = await send(w.token, "PATCH", `${w.namespace}/issues/c`, { state: "closed" });
  expect([header(closed, "x-indexed"), closed.headers.has("x-read-token"), ...writes.map((x) => x.headers.has("x-read-token"))]).toEqual(["true", false, false, false, false]);
  const rows = object({ items: array(object({ key: str, state: str, revision: int })) });
  const all = await get(w.token, `${w.namespace}/issues?state=all&sort=created&direction=asc`);
  expect(all.status).toBe(200);
  expect(map(read(all, rows), (b) => b.items.map((i) => `${i.key}:${i.state}@${i.revision}`).toSorted())).toEqual(some(["a:open@1", "b:open@1", "c:closed@2"]));
  // The header is no longer part of the API: sent anyway, it is ignored like any header the list does not use.
  const open = await get(w.token, `${w.namespace}/issues`, { "x-read-token": "not even hex" });
  expect(map(read(open, rows), (b) => b.items.map((i) => i.key).toSorted())).toEqual(some(["a", "b"]));
  expect((await get(w.token, `${w.namespace}/issues?per_page=101`)).status).toBe(400);
});

test("tokens: garbage is 401, scope and actions are enforced with 403, a token cannot mint more than it holds", async () => {
  const w = await world("api-tokens");
  await send(w.token, "PUT", `${w.namespace}/issues/one`, { title: "One" }, idem("a"));
  const garbage = await get("garbage", `${w.namespace}/issues/one`);
  expect([garbage.status, errorCode(garbage)]).toEqual([401, "invalid_token"]);
  const reader = await narrow(w.token, `${w.name}/one`, ["read"]);
  expect((await get(reader, `${w.namespace}/issues/one`)).status).toBe(200);
  expect((await get(reader, `${w.namespace}/issues`)).status).toBe(403);
  expect((await send(reader, "PATCH", `${w.namespace}/issues/one`, { title: "no" })).status).toBe(403);
  expect((await get(await mint("other"), `${w.namespace}/issues/one`)).status).toBe(404); // another account, another address
  expect((await send(w.token, "POST", "/v1/tokens", { scope: "*", actions: ["read"], ttl_seconds: 6000 })).status).toBe(403);
  expect((await send(reader, "POST", "/v1/tokens", { scope: "*", actions: ["read"], ttl_seconds: 10 })).status).toBe(403);
});

test("an archived namespace refuses creates and still serves reads", async () => {
  const w = await world("api-archived");
  await send(w.token, "PUT", `${w.namespace}/issues/one`, { title: "One" }, idem("a"));
  const archived = await send(w.token, "PATCH", w.namespace, { archived: true });
  expect([archived.status, map(read(archived, object({ state: str })), (n) => n.state)]).toEqual([200, some("archived")]);
  const refused = await send(w.token, "POST", `${w.namespace}/issues`, { title: "late" }, idem("b"));
  expect([refused.status, errorCode(refused)]).toEqual([409, "archived"]);
  expect((await get(w.token, `${w.namespace}/issues/one`)).status).toBe(200);
});

// Property (customer finding H1): replaying ANY earlier Idempotency-Key changes nothing, in any order.
test("a patch replayed with an earlier key changes nothing", async () => {
  const w = await world("api-patch-replay");
  const path = `${w.namespace}/issues/replay`;
  await send(w.token, "PUT", path, { title: "start" }, idem("create"));
  const titles = ["A", "B", "C"];
  const first = await titles.reduce<Promise<readonly number[]>>(async (sum, title) => {
    const done = await sum;
    const got = await send(w.token, "PATCH", path, { title }, idem(`k-${title}`));
    return [...done, got.status];
  }, Promise.resolve([]));
  expect(first).toEqual([200, 200, 200]);
  const replays = await titles.toReversed().reduce<Promise<readonly number[]>>(async (sum, title) => {
    const done = await sum;
    const got = await send(w.token, "PATCH", path, { title }, idem(`k-${title}`));
    return [...done, got.status];
  }, Promise.resolve([]));
  expect(replays).toEqual([200, 200, 200]);
  expect(map(read(await get(w.token, path), issue), (i) => [i.title, i.revision])).toEqual(some(["C", 4]));
});

// ---- the contract (customer report, GitHub #6): nothing is silently ignored, and a refusal names its cause ----

const message = (got: Awaited<ReturnType<typeof get>>): string => getOr(map(read(got, object({ error: object({ message: str }) })), (b) => b.error.message), "");
const items = object({ items: array(object({ key: str })) });
const keysOf = (got: Awaited<ReturnType<typeof get>>): readonly string[] => getOr(map(read(got, items), (b) => b.items.map((i) => i.key)), []);

test("an unknown parameter or field is refused by name; a bad field names itself", async () => {
  const w = await world("api-strict");
  const typo = await get(w.token, `${w.namespace}/issues?label=bug`);
  expect([typo.status, message(typo).includes("`label`")]).toEqual([400, true]);
  expect((await get(w.token, `${w.namespace}/issues?state=bogus`)).status).toBe(400);
  expect((await get(w.token, `${w.namespace}?fields=name`)).status).toBe(400);
  expect((await get(w.token, `${w.namespace}/issues?labels=a&labels=b`)).status).toBe(400);
  const field = await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "x", state: "closed" }, idem("a"));
  expect([field.status, message(field).includes("`state`")]).toEqual([400, true]);
  const setting = await send(w.token, "PATCH", w.namespace, { list_max_age_seconds: 30 });
  expect([setting.status, message(setting).includes("`list_max_age_seconds`")]).toEqual([400, true]);
  expect(read(await get(w.token, w.namespace), object({ list_max_age_seconds: int })).t).toBe("none");
  const long = await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "x".repeat(257) }, idem("a"));
  expect([long.status, message(long).startsWith("`title`")]).toEqual([400, true]);
  expect((await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "   " }, idem("a"))).status).toBe(400);
  expect((await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "x", labels: ["a", "a"] }, idem("a"))).status).toBe(400);
  // Characters are code points: 256 emoji fit, 257 do not.
  expect((await send(w.token, "PUT", `${w.namespace}/issues/emoji`, { title: "🙂".repeat(256) }, idem("e"))).status).toBe(201);
  expect((await send(w.token, "PUT", `${w.namespace}/issues/emoji2`, { title: "🙂".repeat(257) }, idem("e"))).status).toBe(400);
  expect((await send(w.token, "PATCH", `${w.namespace}/issues/emoji`, {})).status).toBe(400);
  expect((await send(w.token, "PATCH", `${w.namespace}/issues/emoji`, getOr(json('{"body":null}'), {}))).status).toBe(400);
  expect((await send(w.token, "PATCH", `${w.namespace}/issues/emoji`, { title: "t" }, { "idempotency-key": "k".repeat(129) })).status).toBe(400);
  expect((await send(w.token, "PATCH", `${w.namespace}/issues/emoji`, { title: "t" }, { "if-match": "*" })).status).toBe(200);
  // null clears the assignee; a body-only patch sends its row like any other change.
  await send(w.token, "PATCH", `${w.namespace}/issues/emoji`, { assignee: "sam" });
  const cleared = await send(w.token, "PATCH", `${w.namespace}/issues/emoji`, getOr(json('{"assignee":null}'), {}));
  expect(JSON.stringify(cleared.body).includes('"assignee":null')).toBe(true);
  expect(header(await send(w.token, "PATCH", `${w.namespace}/issues/emoji`, { body: "b" }), "x-indexed")).toBe("true");
});

test("equal list ETags mean equal bodies; a cursor belongs to its query", async () => {
  const w = await world("api-etag");
  await send(w.token, "PUT", `${w.namespace}/issues/one`, { title: "one" }, idem("1"));
  await send(w.token, "PUT", `${w.namespace}/issues/two`, { title: "two" }, idem("2"));
  const closed = await send(w.token, "PATCH", `${w.namespace}/issues/two`, { state: "closed" });
  expect(closed.status).toBe(200);
  const all = await get(w.token, `${w.namespace}/issues?state=all`);
  const open = await get(w.token, `${w.namespace}/issues?state=open`);
  expect([keysOf(all).length, keysOf(open).length]).toEqual([2, 1]);
  expect(header(all, "etag")).not.toBe(header(open, "etag"));
  expect((await get(w.token, `${w.namespace}/issues?state=open`, { "if-none-match": header(all, "etag") })).status).toBe(200);
  expect((await get(w.token, `${w.namespace}/issues?state=all`, { "if-none-match": header(all, "etag") })).status).toBe(304);
  const page = await get(w.token, `${w.namespace}/issues?state=all&per_page=1`);
  const next = new URL(getOr(map(some(header(page, "link")), (l) => l.slice(1, l.indexOf(">"))), ""));
  expect((await get(w.token, `${next.pathname}${next.search}`)).status).toBe(200);
  next.searchParams.set("state", "closed");
  expect((await get(w.token, `${next.pathname}${next.search}`)).status).toBe(400);
  expect((await get(w.token, "/v1/namespaces/api-etag-missing/issues")).status).toBe(404);
});

test("comments: a replayed add is 200 with the same comment; pages follow Link; archived namespaces refuse edits", async () => {
  const w = await world("api-comments2");
  const path = `${w.namespace}/issues/c/comments`;
  await send(w.token, "PUT", `${w.namespace}/issues/c`, { title: "c" }, idem("c"));
  const seq = object({ seq: int });
  const first = await send(w.token, "POST", path, { body: "one" }, idem("k1"));
  await send(w.token, "POST", path, { body: "two" }, idem("k2"));
  await send(w.token, "POST", path, { body: "three" }, idem("k3"));
  const replay = await send(w.token, "POST", path, { body: "one" }, idem("k1"));
  expect([first.status, replay.status, read(replay, seq)]).toEqual([201, 200, read(first, seq)]);
  expect((await send(w.token, "POST", path, { body: "" })).status).toBe(400);
  const page1 = await get(w.token, `${path}?per_page=2`);
  expect(header(page1, "link").includes('rel="next"')).toBe(true);
  const next = new URL(header(page1, "link").slice(1, header(page1, "link").indexOf(">")));
  const page2 = await get(w.token, `${next.pathname}${next.search}`);
  expect([getOr(map(read(page2, object({ items: array(seq) })), (b) => b.items.length), 0), header(page2, "link")]).toEqual([1, ""]);
  expect((await get(w.token, `${path}?per_page=0`)).status).toBe(400);
  expect((await get(w.token, `${path}?sort=x`)).status).toBe(400);
});

test("a scoped token with mint can mint inside its scope and nowhere else; wrong methods are 405", async () => {
  const w = await world("api-mint2");
  const scope = w.namespace.split("/").slice(-1).join("");
  const parent = await narrow(w.token, scope, ["read", "mint"]);
  const child = await send(parent, "POST", "/v1/tokens", { scope: `${scope}/one`, actions: ["read"], ttl_seconds: 30 });
  expect(child.status).toBe(201);
  expect((await send(parent, "POST", "/v1/tokens", { scope: "*", actions: ["read"], ttl_seconds: 60 })).status).toBe(403);
  expect((await send(parent, "POST", "/v1/tokens", { scope, actions: ["write"], ttl_seconds: 60 })).status).toBe(403);
  const noMint = await narrow(w.token, scope, ["read"]);
  expect((await send(noMint, "POST", "/v1/tokens", { scope, actions: ["read"], ttl_seconds: 60 })).status).toBe(403);
  const bad = await send(w.token, "POST", "/v1/tokens", { scope, actions: ["read"], ttl_seconds: 0 });
  expect([bad.status, message(bad).startsWith("`ttl_seconds`")]).toEqual([400, true]);
  const wrong = await call(w.token, "DELETE", `${w.namespace}/issues/x`, none, {});
  expect([wrong.status, header(wrong, "allow")]).toEqual([405, "PUT, GET, PATCH"]);
  expect((await send(w.token, "POST", "/v1/tokens/revoke", { token_id: crypto.randomUUID(), before: 1 })).status).toBe(400);
});

// ---- found by a reader with only the README and a token (GitHub #7 to #13) ----

test("a comment add retried after the comment was removed adds nothing", async () => {
  const w = await world("api-gone");
  const path = `${w.namespace}/issues/g/comments`;
  await send(w.token, "PUT", `${w.namespace}/issues/g`, { title: "g" }, idem("g"));
  const added = await send(w.token, "POST", path, { body: "one" }, idem("k"));
  expect([added.status, header(added, "x-indexed")]).toEqual([201, "true"]);
  const removed = await call(w.token, "DELETE", `${path}/1`, none, {});
  expect([removed.status, header(removed, "x-indexed")]).toEqual([204, "true"]);
  const retried = await send(w.token, "POST", path, { body: "one" }, idem("k"));
  expect([retried.status, message(retried).includes("removed")]).toEqual([409, true]);
  expect(getOr(map(read(await get(w.token, path), object({ items: array(object({ seq: int })) })), (b) => b.items.length), 9)).toBe(0);
});

test("a replay is answered in an archived namespace; a new write is refused there", async () => {
  const w = await world("api-arch2");
  await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"));
  await send(w.token, "POST", `${w.namespace}/issues/a/comments`, { body: "c" }, idem("c"));
  await send(w.token, "PATCH", `${w.namespace}/issues/a`, { title: "b" }, idem("p"));
  expect((await send(w.token, "PATCH", w.namespace, { archived: true })).status).toBe(200);
  expect((await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"))).status).toBe(200);
  expect((await send(w.token, "POST", `${w.namespace}/issues/a/comments`, { body: "c" }, idem("c"))).status).toBe(200);
  expect((await send(w.token, "PATCH", `${w.namespace}/issues/a`, { title: "b" }, idem("p"))).status).toBe(200);
  const fresh = await send(w.token, "PUT", `${w.namespace}/issues/new`, { title: "n" }, idem("n"));
  expect([fresh.status, message(fresh).includes("archived")]).toEqual([409, true]);
  expect((await send(w.token, "PATCH", `${w.namespace}/issues/a`, { title: "z" }, idem("q"))).status).toBe(409);
  expect((await send(w.token, "POST", `${w.namespace}/issues/a/comments`, { body: "d" }, idem("d"))).status).toBe(409);
  expect((await send(w.token, "PATCH", `${w.namespace}/issues/a/comments/1`, { body: "e" })).status).toBe(409);
});

test("bodies where none belong, array bodies and namespace-list filters are refused; refusals say what", async () => {
  const w = await world("api-shape");
  expect((await send(w.token, "PUT", "/v1/namespaces/api-shape-b", { x: 1 }, idem("b"))).status).toBe(400);
  const arr = await send(w.token, "PUT", `${w.namespace}/issues/a`, [1], idem("a"));
  expect([arr.status, message(arr)]).toEqual([400, "the body must be a JSON object in UTF-8, nested at most 16 levels, and with no NUL and no unpaired surrogate in any string"]);
  expect((await get(w.token, "/v1/namespaces?labels=x")).status).toBe(400);
  expect((await get(w.token, "/v1/namespaces?state=active")).status).toBe(200);
  expect(message(await get(w.token, `${w.namespace}/issues/nope`))).toBe("no such issue in this namespace");
  expect(message(await get(w.token, "/v1/namespaces/api-shape-none/issues"))).toBe("no such namespace");
  expect(message(await get(w.token, `${w.namespace}?x=1`)).includes("takes no parameters")).toBe(true);
});

// ---- correctness changes of 2026-12-05 (evening) ----

test("an Idempotency-Key used again with a different request is refused, not replayed", async () => {
  const w = await world("api-reuse");
  expect((await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("k"))).status).toBe(201);
  expect((await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("k"))).status).toBe(200);
  const create = await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "other" }, idem("k"));
  expect([create.status, errorCode(create)]).toEqual([422, "key_reused"]);
  expect((await send(w.token, "PATCH", `${w.namespace}/issues/a`, { title: "b" }, idem("p"))).status).toBe(200);
  expect((await send(w.token, "PATCH", `${w.namespace}/issues/a`, { title: "b" }, idem("p"))).status).toBe(200);
  expect((await send(w.token, "PATCH", `${w.namespace}/issues/a`, { title: "c" }, idem("p"))).status).toBe(422);
  expect((await send(w.token, "POST", `${w.namespace}/issues/a/comments`, { body: "x" }, idem("c"))).status).toBe(201);
  expect((await send(w.token, "POST", `${w.namespace}/issues/a/comments`, { body: "y" }, idem("c"))).status).toBe(422);
  // nothing was applied by the refused requests
  expect(JSON.stringify((await get(w.token, `${w.namespace}/issues/a`)).body).includes('"title":"b"')).toBe(true);
});

test("a body-only edit shows in lists: revision, updated_at and since", async () => {
  const w = await world("api-bodylist");
  await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"));
  const edited = await send(w.token, "PATCH", `${w.namespace}/issues/a`, { body: "new" }, idem("p"));
  const item = object({ items: array(object({ revision: int, updated_at: str })) });
  const row = getOr(map(read(await get(w.token, `${w.namespace}/issues`), item), (b) => b.items), []);
  expect(row.map((r) => r.revision)).toEqual([2]);
  expect(JSON.stringify(edited.body).includes(getOr(map(some(row), (r) => r.map((x) => x.updated_at).join("")), "-"))).toBe(true);
});

test("revoking a token revokes every token minted from it", async () => {
  const w = await world("api-cascade");
  const parent = object({ token: str, token_id: str, expires_at: str });
  const made = getOr(read(await send(w.token, "POST", "/v1/tokens", { scope: "*", actions: ["read", "mint"], ttl_seconds: 300 }), parent), { token: "", token_id: "", expires_at: "" });
  const child = await narrow(made.token, "api-cascade", ["read", "mint"]);
  // Shorter-lived than the child (60 s): expiry is on a whole second and may not pass the minter's, so a
  // 60-second grandchild minted in the next second than the child would be refused.
  const minted = await send(child, "POST", "/v1/tokens", { scope: "api-cascade", actions: ["read"], ttl_seconds: 30 });
  expect(minted.status).toBe(201);
  const grandchild = getOr(map(read(minted, object({ token: str })), (b) => b.token), "");
  expect((await get(grandchild, w.namespace)).status).toBe(200);
  expect((await send(w.token, "POST", "/v1/tokens/revoke", { token_id: made.token_id })).status).toBe(200);
  expect([(await get(made.token, w.namespace)).status, (await get(child, w.namespace)).status, (await get(grandchild, w.namespace)).status]).toEqual([401, 401, 401]);
  expect((await get(w.token, w.namespace)).status).toBe(200);
});

test("rotation: revoking before the replacement's issue time ends the old root and everything minted from it, and keeps the replacement", async () => {
  const minted = object({ token: str, issued_at: str });
  const root = async (): Promise<Readonly<{ token: string; issued_at: string }>> =>
    getOr(read(await send(TEST_MAGIC_TOKEN, "POST", "/v1/tokens", { account_id: await accountId("rotation"), scope: "*", actions: ["read", "write", "admin", "mint"], ttl_seconds: 600 }), minted), { token: "", issued_at: "" });
  const old = await root();
  await new Promise((done) => setTimeout(done, 2)); // two roots issued in the same millisecond are not told apart by time
  const replacement = await root();
  // Minted from the old root after the replacement exists: its own issue time is not before the cut.
  const late = await narrow(old.token, "*", ["read", "mint"]);
  const revoked = await send(replacement.token, "POST", "/v1/tokens/revoke", { before: replacement.issued_at });
  expect([revoked.status, read(revoked, object({ revoked_before: str }))]).toEqual([200, some({ revoked_before: replacement.issued_at })]);
  expect([(await get(old.token, "/v1/namespaces")).status, (await get(late, "/v1/namespaces")).status, errorCode(await get(late, "/v1/namespaces"))]).toEqual([401, 401, "token_revoked"]);
  expect((await send(late, "POST", "/v1/tokens", { scope: "*", actions: ["read"], ttl_seconds: 60 })).status).toBe(401);
  const kept = await narrow(replacement.token, "*", ["read"]);
  expect([(await get(replacement.token, "/v1/namespaces")).status, (await get(kept, "/v1/namespaces")).status]).toEqual([200, 200]);
});

// ---- storage audit of 2026-12-05 ----

test("a label filter pages in both directions and returns exactly the labelled issues", async () => {
  const w = await world("api-labelpage");
  const made = await Promise.all(["a", "b", "c", "d", "e"].map((k, i) => send(w.token, "PUT", `${w.namespace}/issues/${k}`, { title: k, labels: i % 2 === 0 ? ["bug"] : ["other"] }, idem(k))));
  expect(made.map((m) => header(m, "x-indexed"))).toEqual(Array(5).fill("true"));
  const item = object({ items: array(object({ key: str })) });
  const walk = async (path: string, seen: readonly string[]): Promise<readonly string[]> => {
    const page = await get(w.token, path);
    const keys = [...seen, ...getOr(map(read(page, item), (b) => b.items.map((i) => i.key)), [])];
    const link = header(page, "link");
    const next = link.includes('rel="next"') ? some(new URL(link.slice(1, link.indexOf(">")))) : none;
    return next.t === "some" && keys.length < 10 ? walk(`${next.value.pathname}${next.value.search}`, keys) : keys;
  };
  expect([...(await walk(`${w.namespace}/issues?labels=bug&per_page=1&direction=asc`, []))].toSorted()).toEqual(["a", "c", "e"]);
  expect([...(await walk(`${w.namespace}/issues?labels=bug&per_page=2`, []))].toSorted()).toEqual(["a", "c", "e"]);
  expect([...(await walk(`${w.namespace}/issues?labels=bug&per_page=1&sort=updated`, []))].toSorted()).toEqual(["a", "c", "e"]);
  expect(await walk(`${w.namespace}/issues?labels=none-such`, [])).toEqual([]);
  // An issue that keeps one label, loses one and gains one is listed under exactly the labels it has now.
  await send(w.token, "PATCH", `${w.namespace}/issues/a`, { labels: ["bug", "old"] }, idem("p1"));
  await send(w.token, "PATCH", `${w.namespace}/issues/a`, { labels: ["new", "bug"] }, idem("p2"));
  const under = (label: string): Promise<readonly string[]> => walk(`${w.namespace}/issues?labels=${label}`, []).then((keys) => keys.toSorted());
  expect([await under("bug"), await under("old"), await under("new")]).toEqual([["a", "c", "e"], [], ["a"]]);
});

test("single-token revocations are bounded: past the bound a revocation is refused, never dropped", async () => {
  const token = await mint("revoke-cap");
  const revoke = (token_id: string): Promise<Got> => send(token, "POST", "/v1/tokens/revoke", { token_id });
  const first = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map((i) => revoke(`00000000-0000-4000-8000-00000000000${i}`)));
  expect(first.map((r) => r.status)).toEqual(Array(8).fill(200));
  const over = await revoke("00000000-0000-4000-8000-000000000009");
  expect([over.status, errorCode(over)]).toEqual([409, "revocation_limit"]);
  // one already held is still a success, and revoking by time always works
  expect((await revoke("00000000-0000-4000-8000-000000000001")).status).toBe(200);
  expect((await send(token, "POST", "/v1/tokens/revoke", { before: "1970-01-01T00:00:00.001Z" })).status).toBe(200);
});

test("the body survives writes that do not touch it, and an eviction", async () => {
  const w = await world("api-body");
  const at = `${w.namespace}/issues/a`;
  await send(w.token, "PUT", at, { title: "a", body: "first" }, idem("a"));
  await send(w.token, "PATCH", at, { labels: ["bug"] }, idem("p1"));
  await send(w.token, "POST", `${at}/comments`, { body: "c" }, idem("c"));
  const body = object({ body: str, revision: int });
  expect(getOr(read(await get(w.token, at), body), { body: "", revision: 0 })).toEqual({ body: "first", revision: 3 });
  await send(w.token, "PATCH", at, { body: "second" }, idem("p2"));
  await evictAllDurableObjects();
  expect(getOr(read(await get(w.token, at), body), { body: "", revision: 0 })).toEqual({ body: "second", revision: 4 });
  // A long body is stored apart from the issue's row: it survives the same things, and the way back to a short one.
  const long = "long ".repeat(2_000);
  await send(w.token, "PATCH", at, { body: long }, idem("p3"));
  await send(w.token, "PATCH", at, { labels: [] }, idem("p4"));
  await evictAllDurableObjects();
  expect(getOr(read(await get(w.token, at), body), { body: "", revision: 0 })).toEqual({ body: long, revision: 6 });
  await send(w.token, "PATCH", at, { body: "third" }, idem("p5"));
  await evictAllDurableObjects();
  expect(getOr(read(await get(w.token, at), body), { body: "", revision: 0 })).toEqual({ body: "third", revision: 7 });
});

// ---- jurisdiction and location hint ----

// The local runtime does not implement jurisdictions ("not implemented in workerd"), so what a jurisdiction
// does to objects is checked in production by bin/smoke.ts. Here: the location hint end to end, and
// everything about a place that is decided before an object is reached.
test("a place is set at mint, shown on the token, inherited, and cannot be changed by a minted token", async () => {
  const minted = object({ token: str, location_hint: str });
  const unset = { token: "", location_hint: "" };
  const ask = { account_id: await accountId("placed"), scope: "*", actions: ["read", "write", "admin", "mint"], ttl_seconds: 600 };
  const hinted = getOr(read(await send(TEST_MAGIC_TOKEN, "POST", "/v1/tokens", { ...ask, location_hint: "weur" }), minted), unset);
  expect(hinted.location_hint).toBe("weur");
  const namespace = "/v1/namespaces/home";
  expect((await call(hinted.token, "PUT", namespace, none, idem("n"))).status).toBe(201);
  const made = await send(hinted.token, "PUT", `${namespace}/issues/a`, { title: "a", labels: ["bug"] }, idem("a"));
  expect([made.status, header(made, "x-indexed")]).toEqual([201, "true"]);
  const keys = object({ items: array(object({ key: str })) });
  expect(getOr(map(read(await get(hinted.token, `${namespace}/issues?labels=bug`), keys), (b) => b.items.map((i) => i.key)), [])).toEqual(["a"]);
  // a hint is not part of an object's address: the same account without it sees the same data
  expect((await get(await mint("placed"), `${namespace}/issues/a`)).status).toBe(200);
  // inherited; may be repeated; may not be changed
  const child = getOr(read(await send(hinted.token, "POST", "/v1/tokens", { scope: "home", actions: ["read"], ttl_seconds: 60, location_hint: "weur" }), minted), unset);
  expect([child.location_hint, (await get(child.token, `${namespace}/issues/a`)).status]).toEqual(["weur", 200]);
  expect((await send(hinted.token, "POST", "/v1/tokens", { scope: "home", actions: ["read"], ttl_seconds: 60, location_hint: "apac" })).status).toBe(403);
  expect((await send(hinted.token, "POST", "/v1/tokens", { scope: "home", actions: ["read"], ttl_seconds: 60, jurisdiction: "eu" })).status).toBe(403);
  // A jurisdiction is accepted at mint: the mint is then recorded in the account's object in that jurisdiction,
  // which this runtime cannot reach, so here it answers 503 and issues no token (bin/smoke.ts mints in the EU in
  // production). An unknown one is refused by name, before anything is reached.
  const eu = await send(TEST_MAGIC_TOKEN, "POST", "/v1/tokens", { ...ask, jurisdiction: "eu" });
  expect([eu.status, JSON.stringify(eu.body).includes("iss_v6")]).toEqual([503, false]);
  const bad = await send(TEST_MAGIC_TOKEN, "POST", "/v1/tokens", { ...ask, jurisdiction: "mars" });
  expect([bad.status, JSON.stringify(bad.body).includes("eu, us, fedramp")]).toEqual([400, true]);
});

test("a namespace says where its issues live: set at create, shown, fixed, and its issues are reached there", async () => {
  const token = await mint("placed-namespace");
  const namespace = "/v1/namespaces/west";
  const shown = object({ jurisdiction: (u) => some(u), location_hint: (u) => some(u) });
  const made = await send(token, "PUT", namespace, { location_hint: "weur" }, idem("n"));
  expect([made.status, getOr(read(made, shown), { jurisdiction: "", location_hint: "" })]).toEqual([201, { jurisdiction: getOr(json("null"), ""), location_hint: "weur" }]);
  // the same key with the same body replays; with another place it is a different request
  expect((await send(token, "PUT", namespace, { location_hint: "weur" }, idem("n"))).status).toBe(200);
  expect((await send(token, "PUT", namespace, { location_hint: "apac" }, idem("n"))).status).toBe(422);
  // a place cannot be changed afterwards, and an unknown one is refused by name
  expect((await send(token, "PATCH", namespace, { location_hint: "apac" })).status).toBe(400);
  expect((await send(token, "PUT", "/v1/namespaces/nowhere", { jurisdiction: "mars" }, idem("m"))).status).toBe(400);
  // issues in it are created, indexed, listed and read back
  const first = await send(token, "PUT", `${namespace}/issues/a`, { title: "a" }, idem("a"));
  expect([first.status, header(first, "x-indexed")]).toEqual([201, "true"]);
  const keys = object({ items: array(object({ key: str })) });
  expect(getOr(map(read(await get(token, `${namespace}/issues`), keys), (b) => b.items.map((i) => i.key)), [])).toEqual(["a"]);
  expect((await get(token, `${namespace}/issues/a`)).status).toBe(200);
  // a namespace made with no body lives where its account does; an issue in a namespace that does not exist says so
  expect((await call(token, "PUT", "/v1/namespaces/plain", none, idem("p"))).status).toBe(201);
  const missing = await get(token, "/v1/namespaces/never-made/issues/a");
  expect([missing.status, JSON.stringify(missing.body).includes("namespace")]).toEqual([404, true]);
});

test("list items name their own namespace, and the namespace list has namespace-shaped items", async () => {
  const w = await world("shape");
  await send(w.token, "PUT", `${w.namespace}/issues/one`, { title: "One" }, idem("a"));
  const listed = await get(w.token, `${w.namespace}/issues`);
  const namespaces = await get(w.token, "/v1/namespaces");
  expect(getOr(map(read(listed, object({ items: array(object({ key: str, namespace: str })) })), (b) => b.items), [])).toEqual([{ key: "one", namespace: "shape" }]);
  const shapes = getOr(map(read(namespaces, object({ items: array(object({ name: str, state: str })) })), (b) => b.items.filter((i) => i.name === "shape")), []);
  expect(shapes).toEqual([{ name: "shape", state: "active" }]);
});

test("an Idempotency-Key identifies the request by meaning: re-serialized JSON replays, a no-op patch is remembered", async () => {
  const w = await world("meaning");
  const at = `${w.namespace}/issues/one`;
  const first = await raw(w.token, "PUT", at, '{"title":"One","labels":["a"]}', idem("k"));
  const again = await raw(w.token, "PUT", at, '{ "labels": ["a"],\n  "title": "One" }', idem("k"));
  const other = await raw(w.token, "PUT", at, '{"title":"Two","labels":["a"]}', idem("k"));
  expect([first.status, again.status, other.status, errorCode(other)]).toEqual([201, 200, 422, "key_reused"]);
  const same = await send(w.token, "PATCH", at, { title: "One" }, idem("p")); // changes nothing
  const reused = await send(w.token, "PATCH", at, { title: "Changed" }, idem("p"));
  const after = await get(w.token, at);
  expect([same.status, reused.status, errorCode(reused), getOr(map(read(after, issue), (i) => i.title), "")]).toEqual([200, 422, "key_reused", "One"]);
  // Past the patch that tidies the log (every eighth), a key from before it is still remembered.
  const later = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map((n) => send(w.token, "PATCH", at, { title: `Title ${n}` }, idem(`q${n}`))));
  const replayed = await send(w.token, "PATCH", at, { title: "Changed" }, idem("p"));
  expect([later.map((answer) => answer.status), replayed.status, errorCode(replayed)]).toEqual([[200, 200, 200, 200, 200, 200, 200, 200], 422, "key_reused"]);
});

test("text must be text: invalid UTF-8, NUL and unpaired surrogates are refused, not rewritten", async () => {
  const w = await world("text");
  const bytes = new Uint8Array([...new TextEncoder().encode('{"title":"a'), 0xff, ...new TextEncoder().encode('"}')]);
  const answers = [
    await raw(w.token, "PUT", `${w.namespace}/issues/bad-bytes`, bytes, idem("a")),
    await raw(w.token, "PUT", `${w.namespace}/issues/nul`, '{"title":"a\\u0000b"}', idem("b")),
    await raw(w.token, "PUT", `${w.namespace}/issues/lone`, '{"title":"a\\ud800b"}', idem("c")),
    await raw(w.token, "PUT", `${w.namespace}/issues/pair`, '{"title":"a\\ud83d\\ude00b"}', idem("d")),
  ];
  expect(answers.map((a) => a.status)).toEqual([400, 400, 400, 201]);
  expect((await get(w.token, `${w.namespace}/issues/nul`)).status).toBe(404);
});

test("a create takes no If-Match, and a revocation that cannot mean what was intended is refused", async () => {
  const w = await world("strict");
  const conditional = await send(w.token, "PUT", `${w.namespace}/issues/one`, { title: "One" }, { ...idem("a"), "if-match": '"7"' });
  expect([conditional.status, (await get(w.token, `${w.namespace}/issues/one`)).status]).toEqual([400, 404]);
  const revokes = await Promise.all(
    // a number (seconds or milliseconds: it cannot be told which), a day ahead, a date with no time, a bad id, an expiry
    [{ before: Date.now() }, { before: Math.floor(Date.now() / 1000) }, { before: new Date(Date.now() + 86_400_000).toISOString() }, { before: "2026-12-05" }, { token_id: "nope" }, { token_id: crypto.randomUUID(), expires_at: 1 }].map((body) => send(w.token, "POST", "/v1/tokens/revoke", body)),
  );
  expect(revokes.map((r) => r.status)).toEqual(Array(6).fill(400));
  expect((await get(w.token, w.namespace)).status).toBe(200); // the account is not locked out
});

test("a refused mint says which part is wrong, and a chain ends after its last generation with a 403", async () => {
  const w = await world("mint-says");
  const scope = await send(w.token, "POST", "/v1/tokens", { scope: "mint-says/P1", actions: ["read"], ttl_seconds: 60 });
  const account = await send(TEST_MAGIC_TOKEN, "POST", "/v1/tokens", { account_id: "Acme", scope: "*", actions: ["read"], ttl_seconds: 60 });
  expect([scope.status, message(scope).includes("`scope`"), message(scope).includes("`account_id`")]).toEqual([400, true, false]);
  expect([account.status, message(account).includes("`account_id`"), message(account).includes("`scope`")]).toEqual([400, true, false]);
  // Each generation 4 s shorter-lived than its minter: expiry is on a whole second and may not pass the
  // minter's, so a generation as long-lived as its minter is refused once the clock has crossed a second.
  const next = ({ token, left }: Readonly<{ token: string; left: number }>): Promise<Got> => send(token, "POST", "/v1/tokens", { scope: "*", actions: ["mint"], ttl_seconds: 100 + 4 * left });
  const chain = async (token: string, left: number): Promise<Got> => {
    const got = await next({ token, left });
    return left === 0 || got.status !== 201 ? got : chain(getOr(map(read(got, object({ token: str })), (b) => b.token), ""), left - 1);
  };
  const last = await chain(w.token, 20);
  expect([last.status, message(last).includes("generations")]).toEqual([403, true]);
});

test("a filter value of a single dash is a value, not 'unset'", async () => {
  const w = await world("dash");
  await send(w.token, "PUT", `${w.namespace}/issues/plain`, { title: "Plain" }, idem("a"));
  await send(w.token, "PUT", `${w.namespace}/issues/dashed`, { title: "Dashed", labels: ["-"] }, idem("b"));
  await send(w.token, "PATCH", `${w.namespace}/issues/dashed`, { state: "open" });
  expect(keysOf(await get(w.token, `${w.namespace}/issues?labels=-`))).toEqual(["dashed"]);
});

test("round-4 contract gaps: upper-case revoke, a near-future mark, the create key on a patch, If-Match on a namespace create, non-text parameters", async () => {
  const w = await world("round4");
  const minted = await send(w.token, "POST", "/v1/tokens", { scope: "*", actions: ["read"], ttl_seconds: 60 });
  const victim = getOr(map(read(minted, object({ token: str, token_id: str, expires_at: str })), (b) => b), { token: "", token_id: "", expires_at: "" });
  const revoked = await send(w.token, "POST", "/v1/tokens/revoke", { token_id: victim.token_id.toUpperCase() });
  expect([revoked.status, (await get(victim.token, "/v1/namespaces")).status]).toEqual([200, 401]);

  const ahead = await send(w.token, "POST", "/v1/tokens/revoke", { before: new Date(Date.now() + 30_000).toISOString() });
  const mark = getOr(map(read(ahead, object({ revoked_before: str })), (b) => Date.parse(b.revoked_before)), Infinity);
  expect([ahead.status, mark <= Date.now()]).toEqual([200, true]);

  const fresh = await mint("acme-round4");
  await call(fresh, "PUT", "/v1/namespaces/r4", none, idem("n"));
  const conditional = await call(fresh, "PUT", "/v1/namespaces/r4-conditional", none, { ...idem("c"), "if-match": "*" });
  await send(fresh, "PUT", "/v1/namespaces/r4/issues/one", { title: "a" }, idem("k"));
  const patch = await send(fresh, "PATCH", "/v1/namespaces/r4/issues/one", { title: "c" }, idem("k"));
  const bad = await Promise.all(["labels=%FF", "assignee=a%00b", "creator=%ED%A0%80"].map((q) => get(fresh, `/v1/namespaces/r4/issues?${q}`)));
  expect([conditional.status, patch.status, errorCode(patch), ...bad.map((b) => b.status)]).toEqual([400, 422, "key_reused", 400, 400, 400]);
});

test("a body nested thousands of levels deep is refused, not a 500", async () => {
  const w = await world("deep");
  const nested = (open: string, close: string): string => `{"title":"t","labels":${open.repeat(50_000)}${close.repeat(50_000)}}`;
  const answers = [
    await raw(w.token, "PUT", `${w.namespace}/issues/arrays`, nested("[", "]"), idem("a")),
    await raw(w.token, "PUT", `${w.namespace}/issues/objects`, nested('{"a":', "}").replace(/\{"a":\}/, '{"a":1}'), idem("b")),
    await raw(w.token, "PATCH", `${w.namespace}/issues/arrays`, nested("[", "]")),
    await raw(w.token, "POST", `${w.namespace}/issues/arrays/comments`, nested("[", "]")),
  ];
  expect(answers.map((a) => a.status)).toEqual([400, 400, 400, 400]);
});

test("headers and bodies an endpoint does not take, dot names in a scope and odd comment seqs are refused by name", async () => {
  const w = await world("refusals");
  const at = `${w.namespace}/issues/one`;
  await send(w.token, "PUT", at, { title: "One" }, idem("a"));
  await send(w.token, "POST", `${at}/comments`, { body: "first" }, idem("c1"));
  const unwanted = [{ "if-match": '"1"' }, { "if-none-match": "*" }];
  const edits = await Promise.all(unwanted.map((headers) => send(w.token, "PATCH", `${at}/comments/1`, { body: "changed" }, headers)));
  const removes = await Promise.all(unwanted.map((headers) => call(w.token, "DELETE", `${at}/comments/1`, none, headers)));
  const adds = await Promise.all(unwanted.map((headers) => send(w.token, "POST", `${at}/comments`, { body: "second" }, headers)));
  const patch = await send(w.token, "PATCH", at, { title: "Two" }, { "if-none-match": "*" });
  expect([...edits, ...removes, ...adds, patch].map((got) => [got.status, errorCode(got)])).toEqual(Array.from({ length: 7 }, () => [400, "invalid_request"]));
  expect([...edits, ...removes].map(message)).toEqual([1, 2].flatMap(() => ["If-Match", "If-None-Match"].map((name) => `this endpoint takes no ${name} header`)));
  // Every write takes an Idempotency-Key. A comment edit or remove checks it like any other and is otherwise unchanged by it.
  const tooLong = { "idempotency-key": "k".repeat(129) };
  const malformed = [await send(w.token, "PATCH", `${at}/comments/1`, { body: "changed" }, tooLong), await call(w.token, "DELETE", `${at}/comments/1`, none, tooLong)];
  expect(malformed.map((got) => [got.status, message(got)])).toEqual(Array.from({ length: 2 }, () => [400, "the Idempotency-Key header must be 1 to 128 characters"]));
  expect((await send(w.token, "PATCH", `${at}/comments/1`, { body: "first" }, idem("k"))).status).toBe(200);
  const listed = await get(w.token, `${at}/comments`);
  expect(read(listed, object({ items: array(object({ seq: int, body: str })) }))).toEqual(some({ items: [{ seq: 1, body: "first" }] }));
  expect((await send(w.token, "POST", `${at}/comments`, { body: "first" }, idem("c1"))).status).toBe(200);

  // workerd will not build a GET that has a body, so the test declares one: a Content-Length above zero.
  const bodied = await Promise.all([at, `${at}/comments`, `${w.namespace}/issues`, w.namespace, "/v1/namespaces"].map((path) => get(w.token, path, { "content-length": "13" })));
  expect(bodied.map((got) => [got.status, message(got)])).toEqual(Array.from({ length: 5 }, () => [400, "this endpoint takes no body"]));

  const scopes = await Promise.all(["refusals/..", "refusals/.", "..", "."].map((scope) => send(w.token, "POST", "/v1/tokens", { scope, actions: ["read"], ttl_seconds: 30 })));
  expect(scopes.map((got) => [got.status, message(got).includes("`scope`")])).toEqual(Array.from({ length: 4 }, () => [400, true]));

  // The seq is in the path as sent: a URL parser leaves these alone ("+" and "." are plain path characters).
  const seqs = await Promise.all(["-1", "-0", "+1", "01", "1.0", "1e0", "0"].map((seq) => send(w.token, "PATCH", `${at}/comments/${seq}`, { body: "x" })));
  expect(seqs.map((got) => [got.status, message(got).includes("seq"), message(got).includes("namespace")])).toEqual(Array.from({ length: 7 }, () => [400, true, false]));
  expect((await send(w.token, "PATCH", `${at}/comments/1`, { body: "edited" })).status).toBe(200);
  const keyedRemoves = [await call(w.token, "DELETE", `${at}/comments/1`, none, idem("r")), await call(w.token, "DELETE", `${at}/comments/1`, none, idem("r"))];
  expect(keyedRemoves.map((got) => got.status)).toEqual([204, 204]);
});

test("own bug hunt: a revoke needs no expiry and holds, duplicate actions, a signed If-Match, unused headers on a read", async () => {
  const w = await world("own-hunt");
  const minted = await send(w.token, "POST", "/v1/tokens", { scope: "*", actions: ["read"], ttl_seconds: 300 });
  const victim = getOr(map(read(minted, object({ token: str, token_id: str })), (b) => b), { token: "", token_id: "" });
  const guessed = await send(w.token, "POST", "/v1/tokens/revoke", { token_id: victim.token_id, expires_at: 1 });
  const revoked = await send(w.token, "POST", "/v1/tokens/revoke", { token_id: victim.token_id });
  expect([guessed.status, revoked.status, (await get(victim.token, "/v1/namespaces")).status]).toEqual([400, 200, 401]);

  const fresh = await mint("acme-own-hunt");
  await call(fresh, "PUT", "/v1/namespaces/oh", none, idem("n"));
  await send(fresh, "PUT", "/v1/namespaces/oh/issues/one", { title: "a" }, idem("k"));
  const answers = [
    await send(fresh, "POST", "/v1/tokens", { scope: "*", actions: ["read", "read"], ttl_seconds: 30 }),
    await send(fresh, "PATCH", "/v1/namespaces/oh/issues/one", { title: "b" }, { "if-match": "-1" }),
    await get(fresh, "/v1/namespaces/oh/issues/one", { "if-match": '"1"' }),
    await get(fresh, "/v1/namespaces/oh/issues", idem("x")),
    await send(fresh, "POST", "/v1/tokens", { scope: "*", actions: ["read"], ttl_seconds: 30 }, idem("y")),
  ];
  expect(answers.map((a) => a.status)).toEqual([400, 400, 400, 400, 400]);
});

test("review round: a patch is not mistaken for a comment's replay; an archived namespace stays shut after a replayed create; since and body size are strict", async () => {
  const w = await world("review-round");
  const at = `${w.namespace}/issues/one`;
  await send(w.token, "PUT", at, { title: "One" }, idem("a"));
  // The comment and the patch share a key and nothing is written between them: the patch must still apply.
  await send(w.token, "POST", `${at}/comments`, { body: "c" }, idem("shared"));
  const closed = await send(w.token, "PATCH", at, { state: "closed" }, idem("shared"));
  expect([closed.status, read(closed, object({ state: str }))]).toEqual([200, some({ state: "closed" })]);
  const lists = await Promise.all(["12", "0", "foo 2020", "2026-12-05", "2026-02-30T18:00:00Z"].map((since) => get(w.token, `${w.namespace}/issues?since=${encodeURIComponent(since)}`)));
  expect([...lists.map((l) => l.status), (await get(w.token, `${w.namespace}/issues?since=2026-12-05T18:00:00Z`)).status]).toEqual([400, 400, 400, 400, 400, 200]);
  // One byte past the 1 MiB cap, with and without a declared length (a stream has none): 413, also where no body is taken.
  const big = new Uint8Array(1024 * 1024 + 1).fill(32);
  const streamed = new ReadableStream<Uint8Array>({ start: (controller) => { controller.enqueue(big); controller.close(); } });
  const over = [await raw(w.token, "PATCH", at, big), await raw(w.token, "PATCH", at, streamed, { duplex: "half" }), await raw(w.token, "DELETE", `${at}/comments/1`, big), await raw(w.token, "POST", "/v1/tokens", big)];
  expect(over.map((got) => [got.status, errorCode(got), message(got)])).toEqual(Array.from({ length: 4 }, () => [413, "payload_too_large", "the request body is at most 1 MiB (1,048,576 bytes)"]));
  // The largest valid body, every character a pair of JSON escapes: 786,432 bytes of them, and accepted.
  const escaped = await raw(w.token, "PATCH", at, new TextEncoder().encode(`{"body":"${"\\ud83d\\ude00".repeat(65_536)}"}`));
  expect([escaped.status, getOr(map(read(escaped, object({ body: str })), (b) => b.body.length), 0)]).toEqual([200, 131_072]);
  // Archive, replay the create with its key (as the quickstart does), then write at once.
  await send(w.token, "PATCH", w.namespace, { archived: true });
  const replayed = await call(w.token, "PUT", w.namespace, none, idem("review-round"));
  const refused = await send(w.token, "POST", `${at}/comments`, { body: "late" });
  expect([replayed.status, refused.status, errorCode(refused)]).toEqual([200, 409, "archived"]);
});

test("audit refuses a parameter it does not know, like every other endpoint", async () => {
  const w = await world("api-audit-strict");
  const audit = `/v1/accounts/${await accountId("acme")}/namespaces/${w.name}/audit`;
  const got = await Promise.all(["shard=0&limit=1", "shards=0", "shard=0&shard=1", "limit=0", "after=zz"].map((query) => get(TEST_MAGIC_TOKEN, `${audit}?${query}`)));
  expect(got.map((g) => g.status)).toEqual([200, 400, 400, 400, 400]);
  expect(got.map(message)[1]).toContain("unknown parameter `shards`. Known parameters: jurisdiction, location_hint, shard, limit, after");
  // It is an operator's: a customer's token is refused it, and there is no such path among the customer's own.
  expect([(await get(w.token, audit)).status, (await get(w.token, `${w.namespace}/audit`)).status]).toEqual([403, 404]);
  expect((await get(TEST_MAGIC_TOKEN, audit.replace(w.name, "nowhere"))).status).toBe(404);
});

test("a page of comments ends at 1 MiB of body text and Link gives the rest", async () => {
  const w = await world("api-comment-bytes");
  const at = `${w.namespace}/issues/long`;
  await send(w.token, "PUT", at, { title: "Long" }, idem("a"));
  // Five comments of 65,536 four-byte characters: 262,144 bytes each, so four fill a page exactly.
  const body = "\u{1F600}".repeat(65_536);
  const added = await [1, 2, 3, 4, 5].reduce<Promise<readonly number[]>>(async (sum, n) => [...(await sum), (await send(w.token, "POST", `${at}/comments`, { body }, idem(`c${n}`))).status], Promise.resolve([]));
  expect(added).toEqual([201, 201, 201, 201, 201]);
  const seqs = (got: Got): readonly number[] => getOr(map(read(got, object({ items: array(object({ seq: int })) })), (b) => b.items.map((i) => i.seq)), []);
  const first = await get(w.token, `${at}/comments?per_page=100`);
  const next = new URL(header(first, "link").replace(/^<([^>]+)>.*$/, "$1"));
  const second = await get(w.token, `${next.pathname}${next.search}`);
  expect([seqs(first), next.searchParams.get("after"), seqs(second), second.headers.has("link")]).toEqual([[1, 2, 3, 4], "4", [5], false]);
});

// The canary keeps one issue: the second run's create is a replay of the first's, and both runs pass,
// read_latest included (the revision moved by exactly what the run wrote).
test("the canary reuses one issue across runs", async () => {
  const failed = async (): Promise<readonly string[]> => (await runCanary({ env, answer: (request) => exports.default.fetch(request) })).filter((c) => !c.pass).map((c) => c.name);
  expect([await failed(), await failed()]).toEqual([[], []]);
});

// The cadence is held in code as well as in the schedule: a firing of a stale every-minute schedule runs only on
// minutes that are multiples of 5.
test("a canary firing runs on the approved schedule or a 5th minute, and is skipped otherwise", () => {
  const at = (minute: number): number => Date.parse(`2026-12-07T05:${String(minute).padStart(2, "0")}:45Z`);
  expect([
    firing({ cron: "*/5 * * * *", scheduled_time: at(3) }),
    firing({ cron: "* * * * *", scheduled_time: at(20) }),
    firing({ cron: "* * * * *", scheduled_time: at(21) }),
  ]).toEqual([{ t: "run" }, { t: "run" }, { t: "skip", cron: "* * * * *" }]);
});

// An account named in RATE_LIMIT_TIGHT_ACCOUNTS (vitest.workers.config.ts) has 5 requests a minute: the sixth is
// 429, in the service's error shape, with Retry-After (core/rate.ts).
test("an account past its rate limit is answered 429 with Retry-After", async () => {
  const token = await mint("internal-ratelimit-test");
  const statuses = await [1, 2, 3, 4, 5].reduce(async (held: Promise<readonly number[]>) => [...(await held), (await get(token, "/v1/tokens/self")).status], Promise.resolve([]));
  const over = await get(token, "/v1/tokens/self");
  expect([statuses, over.status, errorCode(over), header(over, "retry-after")]).toEqual([[200, 200, 200, 200, 200], 429, "rate_limited", "60"]);
});
