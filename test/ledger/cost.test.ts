// Cost telemetry (docs/internals.md "Cost"): what the counted SQL port reports against what Cloudflare says it
// bills, and what each main operation costs as its wide events say it. The numbers here are the numbers in
// docs/internals.md: a change to the write path that changes what an operation costs fails this file, on purpose.
import { evictAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, test, vi } from "vitest";
import { anything, int, json, object, record, str } from "../../src/core/decode.ts";
import { andThen, getOr, lookup, map, none, option, somes } from "../../src/core/option.ts";
import type { Spent } from "../../src/rpc/sqlite.ts";
import { counted } from "../../src/rpc/sqlite.ts";
import { accountId, get, idem, mint, read, send, world } from "../support/client.ts";
import { TEST_MAGIC_TOKEN } from "../support/fixtures.ts";

test("the counted port reports the rows the platform says it bills: one per row, one more per index entry", async () => {
  const ran = await runInDurableObject(exports.IndexShard.getByName("cost-probe"), (_instance, state) => {
    const told: Spent[] = [];
    const port = counted({ sql: state.storage.sql, tell: (statement) => void told.push(statement) });
    // The caller never reads the result: the port has already run the statement to its end and read its counts.
    const run = (query: string): Readonly<{ read: number; written: number }> => {
      port.sql.exec(query);
      return getOr(map(option(told.at(-1)), (last) => ({ read: last.rows_read, written: last.rows_written })), { read: -1, written: -1 });
    };
    return {
      schema: ["CREATE TABLE bare (id INTEGER PRIMARY KEY, a TEXT NOT NULL)", "CREATE TABLE probe (id INTEGER PRIMARY KEY, a TEXT NOT NULL, b TEXT NOT NULL)", "CREATE INDEX probe_a ON probe (a)", "CREATE INDEX probe_b ON probe (b)", "CREATE TABLE keyed (name TEXT PRIMARY KEY)"].map(run),
      insert_no_index: run("INSERT INTO bare (id, a) VALUES (1, 'x')"),
      insert_two_indexes: run("INSERT INTO probe (id, a, b) VALUES (1, 'a1', 'b1')"),
      insert_nine_more: run("INSERT INTO probe (id, a, b) SELECT value, 'a' || value, 'b' || value FROM json_each('[2,3,4,5,6,7,8,9,10]')"),
      scan: run("SELECT * FROM probe"),
      seek: run("SELECT * FROM probe WHERE id = 5"),
      seek_by_index: run("SELECT * FROM probe WHERE a = 'a5'"),
      update_one_indexed_column: run("UPDATE probe SET a = 'changed' WHERE id = 1"),
      replace_same_row: run("INSERT OR REPLACE INTO probe (id, a, b) VALUES (2, 'a2', 'b2')"),
      delete_one: run("DELETE FROM probe WHERE id = 3"),
      total: port.spent(),
      told: told.length,
    };
  });
  // What Cloudflare documents (sqlite-storage-api: "every row update of an index counts as an additional row";
  // pricing: "Deletes are counted as rows written").
  expect(ran.insert_no_index).toEqual({ read: 1, written: 1 });
  expect(ran.insert_two_indexes).toEqual({ read: 1, written: 3 });
  expect(ran.insert_nine_more.written).toBe(27);
  expect(ran.scan).toEqual({ read: 10, written: 0 });
  expect(ran.seek).toEqual({ read: 1, written: 0 });
  expect(ran.seek_by_index).toEqual({ read: 2, written: 0 }); // the index entry, then the row
  expect(ran.update_one_indexed_column.written).toBe(2); // the row, and the one index whose column changed
  expect(ran.replace_same_row.written).toBe(3);
  // What the documentation does not say, as measured in workerd: schema statements count rows too (a table is 2
  // rows written, 3 with a text primary key, which is an index of its own; an index is 1), and a delete counts
  // the row but not its index entries.
  expect(ran.schema).toEqual([{ read: 1, written: 2 }, { read: 1, written: 2 }, { read: 2, written: 1 }, { read: 2, written: 1 }, { read: 1, written: 3 }]);
  expect(ran.delete_one.written).toBe(1);
  // The port's own totals are the sum of what it told, statement by statement.
  expect([ran.told, ran.total.statements]).toEqual([14, 14]);
});

