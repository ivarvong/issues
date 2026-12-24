// Fault injection. Every call that leaves an object goes through `door.pass` (src/rpc.ts), named by what
// it is. Each test here runs the same requests three ways:
//   control   no fault: the normal answer (the positive control)
//   fault     one named call fails: the degraded answer the design promises, and nothing worse
//   recovery  the fault is gone: the system heals by itself (a retry timer, or the client's retry)
// A fault is one of two things, because they are different failures:
//   drop        the call is never sent        (the callee did nothing)
//   lose_reply  the call runs, its answer is lost (the callee did everything; the caller cannot know)
import { evictDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, expect, test, vi } from "vitest";
import { array, object, str } from "../../src/core/decode.ts";
import { getOr, head, map, none, option } from "../../src/core/option.ts";
import type { Site } from "../../src/rpc.ts";
import { door } from "../../src/rpc.ts";
import { injectedError } from "../../src/rpc/protocol.ts";
import { errorCode, get, header, idem, mint, read, send, world } from "../support/client.ts";
import type { Got } from "../support/client.ts";

type Kind = "drop" | "lose_reply";
const pass = door.pass;
const inject = (site: Site, kind: Kind): void => {
  vi.spyOn(door, "pass").mockImplementation((at, work) =>
    at !== site ? pass(at, work) : kind === "drop" ? Promise.reject(new Error("injected: dropped")) : work().then(() => Promise.reject(new Error("injected: reply lost"))),
  );
};
const heal = (): void => {
  vi.restoreAllMocks();
};
afterEach(heal);

const keys = (got: Got): readonly string[] => getOr(map(read(got, object({ items: array(object({ key: str })) })), (b) => b.items.map((i) => i.key)), []);
// No Workers Cache under vitest: every list is its own fan-out.
const listed = async (w: Readonly<{ token: string; namespace: string }>): Promise<readonly string[]> => keys(await get(w.token, `${w.namespace}/issues?state=all`));
// Fire the issue's retry timer now, as the runtime would when it comes due. true: a timer was armed.
// The issue is not asked for its name (a request to it repairs what a dropped put left): a list of its namespace
// reaches a shard, whose name is the namespace's ID and the shard's number, and that ID names the issue too.
type In = Readonly<{ token: string; namespace: string }>;
const stubOf = async (w: In, key: string): Promise<DurableObjectStub> => {
  const reached = getOr((await get(w.token, `${w.namespace}/issues`)).touched, []);
  return exports.IssueDO.getByName(`${getOr(map(head(reached.filter((t) => t.cls === "shard")), (t) => t.name), "").replace(/\/\d+$/, "")}/${key}`);
};
const alarm = async (w: In, key: string): Promise<boolean> => runDurableObjectAlarm(await stubOf(w, key));
const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 50));

test("control: with no fault a create is indexed, listed, and its timer is cancelled", async () => {
  const w = await world("f-control");
  const made = await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"));
  expect([made.status, header(made, "x-indexed")]).toEqual([201, "true"]);
  expect(await listed(w)).toEqual(["a"]);
  expect(await alarm(w, "a")).toBe(false);
});

test("index write dropped: the write succeeds unlisted, and the retry timer lists it with no client", async () => {
  const w = await world("f-put-drop");
  inject("shard.put", "drop");
  const made = await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"));
  // fault: committed and readable, honestly reported as not listed, and in fact not listed
  expect([made.status, header(made, "x-indexed")]).toEqual([201, "false"]);
  expect((await get(w.token, `${w.namespace}/issues/a`)).status).toBe(200);
  expect(await listed(w)).toEqual([]);
  // the fault persists: the timer fires, the put fails again, and the timer is armed again
  expect(await alarm(w, "a")).toBe(true);
  await settle();
  expect(await listed(w)).toEqual([]);
  // recovery: the next firing gets through
  heal();
  expect(await alarm(w, "a")).toBe(true);
  await settle();
  expect(await listed(w)).toEqual(["a"]);
  expect(await alarm(w, "a")).toBe(false);
});

