// An operator's import (docs/production.md): an account moved whole keeps its dates, revisions and comment numbers;
// and an import touches nothing that anything else has written. The tools are bin/moving.ts, less the files.
import { env, exports } from "cloudflare:workers";
import { afterEach, expect, test } from "vitest";
import type { Plan } from "../../bin/moving.ts";
import { accountFor, batches, differencesFrom, freeze, homeOf, importPlan, planOf, rehearsalOf, wholeOf } from "../../bin/moving.ts";
import type { Api, Item } from "../../bin/transfer.ts";
import { anything, array, int, object, record, str } from "../../src/core/decode.ts";
import { getOr, map, none } from "../../src/core/option.ts";
import { accountId, call, errorCode, get, header, idem, mint, read, send } from "../support/client.ts";
import { TEST_MAGIC_TOKEN } from "../support/fixtures.ts";

const apiFor = (token: string): Api => ({ base: "https://issues.test", token, budget: { sent: 0, cap: 1_000 }, send: (url, init) => exports.default.fetch(new Request(url, init)) });
// The account's export as bin/export.ts writes it, once it holds as many items as were made.
const exported = async (token: string, items: number, tries = 40): Promise<readonly Item[]> => {
  const got = getOr(map(read(await get(token, "/v1/export?per_page=100"), object({ items: array(record(anything)) })), (page) => page.items), []);
  return got.length >= items || tries === 0 ? [{ kind: "export", id: `export-${items}-${crypto.randomUUID()}` }, ...got, { kind: "end", items: got.length }] : new Promise((done) => setTimeout(done, 50)).then(() => exported(token, items, tries - 1));
};
const planned = (before: readonly Item[], after: readonly Item[]): Plan => {
  const plan = planOf({ before, after });
  expect(plan).toMatchObject({ t: "ok" });
  return plan.t === "ok" ? plan.value : { import_id: "", namespaces: [], issues: [], comments: [] };
};
const step = (account_id: string, body: Readonly<Record<string, unknown>>) => send(TEST_MAGIC_TOKEN, "POST", `/v1/accounts/${account_id}/import`, body);

const NOWHERE = { jurisdiction: "", location_hint: "" };

afterEach(() => {
  Reflect.set(env, "IMPORT", "on");
});

test("an account frozen, exported, imported and exported again is the same in every field: dates, revisions, comment numbers, edits, creators and states", async () => {
  const from = await mint("move-from");
  await call(from, "PUT", "/v1/namespaces/Kept", none, idem("kept"));
  await send(from, "PUT", "/v1/namespaces/placed", { location_hint: "weur" }, idem("placed"));
  await call(from, "PUT", "/v1/namespaces/shelved", none, idem("shelved"));
  await send(from, "PUT", "/v1/namespaces/kept/issues/Fix-Login", { title: "Fix login", body: "Line one.\nLine two ✓", labels: ["bug", "p1"], assignee: "ada", creator: "grace" }, idem("i1"));
  await send(from, "PUT", "/v1/namespaces/placed/issues/done", { title: "Done" }, idem("i2"));
  await send(from, "PATCH", "/v1/namespaces/placed/issues/done", { state: "closed", labels: ["shipped"] });
  await ["one", "two", "three"].reduce((done, body) => done.then(() => send(from, "POST", "/v1/namespaces/kept/issues/fix-login/comments", { body, author: "linus" }, idem(`c-${body}`)).then(() => none)), Promise.resolve(none));
  await call(from, "DELETE", "/v1/namespaces/kept/issues/fix-login/comments/2", none, {});
  await send(from, "PATCH", "/v1/namespaces/kept/issues/fix-login/comments/3", { body: "three, edited" });
  await send(from, "PUT", "/v1/namespaces/shelved/issues/old", { title: "Old" }, idem("i3"));
  await send(from, "PATCH", "/v1/namespaces/shelved", { archived: true });

  // 3 namespaces, 3 issues, 2 comments; the freeze; and the same again.
  const before = await exported(from, 8);
  const whole = wholeOf(before);
  // An account that was not frozen is no plan for a move, and is one for a rehearsal.
  expect(planOf({ before, after: before })).toMatchObject({ t: "err" });
  expect(rehearsalOf(before)).toMatchObject({ t: "ok" });
  expect(whole.t === "ok" ? await freeze({ api: apiFor(from), before: whole.value, on: true }) : ["not whole"]).toEqual([]);
  const plan = planned(before, await exported(from, 8));

  const account_id = await accountId("move-into");
  const api = apiFor(TEST_MAGIC_TOKEN);
  expect(await importPlan({ api, account_id, home: NOWHERE, plan, at_once: 3 })).toEqual({ namespaces: 3, already: 0, issues: 3, comments: 2, failures: [] });
  const into = await mint("move-into");
  expect(differencesFrom(plan, await exported(into, 8))).toEqual([]);
  // The namespace that was active before the freeze is active, at the revision and time it had before it.
  expect((await get(into, "/v1/namespaces/kept")).body).toMatchObject({ value: { state: "active", revision: 1 } });
  // Run again after it finished, it finds nothing left to do, and changes nothing.
  expect(await importPlan({ api, account_id, home: NOWHERE, plan, at_once: 3 })).toEqual({ namespaces: 0, already: 3, issues: 0, comments: 0, failures: [] });
  expect(differencesFrom(plan, await exported(into, 8))).toEqual([]);

  // Life goes on from there: the next comment is number 4, and the next change is the next revision.
  const revision = getOr(map(read(await get(into, "/v1/namespaces/kept/issues/fix-login"), object({ revision: int })), (issue) => issue.revision), -1);
  const added = await send(into, "POST", "/v1/namespaces/kept/issues/fix-login/comments", { body: "four" }, idem("four"));
  expect([added.status, map(read(added, object({ seq: int })), (comment) => comment.seq)]).toEqual([201, { t: "some", value: 4 }]);
  expect(header(await send(into, "PATCH", "/v1/namespaces/kept/issues/fix-login", { title: "Fixed" }), "etag")).toBe(`"${revision + 2}"`);
});