// ---- what each operation costs ---------------------------------------------------------------------------
type Line = Readonly<Record<string, unknown>>;
const logged = (): (() => readonly Line[]) => {
  const spy = vi.spyOn(console, "log").mockImplementation(() => none);
  return () => somes(spy.mock.calls.map((c) => andThen(json(String(c[0])), record(anything))));
};
// A class the request did not reach has no fields on the gateway's event: that reads as 0 here.
const numberAt = (line: Line, key: string): number => getOr(andThen(lookup(line, key), int), 0);
const textAt = (line: Line, key: string): string => getOr(andThen(lookup(line, key), str), "");
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
// An object's wide event is written when the work behind its reply has ended: wait for it, for at most 2 s.
const eventually = async <T>({ find, tries }: Readonly<{ find: () => readonly T[]; tries: number }>): Promise<readonly T[]> => {
  const found = find();
  return found.length > 0 || tries === 0 ? found : pause(10).then(() => eventually({ find, tries: tries - 1 }));
};
// [requests, rows read, rows written] of a class on the gateway's event; an object's own event in full.
const classCost = (line: Line, cls: string): readonly number[] => [numberAt(line, `cost.${cls}.requests`), numberAt(line, `cost.${cls}.rows_read`), numberAt(line, `cost.${cls}.rows_written`)];
const ownCost = (line: Line): readonly number[] => ["cost.statements", "cost.rows_read", "cost.rows_written", "cost.alarms_set", "cost.alarms_deleted"].map((key) => numberAt(line, key));

// What each operation costs, pinned: an object's own event as [statements, rows read, rows written, alarms set,
// alarms deleted]. These are the numbers of docs/internals.md "What the main operations cost".
type Pin = readonly [number, number, number, number, number];
type Pinned = Readonly<Record<"create" | "patch" | "patch_again" | "patch_put" | "woken_put" | "comment" | "comment_again" | "comments_page" | "namespace_create" | "revoke_first" | "revoke" | "mint_first" | "mint" | "mint_woken", Pin>> & Readonly<{ first_put: readonly Pin[]; list_miss_statements: readonly number[]; flags_put_first: readonly number[]; flags_put: readonly number[] }>;
const PINNED: Pinned = {
  create: [4, 4, 4, 1, 1],
  // The put of a new row: into a shard that holds rows already, or into one that makes its tables now.
  first_put: [[2, 0, 4, 0, 0], [8, 9, 14, 0, 0]],
  patch: [5, 6, 5, 1, 1],
  patch_again: [4, 4, 3, 1, 1],
  // The put of a row the shard holds: a patch's, and a comment's.
  patch_put: [2, 2, 2, 0, 0],
  // The put of a new row into a shard that has just woken.
  woken_put: [6, 9, 5, 0, 0],
  comment: [7, 12, 7, 1, 1],
  comment_again: [4, 3, 4, 1, 1],
  comments_page: [1, 2, 0, 0, 0],
  namespace_create: [4, 4, 4, 1, 1],
  revoke_first: [12, 12, 10, 0, 0],
  revoke: [8, 8, 2, 0, 0],
  // A mint, recorded in the account's object once it has read that the account exists: the first makes the record's
  // table, then one row and its index entry.
  mint_first: [6, 9, 5, 0, 0],
  mint: [3, 5, 2, 0, 0],
  mint_woken: [4, 8, 2, 0, 0],
  // Every statement a list's two shard reads run: two, or three when one shard has no tables yet (it is asked for its schema twice).
  list_miss_statements: [2, 3],
  // A replace of the flags, on the gateway's event: [statements, rows read, rows written] of its twelve calls.
  flags_put_first: [18, 18, 27], // a replica's first write also makes the (empty) fault_rules table: one statement more per replica
  flags_put: [9, 9, 9],
};