// README "Listing": a row that reaches its shard late carries the `updated_at` of its write, not of its arrival. So a
// client that starts each sync at the last `updated_at` it saw can pass a row that was not there yet, for good.
// Starting an overlap earlier, and dropping the (key, revision) pairs it holds already, does not.
test("a sync from the last updated_at seen misses a row its shard got late, and a sync that overlaps gets it", async () => {
  const w = await world("f-late-row");
  const page = object({ items: array(object({ key: str, updated_at: str })) });
  const sync = async (since: number): Promise<readonly Readonly<{ key: string; updated_at: string }>[]> =>
    getOr(map(read(await get(w.token, `${w.namespace}/issues?state=all&sort=updated&direction=asc&per_page=100&since=${new Date(since).toISOString()}`), page), (b) => b.items), []);
  inject("shard.put", "drop");
  await send(w.token, "PUT", `${w.namespace}/issues/late`, { title: "late" }, idem("late"));
  heal();
  await new Promise((done) => setTimeout(done, 5));
  await send(w.token, "PUT", `${w.namespace}/issues/prompt`, { title: "prompt" }, idem("prompt"));
  // The first sync sees the later write and not the earlier one; its cursor is now past the row that is missing.
  const first = await sync(0);
  const cursor = Date.parse(getOr(map(option(first.at(-1)), (row) => row.updated_at), ""));
  expect(first.map((row) => row.key)).toEqual(["prompt"]);
  await alarm(w, "late");
  await settle();
  expect((await sync(0)).map((row) => row.key)).toEqual(["late", "prompt"]);
  expect((await sync(cursor)).map((row) => row.key)).toEqual(["prompt"]);
  expect((await sync(cursor - 60_000)).map((row) => row.key)).toEqual(["late", "prompt"]);
});

test("the issue's object is evicted with its index write unconfirmed: the timer is durable and still lists it", async () => {
  const w = await world("f-evict");
  inject("shard.put", "drop");
  const made = await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"));
  expect(header(made, "x-indexed")).toBe("false");
  heal();
  // everything the object held in memory is gone; what it stored, and its timer, are not
  await evictDurableObject(await stubOf(w, "a"));
  expect(await listed(w)).toEqual([]);
  expect(await alarm(w, "a")).toBe(true);
  await settle();
  expect(await listed(w)).toEqual(["a"]);
});

test("index answer lost: the row is listed although the issue could not know, and the timer settles it", async () => {
  const w = await world("f-put-lost");
  inject("shard.put", "lose_reply");
  const made = await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"));
  expect([made.status, header(made, "x-indexed")]).toEqual([201, "false"]);
  expect(await listed(w)).toEqual(["a"]);
  heal();
  // recovery: the retry is answered "already have it", which the issue takes as confirmed
  expect(await alarm(w, "a")).toBe(true);
  await settle();
  expect(await alarm(w, "a")).toBe(false);
  expect(header(await send(w.token, "PATCH", `${w.namespace}/issues/a`, { title: "b" }, idem("p")), "x-indexed")).toBe("true");
});

test("a body-only edit that cannot reach the index is retried like any other change", async () => {
  const w = await world("f-body");
  await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"));
  inject("shard.put", "drop");
  const edited = await send(w.token, "PATCH", `${w.namespace}/issues/a`, { body: "new" }, idem("p"));
  expect([edited.status, header(edited, "x-indexed")]).toEqual([200, "false"]);
  heal();
  expect(await alarm(w, "a")).toBe(true);
  await settle();
  const revision = object({ items: array(object({ revision: (u) => (Number.isInteger(u) ? { t: "some", value: Number(u) } : { t: "none" }) })) });
  expect(getOr(map(read(await get(w.token, `${w.namespace}/issues?state=all`), revision), (b) => b.items.map((i) => i.revision)), [])).toEqual([2]);
});