const lived = { creator: "grace", created_at: "2026-12-05T18:00:00.000Z", updated_at: "2026-12-06T18:00:00.000Z", revision: 7 };
const spaceStep = (name: string, import_id: string) => ({ step: "namespace", import_id, name, ...lived });
const issueStep = (namespace: string, import_id: string, key: string) => ({ step: "issue", import_id, namespace, key, title: "Imported", body: "", state: "open", labels: [], comment_count: 1, next_comment_seq: 3, ...lived });
const commentsStep = (namespace: string, import_id: string, seqs: readonly number[]) => ({ step: "comments", import_id, namespace, key: "one", comments: seqs.map((seq) => ({ seq, author: "ada", body: "hello", created_at: lived.created_at, updated_at: lived.updated_at })) });
const finishStep = (namespace: string, import_id: string) => ({ step: "finish", import_id, namespace, state: "active" });

test("until it is finished an imported namespace is not listed and takes no other write; each step may be sent again; another import's step is refused", async () => {
  const account_id = await accountId("import-steps");
  const token = await mint("import-steps");
  const statuses = (steps: readonly Readonly<Record<string, unknown>>[]): Promise<readonly number[]> =>
    steps.reduce<Promise<readonly number[]>>(async (done, body) => [...(await done), (await step(account_id, body)).status], Promise.resolve([]));
  const one = "import-one";
  // An issue before its namespace, then everything twice.
  expect(await statuses([issueStep("space", one, "one"), spaceStep("Space", one), spaceStep("Space", one), issueStep("space", one, "one"), issueStep("space", one, "one"), commentsStep("space", one, [2]), commentsStep("space", one, [2])])).toEqual([409, 200, 200, 200, 200, 200, 200]);
  // A comment numbered past the next number is not one this issue ever had.
  expect((await step(account_id, commentsStep("space", one, [3]))).status).toBe(409);
  // Another import, or a client, meanwhile.
  expect(await statuses([spaceStep("Space", "import-two"), issueStep("space", "import-two", "two"), finishStep("space", "import-two")])).toEqual([409, 409, 409]);
  const write = await send(token, "PUT", "/v1/namespaces/space/issues/mine", { title: "Mine" }, idem("mine"));
  const listed = map(read(await get(token, "/v1/namespaces"), object({ items: array(object({ name: str })) })), (page) => page.items.length);
  expect([write.status, errorCode(write), listed]).toEqual([409, "archived", { t: "some", value: 0 }]);
  expect(await statuses([finishStep("space", one), finishStep("space", one)])).toEqual([200, 200]);
  expect((await send(token, "PUT", "/v1/namespaces/space/issues/mine", { title: "Mine" }, idem("mine"))).status).toBe(201);
});

test("once anything else has written to a namespace or an issue, no import touches it", async () => {
  const account_id = await accountId("import-late");
  const token = await mint("import-late");
  // A namespace a client made.
  await call(token, "PUT", "/v1/namespaces/theirs", none, idem("theirs"));
  await send(token, "PUT", "/v1/namespaces/theirs/issues/one", { title: "Theirs" }, idem("one"));
  const refused = await Promise.all([spaceStep("theirs", "import-one"), issueStep("theirs", "import-one", "one"), commentsStep("theirs", "import-one", [1]), finishStep("theirs", "import-one")].map((body) => step(account_id, body)));
  expect(refused.map((got) => [got.status, errorCode(got)])).toEqual(refused.map(() => [409, "conflict"]));
  expect((await get(token, "/v1/namespaces/theirs/issues/one")).body).toMatchObject({ value: { title: "Theirs", revision: 1 } });
  // A namespace an import made and finished: it takes no more of it.
  await [spaceStep("moved", "import-one"), issueStep("moved", "import-one", "one"), finishStep("moved", "import-one")].reduce((done, body) => done.then(() => step(account_id, body)).then(() => none), Promise.resolve(none));
  await send(token, "PATCH", "/v1/namespaces/moved/issues/one", { title: "Changed since" });
  expect((await Promise.all([issueStep("moved", "import-one", "one"), issueStep("moved", "import-one", "two"), commentsStep("moved", "import-one", [1])].map((body) => step(account_id, body)))).map((got) => got.status)).toEqual([409, 409, 409]);
  expect((await get(token, "/v1/namespaces/moved/issues/one")).body).toMatchObject({ value: { title: "Changed since", revision: 8, created_at: lived.created_at } });
});

