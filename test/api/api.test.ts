// API behaviour of the real Worker in workerd, following bin/smoke.ts. One namespace per test.
import { expect, test } from "vitest";
import { array, int, object, str } from "../../src/core/decode.ts";
import { getOr, map, none, some } from "../../src/core/option.ts";
import { call, errorCode, get, header, mint, narrow, read, send, world } from "../support/client.ts";

const issue = object({ key: str, title: str, body: str, state: str, revision: int, comment_count: int });
const idem = (key: string): Readonly<Record<string, string>> => ({ "idempotency-key": key });

test("namespace create is idempotent per key; issues need an existing namespace", async () => {
  const w = await world("api-ns");
  expect((await call(w.token, "PUT", w.ns, none, idem("api-ns"))).status).toBe(200);
  expect((await call(w.token, "PUT", w.ns, none, idem("another"))).status).toBe(409);
  expect((await get(w.token, w.ns)).status).toBe(200);
  expect((await get(w.token, `${w.ns}/issues/nope`)).status).toBe(404);
  expect((await send(w.token, "POST", "/v1/namespaces/api-ns-missing/issues", { title: "x" }, idem("x"))).status).toBe(404);
});

test("create, get, conditional get", async () => {
  const w = await world("api-create");
  const created = await send(w.token, "PUT", `${w.ns}/issues/Fix-Login`, { title: "Fix login", labels: ["bug"], body: "It is broken." }, idem("a"));
  expect(created.status).toBe(201);
  expect(read(created, issue)).toEqual(some({ key: "Fix-Login", title: "Fix login", body: "It is broken.", state: "open", revision: 1, comment_count: 0 }));
  const got = await get(w.token, `${w.ns}/issues/Fix-Login`);
  expect(got.status).toBe(200);
  expect(read(got, issue)).toEqual(read(created, issue));
  expect(header(got, "etag")).toBe('"1"');
  expect((await get(w.token, `${w.ns}/issues/Fix-Login`, { "if-none-match": header(got, "etag") })).status).toBe(304);
  expect((await send(w.token, "PUT", `${w.ns}/issues/bad:name`, { title: "x" }, idem("a"))).status).toBe(400);
  expect((await send(w.token, "PUT", `${w.ns}/issues/no-key`, { title: "x" })).status).toBe(400);
});

test("PUT replay with the same Idempotency-Key is 200, another key is 409, and keys fold case", async () => {
  const w = await world("api-idem");
  expect((await send(w.token, "PUT", `${w.ns}/issues/Fix-Login`, { title: "Fix login" }, idem("a"))).status).toBe(201);
  const replay = await send(w.token, "PUT", `${w.ns}/issues/fix-login`, { title: "Fix login" }, idem("a"));
  expect(replay.status).toBe(200);
  expect(map(read(replay, issue), (i) => [i.key, i.revision])).toEqual(some(["Fix-Login", 1]));
  const conflict = await send(w.token, "PUT", `${w.ns}/issues/FIX-LOGIN`, { title: "Other" }, idem("b"));
  expect([conflict.status, errorCode(conflict)]).toEqual([409, "conflict"]);
  expect(map(read(await get(w.token, `${w.ns}/issues/FIX-login`), issue), (i) => i.title)).toEqual(some("Fix login"));
});

test("POST generates a key, and the same Idempotency-Key names the same issue", async () => {
  const w = await world("api-post");
  const first = await send(w.token, "POST", `${w.ns}/issues`, { title: "Generated" }, idem("p1"));
  const again = await send(w.token, "POST", `${w.ns}/issues`, { title: "Generated" }, idem("p1"));
  expect([first.status, again.status]).toEqual([201, 200]);
  const key = getOr(map(read(first, issue), (i) => i.key), "");
  expect(key).not.toBe("");
  expect(map(read(again, issue), (i) => i.key)).toEqual(some(key));
  expect((await get(w.token, `${w.ns}/issues/${key}`)).status).toBe(200);
});

test("PATCH honours If-Match: a current revision applies, a stale one is 412", async () => {
  const w = await world("api-patch");
  await send(w.token, "PUT", `${w.ns}/issues/one`, { title: "One" }, idem("a"));
  const patched = await send(w.token, "PATCH", `${w.ns}/issues/one`, { title: "One, renamed" }, { "if-match": '"1"' });
  expect(patched.status).toBe(200);
  expect(map(read(patched, issue), (i) => [i.title, i.revision])).toEqual(some(["One, renamed", 2]));
  const stale = await send(w.token, "PATCH", `${w.ns}/issues/one`, { title: "stale" }, { "if-match": '"1"' });
  expect([stale.status, errorCode(stale)]).toEqual([412, "precondition_failed"]);
  const closed = await send(w.token, "PATCH", `${w.ns}/issues/one`, { state: "closed", body: "Done." });
  expect(map(read(closed, issue), (i) => [i.title, i.state, i.body, i.revision])).toEqual(some(["One, renamed", "closed", "Done.", 3]));
});

