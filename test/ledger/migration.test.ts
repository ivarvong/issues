// In-place migration (docs/migrations.md): an object written before a step applies it when it next wakes,
// once, and everything it held is still read. No step has shipped yet, so the steps here are a fixture, put
// where the shipped list is read (do/sql.ts `shipped`): the objects, their tables and the pass are the real ones.
import { evictAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, expect, test, vi } from "vitest";
import { anything, array, int, json, object, record, str } from "../../src/core/decode.ts";
import { andThen, getOr, lookup, none, somes } from "../../src/core/option.ts";
import type { Step } from "../../src/do/migrations.ts";
import { shipped } from "../../src/do/sql.ts";
import { get, header, idem, objectReached, read, send, world } from "../support/client.ts";

const STEPS: readonly Step[] = [
  { name: "fixture-issue-priority", table: "issue", column: "priority", statements: ["ALTER TABLE issue ADD COLUMN priority INTEGER NOT NULL DEFAULT 3", "UPDATE issue SET priority = 2 WHERE state = 'open'"] },
  { name: "fixture-comment-pinned", table: "comment", column: "pinned", statements: ["ALTER TABLE comment ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0"] },
];

type Line = Readonly<Record<string, unknown>>;
const textAt = (line: Line, key: string): string => getOr(andThen(lookup(line, key), str), "");
const numberAt = (line: Line, key: string): number => getOr(andThen(lookup(line, key), int), -1);

afterEach(() => vi.restoreAllMocks());

test("a step runs once on an object written before it, in the call that wakes it, and what the object held is read as before", async () => {
  const w = await world("migrate-in-place");
  const commented = `${w.namespace}/issues/commented`;
  const bare = `${w.namespace}/issues/bare`;
  await send(w.token, "PUT", commented, { title: "Written before the step", body: "Its body.", labels: ["kept"], assignee: "ada" }, idem("a"));
  await send(w.token, "POST", `${commented}/comments`, { body: "Its comment." }, idem("b"));
  await send(w.token, "PUT", bare, { title: "Never commented" }, idem("c"));
  const before = { issue: (await get(w.token, commented)).body, comments: (await get(w.token, `${commented}/comments`)).body, bare: (await get(w.token, bare)).body, namespace: (await get(w.token, w.namespace)).body };

  // The deploy: every object out of memory, and the code now holds two steps.
  await evictAllDurableObjects();
  vi.spyOn(shipped, "steps").mockReturnValue(STEPS);
  const spy = vi.spyOn(console, "log").mockImplementation(() => none);
  const lines = (): readonly Line[] => somes(spy.mock.calls.map((call) => andThen(json(String(call[0])), record(anything))));
  const applied = (): readonly string[] => lines().filter((line) => textAt(line, "span") === "storage.migrated").map((line) => `${textAt(line, "outcome")}:${textAt(line, "steps")}`);
  const objects = (named: string): readonly Line[] => lines().filter((line) => textAt(line, "span") === "object" && `${textAt(line, "object")}.${textAt(line, "method")}` === named);

  // Each object applies what it lacks, in the read that wakes it: both steps where there are comments, one
  // where there is no comment table, none in an object that holds neither table (and it writes no row).
  expect([(await get(w.token, commented)).body, (await get(w.token, `${commented}/comments`)).body]).toEqual([before.issue, before.comments]);
  expect((await get(w.token, bare)).body).toEqual(before.bare);
  expect((await get(w.token, w.namespace)).body).toEqual(before.namespace);
  expect(applied()).toEqual(["applied:fixture-issue-priority,fixture-comment-pinned", "applied:fixture-issue-priority"]);
  await vi.waitFor(() => expect(objects("NamespaceDO.get").map((line) => numberAt(line, "cost.rows_written"))).toEqual([0]));

  // The new columns are there, filled: the default, then the step's own UPDATE.
  const held = await runInDurableObject(exports.IssueDO.getByName(objectReached(await get(w.token, commented), "issue")), (_instance, state) => ({
    issue: state.storage.sql.exec("SELECT priority, title FROM issue").toArray(),
    comment: state.storage.sql.exec("SELECT pinned, body FROM comment").toArray(),
  }));
  expect(held).toEqual({ issue: [{ priority: 2, title: "Written before the step" }], comment: [{ pinned: 0, body: "Its comment." }] });

  // The next wake finds nothing to apply, and writes go on: a patch, a comment, and a comment table made now.
  await evictAllDurableObjects();
  expect((await get(w.token, commented)).body).toEqual(before.issue);
  expect((await send(w.token, "PATCH", commented, { title: "Renamed after the step" })).status).toBe(200);
  expect((await send(w.token, "POST", `${commented}/comments`, { body: "A second comment." }, idem("d"))).status).toBe(201);
  expect((await send(w.token, "POST", `${bare}/comments`, { body: "Its first comment." }, idem("e"))).status).toBe(201);
  expect(read(await get(w.token, `${commented}/comments`), object({ items: array(object({ seq: int, body: str })) }))).toEqual({ t: "some", value: { items: [{ seq: 1, body: "Its comment." }, { seq: 2, body: "A second comment." }] } });
  expect(applied().length).toBe(2);
});

test("a step that fails changes nothing: the call that woke the object is a 503, and the object applies its steps on the next call", async () => {
  const w = await world("migrate-failing");
  const at = `${w.namespace}/issues/one`;
  await send(w.token, "PUT", at, { title: "Written before the step" }, idem("a"));
  const first = await get(w.token, at);
  const [before, name] = [first.body, objectReached(first, "issue")];
  await evictAllDurableObjects();
  // The ALTER succeeds and the statement after it does not: the transaction undoes both.
  const steps = vi.spyOn(shipped, "steps").mockReturnValue(STEPS.map((step) => ({ ...step, statements: [...step.statements, `UPDATE ${step.table} SET no_such_column = 1`] })));
  const refused = await get(w.token, at);
  expect([refused.status, header(refused, "retry-after")]).toEqual([503, "1"]);
  const columns = await runInDurableObject(exports.IssueDO.getByName(name), (_instance, state) => state.storage.sql.exec("PRAGMA table_info(issue)").toArray().map((column) => column["name"]));
  expect(columns).not.toContain("priority");
  steps.mockReturnValue(STEPS);
  expect((await get(w.token, at)).body).toEqual(before);
});