test("issue unreachable: 503 and nothing happened; the same key then creates it", async () => {
  const w = await world("f-entity-drop");
  inject("entity", "drop");
  const failed = await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"));
  // a 503 says when to come back
  expect([failed.status, errorCode(failed), header(failed, "retry-after")]).toEqual([503, "unavailable", "1"]);
  heal();
  expect((await get(w.token, `${w.namespace}/issues/a`)).status).toBe(404);
  expect((await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"))).status).toBe(201);
});

test("issue's answer lost: 503 although it happened; the same key returns it, once", async () => {
  const w = await world("f-entity-lost");
  inject("entity", "lose_reply");
  const failed = await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"));
  expect(failed.status).toBe(503);
  heal();
  const retried = await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"));
  expect([retried.status, header(retried, "etag")]).toEqual([200, '"1"']);
  // the same for a patch: applied once, however many times it is sent
  inject("entity", "lose_reply");
  expect((await send(w.token, "PATCH", `${w.namespace}/issues/a`, { title: "b" }, idem("p"))).status).toBe(503);
  heal();
  const patched = await send(w.token, "PATCH", `${w.namespace}/issues/a`, { title: "b" }, idem("p"));
  expect([patched.status, header(patched, "etag")]).toEqual([200, '"2"']);
  // and for a comment
  inject("entity", "lose_reply");
  expect((await send(w.token, "POST", `${w.namespace}/issues/a/comments`, { body: "c" }, idem("c"))).status).toBe(503);
  heal();
  expect((await send(w.token, "POST", `${w.namespace}/issues/a/comments`, { body: "c" }, idem("c"))).status).toBe(200);
  expect(getOr(map(read(await get(w.token, `${w.namespace}/issues/a/comments`), object({ items: array(object({ body: str })) })), (b) => b.items.length), 0)).toBe(1);
});

test("a shard unreadable: the list is refused whole, never partial", async () => {
  const w = await world("f-read");
  await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"));
  inject("shard.read", "drop");
  const refused = await get(w.token, `${w.namespace}/issues?state=all`);
  expect([refused.status, errorCode(refused)]).toEqual([503, "unavailable"]);
  heal();
  await send(w.token, "PATCH", `${w.namespace}/issues/a`, { title: "b" }, idem("p"));
  expect(await listed(w)).toEqual(["a"]);
});

test("config unreadable: an unknown namespace takes no writes and an unknown account is refused (fail closed)", async () => {
  const w = await world("f-config");
  const stranger = await mint("f-config-stranger");
  inject("config", "drop");
  // a namespace this isolate has never read: its state is unknown, so the write is refused, not guessed
  const unknown = await send(w.token, "PUT", "/v1/namespaces/f-config-never/issues/a", { title: "a" }, idem("a"));
  expect([unknown.status, errorCode(unknown)]).toEqual([503, "unavailable"]);
  // an account whose revocations were never read: the token cannot be checked, so it is refused
  const denied = await get(stranger, "/v1/namespaces/x");
  expect([denied.status, errorCode(denied)]).toEqual([503, "unavailable"]);
  // a namespace read moments ago keeps working from memory
  expect((await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"))).status).toBe(201);
  heal();
  expect((await get(stranger, "/v1/namespaces/x")).status).toBe(404);
});

test("event stream down: writes are unaffected", async () => {
  const w = await world("f-stream");
  inject("stream.send", "drop");
  const made = await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"));
  expect([made.status, header(made, "x-indexed")]).toEqual([201, "true"]);
  expect(await listed(w)).toEqual(["a"]);
});

// ---- telemetry: trouble must be findable -------------------------------------------------------------

const logged = (): (() => readonly string[]) => {
  const spy = vi.spyOn(console, "log").mockImplementation(() => none);
  return () => spy.mock.calls.map((c) => String(c[0]));
};

test("an unanswered call is reported with its site, how it failed and how long it took; an answered one is not", async () => {
  const w = await world("f-telemetry");
  const quiet = logged();
  await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"));
  expect(quiet().filter((l) => l.includes('"rpc.unanswered"'))).toEqual([]);
  // every write records what the gateway believed about the namespace, and where that came from
  expect(quiet().some((l) => l.includes('"span":"gate"') && l.includes('"gate.namespace":"active"') && l.includes('"gate.source"'))).toBe(true);
  expect(quiet().some((l) => l.includes('"span":"revocations"') && l.includes('"revocations.source"'))).toBe(true);
  heal();
  const loud = logged();
  inject("entity", "drop");
  await send(w.token, "PUT", `${w.namespace}/issues/b`, { title: "b" }, idem("b"));
  expect(loud().some((l) => l.includes('"rpc.unanswered"') && l.includes('"site":"entity"') && l.includes('"outcome":"error"') && l.includes('"took_ms"'))).toBe(true);
});

// ---- the pool record under concurrent change ---------------------------------------------------------

test("a seal that lands while a growth step waits on its shards is not overwritten when that step resumes", async () => {
  const pool = "ns_aaaaaaaaaaaaaaaaaaaaaaaaaa";
  const record = exports.PoolDO.getByName(pool);
  const gate = Promise.withResolvers<boolean>();
  const count = { n: 0 };
  vi.spyOn(door, "pass").mockImplementation((at, work) => {
    count.n += at === "shard.pool" ? 1 : 0;
    // the growth step's four announcements wait; everything after them goes straight through
    return at === "shard.pool" && count.n <= 4 ? gate.promise.then(work) : pass(at, work);
  });
  const growing = record.grow({ seen_version: 0 });
  await settle();
  const sealed = await record.seal({ shard: `${pool}/0` });
  expect(sealed.record.writable.includes(`${pool}/0`)).toBe(false);
  gate.resolve(true);
  await growing;
  heal();
  const after = await record.getPool();
  expect([after.record.writable.includes(`${pool}/0`), after.record.version >= sealed.record.version, after.record.listable.length]).toEqual([false, true, 4]);
});

test("an issue that is slow to answer is asked once more: the write happens once, is answered, and the hedge is reported", async () => {
  const w = await world("f-hedge");
  const quiet = logged();
  const count = { n: 0 };
  // the first call to the issue does its work and never answers
  vi.spyOn(door, "pass").mockImplementation((at, work) => {
    count.n += at === "entity" ? 1 : 0;
    return at === "entity" && count.n === 1 ? work().then(() => new Promise<never>(() => none)) : pass(at, work);
  });
  const created = await send(w.token, "POST", `${w.namespace}/issues/a/comments`, { body: "once" });
  const lines = quiet().filter((l) => l.includes('"rpc.hedged"'));
  heal();
  const made = await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"));
  vi.spyOn(door, "pass").mockImplementation((at, work) => {
    count.n += at === "entity" ? 1 : 0;
    return at === "entity" && count.n === 3 ? work().then(() => new Promise<never>(() => none)) : pass(at, work);
  });
  const comment = await send(w.token, "POST", `${w.namespace}/issues/a/comments`, { body: "once" });
  const hedges = quiet().filter((l) => l.includes('"rpc.hedged"'));
  heal();
  const comments = await get(w.token, `${w.namespace}/issues/a/comments`);
  // 201: the second call found the write already made, by the first send of its own request (the next test).
  expect([created.status, lines.length, made.status, comment.status, count.n]).toEqual([404, 1, 201, 201, 4]);
  expect(hedges.some((l) => l.includes('"outcome":"second"') && l.includes('"site":"entity"'))).toBe(true);
  expect(getOr(map(read(comments, object({ items: array(object({ body: str })) })), (b) => b.items.length), -1)).toBe(1);
});

// The nth call to an issue or namespace object from now on meets `fate` instead of being answered; every other
// call goes through. What it returns counts those calls, and `stop` ends it (and leaves the log's spy alone).
const nth = (n: number, fate: (work: () => Promise<unknown>) => Promise<never>): { n: number; stop: () => void } => {
  const count = { n: 0, stop: (): void => void 0 };
  const spy = vi.spyOn(door, "pass").mockImplementation((at, work) => {
    count.n += at === "entity" ? 1 : 0;
    return at === "entity" && count.n === n ? fate(work) : pass(at, work);
  });
  count.stop = (): void => spy.mockRestore();
  return count;
};
const never = (): Promise<never> => new Promise<never>(() => none);

test("a create or a comment answered by its own second send says 201, the client's own retry of it says 200, and the own replay is counted (issue #32)", async () => {
  const w = await world("f-own-replay");
  const quiet = logged();
  // the first send does its work and never answers: the second finds the work done, by its own request
  const first = nth(1, (work) => work().then(never));
  const created = await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"));
  first.stop();
  const again = await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"));
  const second = nth(1, (work) => work().then(never));
  const comment = await send(w.token, "POST", `${w.namespace}/issues/a/comments`, { body: "once" }, idem("c"));
  second.stop();
  const repeated = await send(w.token, "POST", `${w.namespace}/issues/a/comments`, { body: "once" }, idem("c"));
  expect([created.status, header(created, "x-indexed"), again.status, comment.status, header(comment, "x-indexed"), repeated.status]).toEqual([201, "true", 200, 201, "true", 200]);
  const counted = (span: string): number => quiet().filter((l) => l.includes(`"span":"${span}"`) && l.includes('"write.own_replay":true')).length;
  expect([counted("gateway"), counted("object")]).toEqual([2, 2]);
});

test("a send that fails with a retryable error is sent once more after a backoff, for a read and for a create whose reply was lost; an overloaded object is not sent to again (issue #33)", async () => {
  const w = await world("f-retry");
  await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"));
  const quiet = logged();
  const transient = (): Promise<never> => Promise.reject(injectedError({ retryable: true, overloaded: false }));
  const reading = nth(1, transient);
  const got = await get(w.token, `${w.namespace}/issues/a`);
  reading.stop();
  // the create is made by the first send, whose reply is lost: the retry finds it made, and it is still this request's create
  const write = nth(1, (work) => work().then(transient));
  const made = await send(w.token, "PUT", `${w.namespace}/issues/b`, { title: "b" }, idem("b"));
  write.stop();
  const overloaded = nth(1, () => Promise.reject(injectedError({ retryable: true, overloaded: true })));
  const refused = await get(w.token, `${w.namespace}/issues/a`);
  overloaded.stop();
  const retried = quiet().filter((l) => l.includes('"span":"rpc.retried"'));
  expect([got.status, reading.n, made.status, write.n, refused.status, overloaded.n]).toEqual([200, 2, 201, 2, 503, 1]);
  const SAID = ['"site":"entity"', '"attempts":2', '"answered_by":2', '"attempt.1.outcome":"transient"', '"attempt.2.outcome":"answered"', '"outcome":"answered"'];
  expect(retried.map((l) => SAID.every((field) => l.includes(field)))).toEqual([true, true]);
  // on the request's wide event: the two that were retried, and not the one that met an overloaded object
  expect(quiet().filter((l) => l.includes('"span":"gateway"') && l.includes('"retry.entity.count":1')).length).toBe(2);
  expect(await listed(w)).toEqual(["b", "a"]); // made once, listed once
});

test("a shard that is slow to answer a read is asked once more: the list is whole, and the hedge is reported", async () => {
  const w = await world("f-read-hedge");
  await send(w.token, "PUT", `${w.namespace}/issues/a`, { title: "a" }, idem("a"));
  const quiet = logged();
  const count = { n: 0 };
  // the first read of a shard never answers
  vi.spyOn(door, "pass").mockImplementation((at, work) => {
    count.n += at === "shard.read" ? 1 : 0;
    return at === "shard.read" && count.n === 1 ? new Promise<never>(() => none) : pass(at, work);
  });
  expect(await listed(w)).toEqual(["a"]);
  expect(quiet().some((l) => l.includes('"rpc.hedged"') && l.includes('"site":"shard.read"') && l.includes('"outcome":"second"'))).toBe(true);
});