test("comments: add, edit, list, remove", async () => {
  const w = await world("api-comments");
  const comment = object({ seq: int, body: str });
  const at = `${w.ns}/issues/one`;
  await send(w.token, "PUT", at, { title: "One" }, idem("a"));
  const added = await send(w.token, "POST", `${at}/comments`, { body: "first" });
  expect([added.status, read(added, comment)]).toEqual([201, some({ seq: 1, body: "first" })]);
  await send(w.token, "POST", `${at}/comments`, { body: "second" });
  const edited = await send(w.token, "PATCH", `${at}/comments/1`, { body: "first, edited" });
  expect([edited.status, read(edited, comment)]).toEqual([200, some({ seq: 1, body: "first, edited" })]);
  expect((await call(w.token, "DELETE", `${at}/comments/2`, none, {})).status).toBe(204);
  const listed = await get(w.token, `${at}/comments`);
  expect([listed.status, read(listed, object({ items: array(comment) }))]).toEqual([200, some({ items: [{ seq: 1, body: "first, edited" }] })]);
  expect(map(read(await get(w.token, at), issue), (i) => i.comment_count)).toEqual(some(1));
  expect((await send(w.token, "PATCH", `${at}/comments/9`, { body: "none" })).status).toBe(404);
});

test("a list carrying the write's X-Read-Token includes that write", async () => {
  const w = await world("api-list");
  const keys = ["a", "b", "c"];
  const writes = await Promise.all(keys.map((k) => send(w.token, "PUT", `${w.ns}/issues/${k}`, { title: k }, idem(k))));
  expect(writes.map((x) => x.status)).toEqual([201, 201, 201]);
  const closed = await send(w.token, "PATCH", `${w.ns}/issues/c`, { state: "closed" });
  const read_token = header(closed, "x-read-token");
  expect(read_token).toMatch(/^[0-9a-f]+$/);
  const rows = object({ items: array(object({ key: str, state: str, revision: int })) });
  const all = await get(w.token, `${w.ns}/issues?state=all&sort=created&direction=asc`, { "x-read-token": read_token });
  expect(all.status).toBe(200);
  expect(map(read(all, rows), (b) => b.items.map((i) => `${i.key}:${i.state}@${i.revision}`).toSorted())).toEqual(some(["a:open@1", "b:open@1", "c:closed@2"]));
  const open = await get(w.token, `${w.ns}/issues`, { "x-read-token": read_token });
  expect(map(read(open, rows), (b) => b.items.map((i) => i.key).toSorted())).toEqual(some(["a", "b"]));
  expect((await get(w.token, `${w.ns}/issues?per_page=101`)).status).toBe(400);
});

test("tokens: garbage is 401, scope and actions are enforced with 403, a token cannot mint more than it holds", async () => {
  const w = await world("api-tokens");
  await send(w.token, "PUT", `${w.ns}/issues/one`, { title: "One" }, idem("a"));
  const garbage = await get("garbage", `${w.ns}/issues/one`);
  expect([garbage.status, errorCode(garbage)]).toEqual([401, "invalid_token"]);
  const reader = await narrow(w.token, `${w.name}/one`, ["read"]);
  expect((await get(reader, `${w.ns}/issues/one`)).status).toBe(200);
  expect((await get(reader, `${w.ns}/issues`)).status).toBe(403);
  expect((await send(reader, "PATCH", `${w.ns}/issues/one`, { title: "no" })).status).toBe(403);
  expect((await get(await mint("other"), `${w.ns}/issues/one`)).status).toBe(404); // another account, another address
  expect((await send(w.token, "POST", "/v1/tokens", { scope: "*", act: ["read"], ttl_seconds: 6000 })).status).toBe(403);
  expect((await send(reader, "POST", "/v1/tokens", { scope: "*", act: ["read"], ttl_seconds: 10 })).status).toBe(403);
});

test("an archived namespace refuses creates and still serves reads", async () => {
  const w = await world("api-archived");
  await send(w.token, "PUT", `${w.ns}/issues/one`, { title: "One" }, idem("a"));
  const archived = await send(w.token, "PATCH", w.ns, { archived: true });
  expect([archived.status, map(read(archived, object({ state: str })), (n) => n.state)]).toEqual([200, some("archived")]);
  const refused = await send(w.token, "POST", `${w.ns}/issues`, { title: "late" }, idem("b"));
  expect([refused.status, errorCode(refused)]).toEqual([409, "archived"]);
  expect((await get(w.token, `${w.ns}/issues/one`)).status).toBe(200);
});

// Property (customer finding H1): replaying ANY earlier Idempotency-Key changes nothing, in any order.
test("a patch replayed with an earlier key changes nothing", async () => {
  const w = await world("api-patch-replay");
  const path = `${w.ns}/issues/replay`;
  await send(w.token, "PUT", path, { title: "start" }, idem("create"));
  const titles = ["A", "B", "C"];
  const first = await titles.reduce<Promise<readonly number[]>>(async (acc, title) => {
    const done = await acc;
    const got = await send(w.token, "PATCH", path, { title }, idem(`k-${title}`));
    return [...done, got.status];
  }, Promise.resolve([]));
  expect(first).toEqual([200, 200, 200]);
  const replays = await titles.toReversed().reduce<Promise<readonly number[]>>(async (acc, title) => {
    const done = await acc;
    const got = await send(w.token, "PATCH", path, { title }, idem(`k-${title}`));
    return [...done, got.status];
  }, Promise.resolve([]));
  expect(replays).toEqual([200, 200, 200]);
  expect(map(read(await get(w.token, path), issue), (i) => [i.title, i.revision])).toEqual(some(["C", 4]));
});
