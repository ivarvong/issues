// The account export (README "Export"): complete across page boundaries, bounded in items and bytes, and only
// for a token that reads the whole account.
import { expect, test, vi } from "vitest";
import { anything, array, int, json, object, record, str } from "../../src/core/decode.ts";
import { andThen, getOr, lookup, map, none, option, somes } from "../../src/core/option.ts";
import { LIMITS } from "../../src/core/pool.ts";
import { exports } from "cloudflare:workers";
import type { Api } from "../../bin/transfer.ts";
import { comparable, differences, heldOf, restoreFrom } from "../../bin/transfer.ts";
import { call, errorCode, get, header, idem, mint, narrow, read, send } from "../support/client.ts";

type Item = Readonly<Record<string, unknown>>;
const text = (item: Item, field: string): string => getOr(andThen(lookup(item, field), str), "");
const number = (item: Item, field: string): number => getOr(andThen(lookup(item, field), int), -1);
const named = (item: Item): string => `${text(item, "kind")}:${text(item, "kind") === "namespace" ? text(item, "name") : `${text(item, "namespace")}/${text(item, "key")}`}${text(item, "kind") === "comment" ? `#${number(item, "seq")}` : ""}`;
const pageOf = object({ items: array(record(anything)) });
const nextOf = (link: string): string => getOr(map(option(/<https:\/\/issues\.test([^>]+)>; rel="next"/.exec(link)), (found) => String(found[1])), "");

// Every page, by following Link until a page has none. `pages`: the size of each, in items and in bytes of them.
type Walked = Readonly<{ items: readonly Item[]; pages: readonly Readonly<{ items: number; bytes: number }>[] }>;
const walked = async ({ token, path, sum }: Readonly<{ token: string; path: string; sum: Walked }>): Promise<Walked> => {
  const got = await get(token, path);
  expect(got.status).toBe(200);
  const items = getOr(map(read(got, pageOf), (page) => page.items), []);
  const more: Walked = { items: [...sum.items, ...items], pages: [...sum.pages, { items: items.length, bytes: items.reduce((bytes, item) => bytes + new TextEncoder().encode(JSON.stringify(item)).byteLength, 0) }] };
  const next = nextOf(header(got, "link"));
  return next === "" || more.pages.length > 200 ? more : walked({ token, path: next, sum: more });
};
const exported = (token: string, per_page: number): Promise<Walked> => walked({ token, path: `/v1/export?per_page=${per_page}`, sum: { items: [], pages: [] } });
// The export finds issues through the index, which a write normally reaches before it answers: wait for the rest.
const settled = async ({ token, per_page, items, tries }: Readonly<{ token: string; per_page: number; items: number; tries: number }>): Promise<Walked> => {
  const got = await exported(token, per_page);
  return got.items.length >= items || tries === 0 ? got : new Promise((done) => setTimeout(done, 50)).then(() => settled({ token, per_page, items, tries: tries - 1 }));
};