test("an import is an operator's, is off unless the deploy turns it on, and refuses what no export holds", async () => {
  const account_id = await accountId("import-off");
  const token = await mint("import-off");
  const path = `/v1/accounts/${account_id}/import`;
  expect((await send(token, "POST", path, spaceStep("space", "import-one"))).status).toBe(403);
  const bad = [{ ...spaceStep("space", "import-one"), revision: 0 }, { ...spaceStep("space", "import-one"), created_at: "yesterday" }, { ...spaceStep("space", "import-one"), extra: 1 }, { ...spaceStep("space", "short") }, { step: "everything" }];
  expect((await Promise.all(bad.map((body) => send(TEST_MAGIC_TOKEN, "POST", path, body)))).map((got) => got.status)).toEqual(Array(bad.length).fill(400));
  Reflect.set(env, "IMPORT", "");
  const off = await send(TEST_MAGIC_TOKEN, "POST", path, spaceStep("space", "import-one"));
  expect([off.status, errorCode(off)]).toEqual([403, "forbidden"]);
  expect((await get(token, "/v1/namespaces/space")).status).toBe(404);
});

test("two exports make a plan only when nothing but the freeze happened between them", () => {
  const item = (state: string, revision: number, name = "one"): Item => ({ kind: "namespace", name, state, revision });
  const file = (items: readonly Item[]): readonly Item[] => [{ kind: "export", id: "an-export-id" }, ...items, { kind: "end", items: items.length }];
  const problems = (before: readonly Item[], after: readonly Item[]): readonly string[] => {
    const plan = planOf({ before, after });
    return plan.t === "err" ? plan.error : [];
  };
  expect(problems(file([item("active", 3)]), file([item("archived", 4)]))).toEqual([]);
  expect(problems(file([item("archived", 3)]), file([item("archived", 3)]))).toEqual([]);
  expect(problems(file([item("active", 3)]), file([item("archived", 5)]))).toEqual(["namespace one changed between the two exports by more than the freeze"]);
  expect(problems(file([item("active", 3)]), file([item("active", 3)])).length).toBe(2);
  expect(problems(file([item("active", 3)]), file([item("archived", 4), item("archived", 1, "Two")]))).toEqual(["namespace two was created after the first export"]);
  expect(problems([item("active", 3)], file([item("archived", 4)]))).toHaveLength(2);
  // A plan's comments fit a request: 100 of them, or 700,000 bytes.
  const comments = (count: number, size: number): readonly Item[] => Array.from({ length: count }, (_, n) => ({ kind: "comment", seq: n + 1, body: "x".repeat(size) }));
  expect([batches(comments(250, 10)), batches(comments(25, 60_000)), batches([])].map((found) => found.map((batch) => batch.length))).toEqual([[100, 100, 50], [11, 11, 3], []]);
});

// The local runtime has no jurisdictions, so what is checked is what the tool sends: an account that lives in one is
// never made, or written to, anywhere else.
test("the move says where the account lives, on the account's create and on every step of the import", async () => {
  const seen: { readonly path: string; readonly body: string }[] = [];
  const api: Api = {
    ...apiFor("operator"),
    send: async (url, init) => {
      seen.push({ path: url.replace("https://issues.test", ""), body: await new Request(url, init).text() });
      return Response.json({ account_id: "acct_x", jurisdiction: "us" });
    },
  };
  const home = getOr(await homeOf(api), NOWHERE);
  expect(home).toEqual({ jurisdiction: "us", location_hint: "" });
  await accountFor({ api, name: "real", home, key: "move-1" });
  const plan: Plan = { import_id: "i", namespaces: [{ kind: "namespace", name: "a", state: "active" }], issues: [{ kind: "issue", namespace: "a", key: "k" }], comments: [] };
  await importPlan({ api, account_id: "acct_x", home, plan, at_once: 1 });
  expect(seen[1]).toEqual({ path: "/v1/accounts", body: JSON.stringify({ name: "real", jurisdiction: "us" }) });
  const steps = seen.slice(2);
  expect(steps.length).toBeGreaterThanOrEqual(3);
  expect(steps.every((sent) => sent.path === "/v1/accounts/acct_x/import?jurisdiction=us")).toBe(true);
});