test("each operation's cost is on the gateway's wide event by class, and on each object's own wide event in full", async () => {
  const w = await world("cost-ops");
  const lines = logged();
  // One operation: its gateway event, and the event of each object named (`IssueDO.create`), once it is written.
  const measure = async ({ work, objects }: Readonly<{ work: () => Promise<unknown>; objects: readonly string[] }>): Promise<Readonly<{ gateway: Line; objects: readonly Line[] }>> => {
    const from = lines().length;
    await work();
    const fresh = (span: string): readonly Line[] => lines().slice(from).filter((line) => textAt(line, "span") === span);
    const events = await Promise.all(objects.map((named) => eventually({ find: () => fresh("object").filter((line) => `${textAt(line, "object")}.${textAt(line, "method")}` === named), tries: 200 })));
    return { gateway: getOr(option(fresh("gateway").at(-1)), {}), objects: events.map((found) => getOr(option(found[0]), {})) };
  };
  // A namespace of its own: one call to its object, which sends its row to a shard of the account's namespace index.
  const spaced = await measure({ work: () => send(w.token, "PUT", "/v1/namespaces/cost-ops-second", {}, idem("cost-ops-second")), objects: ["NamespaceDO.create", "IndexShard.put"] });
  expect([numberAt(spaced.gateway, "cost.do_requests"), classCost(spaced.gateway, "namespace"), getOr(option(spaced.objects.map(ownCost)[0]), [])]).toEqual([2, [1, PINNED.namespace_create[1], PINNED.namespace_create[2]], PINNED.namespace_create]);
  expect(PINNED.first_put).toContainEqual(getOr(option(spaced.objects.map(ownCost)[1]), []));

  const issue = `${w.namespace}/issues/one`;
  await measure({ work: () => send(w.token, "PUT", issue, { title: "One", labels: ["bug"] }, idem("a")), objects: ["IssueDO.create", "IndexShard.put"] });

  // Create: its row goes to one of the pool's two shards, picked at random: the one that took the first issue,
  // or one that makes its tables now.
  const created = await measure({ work: () => send(w.token, "PUT", `${w.namespace}/issues/two`, { title: "Two" }, idem("b")), objects: ["IssueDO.create", "IndexShard.put"] });
  const [issued, put] = created.objects.map(ownCost);
  expect([numberAt(created.gateway, "cost.do_requests"), classCost(created.gateway, "issue"), issued]).toEqual([2, [1, PINNED.create[1], PINNED.create[2]], PINNED.create]);
  expect(PINNED.first_put).toContainEqual(put);
  // The gateway's event has what the shard told the issue, which is the shard's own event: the put was waited for.
  expect(classCost(created.gateway, "shard").slice(1)).toEqual(getOr(option(put), []).slice(1, 3));
  const [event] = created.objects;
  expect([textAt(created.gateway, "build") !== "", numberAt(created.gateway, "answer_ms") >= numberAt(created.gateway, "entity_ms"), numberAt(created.gateway, "authentication_ms") >= 0]).toEqual([true, true, true]);
  expect(map(option(event), (o) => [textAt(o, "account_id"), textAt(o, "namespace"), textAt(o, "outcome"), numberAt(o, "cost.active_ms") >= numberAt(o, "ran_ms"), numberAt(o, "downstream.count") >= 1])).toEqual({ t: "some", value: [await accountId("acme"), "cost-ops", "ok", true, true] });

  // The write's event row rode the reply: the issue's object called its shard and nothing else (it does not wait
  // on the event stream), and the gateway sent the row behind its answer.
  const own = getOr(option(event), {});
  const streamed = await eventually({ find: () => lines().filter((line) => textAt(line, "span") === "stream.send" && textAt(line, "sender") === "gateway"), tries: 200 });
  expect([numberAt(own, "downstream.count"), numberAt(own, "rpc.stream.send.count"), streamed.length >= 3, streamed.map((line) => numberAt(line, "rows")).every((rows) => rows === 1)]).toEqual([1, 0, true, true]);

  // A read of an object that holds its state in memory runs no statement at all.
  const got = await measure({ work: () => get(w.token, issue), objects: ["IssueDO.get"] });
  expect([classCost(got.gateway, "issue"), classCost(got.gateway, "shard"), got.objects.map(ownCost)]).toEqual([[1, 0, 0], [0, 0, 0], [[0, 0, 0, 0, 0]]]);

  // A patch of the title of an issue with one label, and its put to the shard that already holds the row.
  const patched = await measure({ work: () => send(w.token, "PATCH", issue, { title: "One, renamed" }), objects: ["IssueDO.patch", "IndexShard.put"] });
  expect([classCost(patched.gateway, "issue"), classCost(patched.gateway, "shard"), patched.objects.map(ownCost)]).toEqual([[1, PINNED.patch[1], PINNED.patch[2]], [1, PINNED.patch_put[1], PINNED.patch_put[2]], [PINNED.patch, PINNED.patch_put]]);
  // The second patch of the same issue.
  const again = await measure({ work: () => send(w.token, "PATCH", issue, { title: "One, renamed twice" }), objects: ["IssueDO.patch", "IndexShard.put"] });
  expect(again.objects.map(ownCost)).toEqual([PINNED.patch_again, PINNED.patch_put]);

  // A comment's put is not in `touched` (the ledger's contract): the shard's cost is on the shard's own event only.
  const commented = await measure({ work: () => send(w.token, "POST", `${issue}/comments`, { body: "A comment." }, idem("c")), objects: ["IssueDO.addComment", "IndexShard.put"] });
  expect([classCost(commented.gateway, "issue"), classCost(commented.gateway, "shard"), commented.objects.map(ownCost)]).toEqual([[1, PINNED.comment[1], PINNED.comment[2]], [0, 0, 0], [PINNED.comment, PINNED.patch_put]]);
  const recommented = await measure({ work: () => send(w.token, "POST", `${issue}/comments`, { body: "Another." }, idem("d")), objects: ["IssueDO.addComment", "IndexShard.put"] });
  expect(recommented.objects.map(ownCost)).toEqual([PINNED.comment_again, PINNED.patch_put]);
  const paged = await measure({ work: () => get(w.token, `${issue}/comments`), objects: ["IssueDO.listComments"] });
  expect(paged.objects.map(ownCost)).toEqual([PINNED.comments_page]);

  // A list that misses the cache: one read of each of the pool's two shards, reported back through ListEntry.
  // The rows read are the two rows listed, and a probe of the schema by a shard that has no tables yet.
  const from = lines().length;
  const listed = await measure({ work: () => get(w.token, `${w.namespace}/issues?state=all`), objects: [] });
  const entry = getOr(option(lines().slice(from).find((line) => textAt(line, "span") === "entry" && textAt(line, "entrypoint") === "ListEntry")), {});
  const [requests, rows_read, rows_written] = classCost(listed.gateway, "shard");
  expect([requests, rows_written, getOr(option(rows_read), 0) >= 2, PINNED.list_miss_statements.includes(numberAt(listed.gateway, "cost.statements")), classCost(entry, "shard"), numberAt(entry, "shards.read"), textAt(entry, "outcome")]).toEqual([2, 0, true, true, classCost(listed.gateway, "shard"), 2, "ok"]);

  // A revoke is one call to the account's object: the first one makes its four tables (10 of its rows written).
  const account = await mint("cost-revoke");
  const revoked = await measure({ work: () => send(account, "POST", "/v1/tokens/revoke", { before: "1970-01-01T00:00:00.000Z" }), objects: ["AccountDO.revoke"] });
  expect(revoked.objects.map(ownCost)).toEqual([PINNED.revoke_first]);
  const revokedAgain = await measure({ work: () => send(account, "POST", "/v1/tokens/revoke", { before: "1970-01-01T00:00:01.000Z" }), objects: ["AccountDO.revoke"] });
  // (The gateway's `cost.config.*` also counts the config reads that missed the cache, which in vitest is all of them.)
  expect([numberAt(revokedAgain.gateway, "cost.config.rows_written") >= PINNED.revoke[2], revokedAgain.objects.map(ownCost)]).toEqual([true, [PINNED.revoke]]);

  // A mint is one call to the account's object, which records it: the first one makes the record's
  // table and its index.
  const operator = async (name: string): Promise<unknown> => send(TEST_MAGIC_TOKEN, "POST", "/v1/tokens", { account_id: await accountId(name), scope: "*", actions: ["read", "mint"], ttl_seconds: 600 });
  const firstMint = await measure({ work: () => operator("cost-mint"), objects: ["AccountDO.recordMint"] });
  const nextMint = await measure({ work: () => operator("cost-mint"), objects: ["AccountDO.recordMint"] });
  expect([classCost(nextMint.gateway, "config"), firstMint.objects.map(ownCost), nextMint.objects.map(ownCost)]).toEqual([[1, PINNED.mint[1], PINNED.mint[2]], [PINNED.mint_first], [PINNED.mint]]);

  // Every object out of memory: the next put finds its shard asleep. A shard that wakes reads its meta row and
  // its row estimate, and its first put stores a new version lease (one row more than a put to a shard awake).
  await evictAllDurableObjects();
  const woken = await measure({ work: () => send(w.token, "PUT", `${w.namespace}/issues/three`, { title: "Three" }, idem("e")), objects: ["IssueDO.create", "IndexShard.put"] });
  expect(getOr(option(woken.objects.map(ownCost)[0]), [])).toEqual(PINNED.create);
  expect([PINNED.woken_put, ...PINNED.first_put.slice(1)]).toContainEqual(getOr(option(woken.objects.map(ownCost)[1]), []));
  // A mint that wakes the account's object asks once whether the record's tables are there.
  const wokenMint = await measure({ work: () => operator("cost-mint"), objects: ["AccountDO.recordMint"] });
  expect(wokenMint.objects.map(ownCost)).toEqual([PINNED.mint_woken]);

  // The flags: a read is one call to each of three replicas; a write is twelve (three reads, then prepare,
  // accept and store at each). The replicas' cost comes back in the RPC library's facts.
  const flags = await measure({ work: () => get(TEST_MAGIC_TOKEN, "/v1/flags"), objects: [] });
  const version = getOr(map(read(await get(TEST_MAGIC_TOKEN, "/v1/flags"), object({ version: int })), (body) => body.version), -1);
  const written = await measure({ work: () => send(TEST_MAGIC_TOKEN, "PUT", "/v1/flags", { flags: { index_await_put: { percentage: 100 } } }, { "if-match": `"${version}"` }), objects: [] });
  expect([numberAt(flags.gateway, "cost.do_requests"), numberAt(written.gateway, "cost.do_requests")]).toEqual([3, 12]);
  // The replicas' first write (each makes its two tables: 12 of the rows written), then one more.
  const gatewayCost = (line: Line): readonly number[] => ["cost.statements", "cost.rows_read", "cost.rows_written"].map((key) => numberAt(line, key));
  const rewritten = await measure({ work: () => send(TEST_MAGIC_TOKEN, "PUT", "/v1/flags", { flags: { index_await_put: { percentage: 50 } } }, { "if-match": `"${version + 1}"` }), objects: [] });
  expect([gatewayCost(written.gateway), gatewayCost(rewritten.gateway)]).toEqual([PINNED.flags_put_first, PINNED.flags_put]);
});