test("an export holds every namespace, issue and comment of the account, each once, across page boundaries", async () => {
  const token = await mint("export-whole");
  const other = await mint("export-other");
  await call(other, "PUT", "/v1/namespaces/elsewhere", none, idem("elsewhere"));
  await send(other, "PUT", "/v1/namespaces/elsewhere/issues/not-ours", { title: "Another account's" }, idem("x"));

  await call(token, "PUT", "/v1/namespaces/Alpha", none, idem("alpha"));
  await call(token, "PUT", "/v1/namespaces/beta", none, idem("beta"));
  await call(token, "PUT", "/v1/namespaces/empty", none, idem("empty"));
  await send(token, "PUT", "/v1/namespaces/alpha/issues/First", { title: "First", body: "The first body.", labels: ["bug", "p1"], assignee: "ada", creator: "grace" }, idem("a1"));
  await send(token, "PUT", "/v1/namespaces/alpha/issues/second", { title: "Second" }, idem("a2"));
  await send(token, "PATCH", "/v1/namespaces/alpha/issues/second", { state: "closed", labels: ["done"] });
  await Promise.all(["one", "two", "three", "four"].map((body) => send(token, "POST", "/v1/namespaces/alpha/issues/first/comments", { body, author: "linus" }, idem(`c-${body}`))));
  await call(token, "DELETE", "/v1/namespaces/alpha/issues/first/comments/2", none, {});
  await send(token, "PATCH", "/v1/namespaces/alpha/issues/first/comments/3", { body: "edited" });
  await Promise.all([1, 2, 3, 4, 5].map((n) => send(token, "PUT", `/v1/namespaces/beta/issues/b${n}`, { title: `Beta ${n}` }, idem(`b${n}`))));
  await send(token, "POST", "/v1/namespaces/beta/issues/b5/comments", { body: "on the last" }, idem("b5c"));
  await send(token, "PATCH", "/v1/namespaces/beta", { archived: true });

  const spy = vi.spyOn(console, "log").mockImplementation(() => none);
  // 3 namespaces, 7 issues, 4 comments (one of five was removed... of four added, one removed, plus one): 14 items.
  const whole = await settled({ token, per_page: 3, items: 14, tries: 40 });
  const names = whole.items.map(named);
  expect(names.toSorted()).toEqual(
    ["namespace:Alpha", "namespace:beta", "namespace:empty", "issue:alpha/First", "issue:alpha/second", "comment:alpha/First#1", "comment:alpha/First#3", "comment:alpha/First#4", "issue:beta/b1", "issue:beta/b2", "issue:beta/b3", "issue:beta/b4", "issue:beta/b5", "comment:beta/b5#1"].toSorted(),
  );
  // Pages: never more than asked for, and more than one. A thing comes after what it belongs to.
  expect([whole.pages.every((page) => page.items <= 3), whole.pages.length >= 5]).toEqual([true, true]);
  const before = (first: string, then: string): boolean => names.indexOf(first) < names.indexOf(then);
  expect([before("namespace:Alpha", "issue:alpha/First"), before("issue:alpha/First", "comment:alpha/First#1"), before("comment:alpha/First#1", "comment:alpha/First#3"), before("comment:alpha/First#3", "comment:alpha/First#4"), before("namespace:beta", "issue:beta/b5"), before("issue:beta/b5", "comment:beta/b5#1")]).toEqual([true, true, true, true, true, true]);
  // Every field of each kind, as the API gives it anywhere else.
  const item = (name: string): Item => getOr(option(whole.items.find((candidate) => named(candidate) === name)), {});
  expect(item("issue:alpha/First")).toEqual({ ...getOr(andThen((await get(token, "/v1/namespaces/alpha/issues/first")).body, record(anything)), {}), kind: "issue" });
  expect(item("issue:alpha/First")).toMatchObject({ title: "First", body: "The first body.", labels: ["bug", "p1"], assignee: "ada", creator: "grace", state: "open", comment_count: 3, namespace: "alpha" });
  expect(item("issue:alpha/second")).toMatchObject({ state: "closed", labels: ["done"], revision: 2 });
  expect(item("comment:alpha/First#3")).toMatchObject({ body: "edited", author: "linus", seq: 3 });
  expect(item("namespace:beta")).toEqual({ ...getOr(andThen((await get(token, "/v1/namespaces/beta")).body, record(anything)), {}), kind: "namespace" });
  expect([text(item("namespace:beta"), "state"), Object.keys(item("namespace:beta")).includes("jurisdiction"), Object.keys(item("namespace:beta")).includes("location_hint")]).toEqual(["archived", true, true]);
  // One page size or another, the same export.
  expect((await exported(token, 100)).items.map(named)).toEqual(names);

  // Each page is one gateway event: the operation, what the page held, and what reading it cost.
  const events = somes(spy.mock.calls.map((logged) => andThen(json(String(logged[0])), record(anything)))).filter((line) => text(line, "span") === "gateway" && text(line, "op") === "account.export");
  spy.mockRestore();
  const event = getOr(option(events.at(-1)), {});
  expect([text(event, "account"), number(event, "export.items"), number(event, "export.bytes") > 0, number(event, "export.namespaces"), number(event, "export.issues"), number(event, "export.comments"), text(event, "export.ended"), number(event, "cost.do_requests") > 14, number(event, "cost.rows_written")]).toEqual(["export-whole", 14, true, 3, 7, 4, "done", true, 0]);
});

test("an export page ends before its items pass the byte bound, and a long thread of comments goes on from where it stopped", async () => {
  const token = await mint("export-bytes");
  await call(token, "PUT", "/v1/namespaces/big", none, idem("big"));
  await send(token, "PUT", "/v1/namespaces/big/issues/thread", { title: "A long thread" }, idem("t"));
  const body = "x".repeat(60_000);
  // One at a time: a comment's seq is the order it arrived in.
  await [...Array.from({ length: 20 }).keys()].reduce((done, n) => done.then(() => send(token, "POST", "/v1/namespaces/big/issues/thread/comments", { body: `${n + 1}:${body}` }, idem(`c${n}`)).then(() => none)), Promise.resolve(none));
  await send(token, "PUT", "/v1/namespaces/big/issues/after", { title: "After the thread" }, idem("a"));
  const whole = await settled({ token, per_page: 100, items: 23, tries: 40 });
  expect(whole.items.filter((item) => text(item, "kind") === "comment").map((item) => `${number(item, "seq")}:${text(item, "body").slice(0, text(item, "body").indexOf(":"))}`)).toEqual(Array.from({ length: 20 }, (_, n) => `${n + 1}:${n + 1}`));
  // The namespace comes first and an issue before its comments. Issues come shard by shard, and each issue's
  // shard is chosen at random when it is created (core/pool.ts `choose`), so either of the two may come first.
  const names = whole.items.map(named);
  expect([names[0], names.filter((name) => name.startsWith("issue:")).toSorted(), names.indexOf("issue:big/thread") < names.indexOf("comment:big/thread#1")]).toEqual(["namespace:big", ["issue:big/after", "issue:big/thread"], true]);
  // 1.2 MB of comments: more than one page, none past the bound.
  expect([whole.pages.length >= 2, whole.pages.every((page) => page.bytes <= LIMITS.export_page_bytes)]).toEqual([true, true]);
});

test("an export is for a token that reads the whole account: anything narrower is 403, and a cursor is checked", async () => {
  const token = await mint("export-scope");
  await call(token, "PUT", "/v1/namespaces/one", none, idem("one"));
  const scoped = await get(await narrow(token, "one", ["read", "write", "admin"]), "/v1/export");
  expect([scoped.status, errorCode(scoped), header(scoped, "www-authenticate").includes("insufficient_scope")]).toEqual([403, "forbidden", true]);
  expect((await get(await narrow(token, "*", ["write", "admin"]), "/v1/export")).status).toBe(403);
  expect((await get(await narrow(token, "*", ["read"]), "/v1/export")).status).toBe(200);
  // A cursor is the service's own: anything else, and anything naming what is not a name, is refused.
  const forged = btoa(JSON.stringify({ t: "comments", space: { shard: 0, at: 0, namespace: "one" }, shard: 0, issue: { at: 0, key: "../../other/x" }, after: 0 }));
  expect([(await get(token, "/v1/export?after=nonsense")).status, (await get(token, `/v1/export?after=${forged}`)).status, (await get(token, "/v1/export?namespace=one")).status, (await get(token, "/v1/export?per_page=101")).status]).toEqual([400, 400, 400, 400]);
  expect((await send(token, "POST", "/v1/export", {})).status).toBe(405);
});

// bin/restore.ts and bin/drill.ts, less the file: what they do with an export, against the Worker under test.
test("an account exported, restored into another account and exported again agrees on every field a restore keeps; restored twice, nothing is made twice", async () => {
  const from = await mint("restore-from");
  const into = await mint("restore-into");
  await call(from, "PUT", "/v1/namespaces/Kept", none, idem("kept"));
  await call(from, "PUT", "/v1/namespaces/shelved", none, idem("shelved"));
  await send(from, "PUT", "/v1/namespaces/kept/issues/Fix-Login", { title: "Fix login", body: "Line one.\nLine two ✓", labels: ["bug", "p1"], assignee: "ada", creator: "grace" }, idem("i1"));
  await send(from, "PUT", "/v1/namespaces/kept/issues/done", { title: "Done" }, idem("i2"));
  await send(from, "PATCH", "/v1/namespaces/kept/issues/done", { state: "closed", labels: ["shipped"] });
  await ["first", "second", "third"].reduce((done, body) => done.then(() => send(from, "POST", "/v1/namespaces/kept/issues/fix-login/comments", { body, author: "linus" }, idem(`c-${body}`)).then(() => none)), Promise.resolve(none));
  await call(from, "DELETE", "/v1/namespaces/kept/issues/fix-login/comments/2", none, {});
  await send(from, "PUT", "/v1/namespaces/shelved/issues/old", { title: "Old" }, idem("i3"));
  await send(from, "PATCH", "/v1/namespaces/shelved", { archived: true });

  // 2 namespaces, 3 issues, 2 comments.
  const before = heldOf([{ kind: "export", id: "an-export" }, ...(await settled({ token: from, per_page: 2, items: 7, tries: 40 })).items]);
  const api: Api = { base: "https://issues.test", token: into, budget: { sent: 0, cap: 200 }, send: (url, init) => exports.default.fetch(new Request(url, init)) };
  const first = await restoreFrom({ api, held: before, at_once: 3 });
  expect(first).toEqual({ namespaces: 2, issues: 3, comments: 2, failures: [] });
  const after = heldOf((await settled({ token: into, per_page: 2, items: 7, tries: 40 })).items);
  expect([comparable(before).size, differences({ source: comparable(before), restored: comparable(after) })]).toEqual([7, []]);
  // What a restore does not keep: a comment's seq (3 became 2).
  expect([before.comments.map((comment) => comment.seq), after.comments.map((comment) => comment.seq)]).toEqual([[1, 3], [1, 2]]);

  // The same export restored again: every write is a replay, and the account holds what it held.
  const second = await restoreFrom({ api, held: before, at_once: 3 });
  const again = heldOf((await exported(into, 100)).items);
  expect([second.failures, [...comparable(again)]]).toEqual([[], [...comparable(after)]]);
});
