// An isolate's own copies of the config records (src/entry/config.ts): refreshed behind the answer, and never
// replaced by an older answer.
// Same door as flags.test.ts, and the same kind of clock. vitest has no Workers Cache, so a read of a record
// reaches the entrypoint behind the cache and the object behind that: an old answer is made here by holding
// a real one back at the door.
import { exports } from "cloudflare:workers";
import { afterEach, expect, test, vi } from "vitest";
import { bool, int, json, object, str } from "../../src/core/decode.ts";
import * as names from "../../src/core/names.ts";
import { andThen, getOr, map, none, option, some } from "../../src/core/option.ts";
import { door } from "../../src/rpc.ts";
import { accountId, errorCode, get, header, mint, read, send } from "../support/client.ts";

const real = Date.now.bind(Date);
const clock = { ahead_ms: 0 };
Date.now = (): number => real() + clock.ahead_ms;
// Past LIMITS.refresh_after_ms (1 s) and well inside LIMITS.trust_ms (25 s): a copy that is still trusted, and
// is read again behind the answer. The clock only ever moves forward.
const age = (): void => {
  clock.ahead_ms += 2_000;
};
const pass = door.pass;
afterEach(() => {
  vi.restoreAllMocks();
});
const settle = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
// Every read of a config record is made at once, and its answer is handed over `ms` later.
const late = (ms: number): void => {
  vi.spyOn(door, "pass").mockImplementation((at, work) => (at === "config" ? work().then((answer) => settle(ms).then(() => answer)) : pass(at, work)));
};

// A read-only token minted from `root`, with the id it is revoked by.
const minted = async (root: string): Promise<Readonly<{ token: string; token_id: string }>> =>
  getOr(read(await send(root, "POST", "/v1/tokens", { scope: "*", actions: ["read"], ttl_seconds: 60 }), object({ token: str, token_id: str })), { token: "", token_id: "" });
const NAMESPACES = "/v1/namespaces";

test("a read of the revocation record that began before a revoke and lands after it does not bring the token back", async () => {
  const root = await mint("config-faults-late");
  const child = await minted(root);
  expect((await get(child.token, NAMESPACES)).status).toBe(200); // the isolate now holds the account's record
  age();
  late(300);
  expect((await get(root, NAMESPACES)).status).toBe(200); // answered by the copy; the read behind it is made now and lands in 300 ms
  await settle(50);
  expect((await send(root, "POST", "/v1/tokens/revoke", { token_id: child.token_id })).status).toBe(200);
  expect(errorCode(await get(child.token, NAMESPACES))).toBe("token_revoked");
  await settle(400); // the answer from before the revoke has landed
  expect(errorCode(await get(child.token, NAMESPACES))).toBe("token_revoked");
});

// The `revocations.source` of the last request: where the record it was checked against came from.
const sourced = (lines: readonly string[]): string =>
  getOr(map(andThen(andThen(option(lines.findLast((l) => l.includes('"span":"revocations"'))), json), object({ "revocations.source": str })), (line) => line["revocations.source"]), "no such line");

test("refresh behind the answer: a copy past the refresh age and inside the trust window answers without waiting, and the isolate's copy is newer afterwards", async () => {
  const root = await mint("config-faults-behind");
  const child = await minted(root);
  expect((await get(child.token, NAMESPACES)).status).toBe(200); // the isolate now holds the account's record
  // Revoked at the account's object itself, as by another isolate: this one is not told, and holds the old record.
  const account = exports.AccountDO.getByName(getOr(map(names.accountId(await accountId("config-faults-behind")), names.accountName), ""));
  expect((await account.revoke({ t: "token", token_id: child.token_id, expires_at: Math.floor(real() / 1000) + 3_600 })).revoked).toEqual([child.token_id]);
  age();
  const spy = vi.spyOn(console, "log").mockImplementation(() => none);
  const lines = (): readonly string[] => spy.mock.calls.map((c) => String(c[0]));
  late(300);
  const answered = await get(child.token, NAMESPACES);
  // decided by the copy held, which does not have the revocation yet: a request that had waited for the read
  // behind it would have been refused (that read carries the revocation), so 200 is the proof it did not wait
  expect([answered.status, sourced(lines())]).toEqual([200, "memory"]);
  await settle(450);
  // the clock has not moved: the copy is newer because it was read again, not because it ran out
  expect([errorCode(await get(child.token, NAMESPACES)), sourced(lines())]).toEqual(["token_revoked", "memory"]);
});

// The `source` on the last line of one kind ("gate": a write's view of its namespace; "locate": where a request found it).
const sourceOn = ({ span, lines }: Readonly<{ span: "gate" | "locate"; lines: readonly string[] }>): string =>
  getOr(map(andThen(andThen(option(lines.findLast((l) => l.includes(`"span":"${span}"`))), json), object({ [`${span}.source`]: str })), (line) => String(line[`${span}.source`])), "no such line");

test("an isolate decides by its copy of a namespace record for LIMITS.trust_ms, as for a revocation record, and by a namespace remembered as missing for MEMO_MS only", async () => {
  const root = await mint("config-faults-namespace");
  expect((await send(root, "PUT", "/v1/namespaces/held", {}, { "idempotency-key": "held" })).status).toBe(201); // the isolate now holds the record
  // Archived at the namespace's object itself, as by another isolate: this one is not told.
  const held = exports.NamespaceDO.getByName(getOr(andThen(names.accountId(await accountId("config-faults-namespace")), (a) => map(names.namespace("held"), (n) => names.namespaceName(a, n))), ""));
  expect((await held.patch({ op: "archive", hash: "archive", if_revision: none, archived: some(true), shards: [] })).outcome).toBe("ok");
  const spy = vi.spyOn(console, "log").mockImplementation(() => none);
  const lines = (): readonly string[] => spy.mock.calls.map((c) => String(c[0]));
  const create = (key: string) => send(root, "PUT", `/v1/namespaces/held/issues/${key}`, { title: key }, { "idempotency-key": key });
  // 6 s on: past the old 5 s and inside the 25. Decided by the copy held, and read again behind the answer.
  clock.ahead_ms += 6_000;
  late(300);
  expect([(await create("a")).status, sourceOn({ span: "gate", lines: lines() })]).toEqual([201, "memory"]);
  await settle(450);
  expect([errorCode(await create("b")), sourceOn({ span: "gate", lines: lines() })]).toEqual(["archived", "memory"]);
  vi.restoreAllMocks();
  const again = vi.spyOn(console, "log").mockImplementation(() => none);
  const located = async (): Promise<readonly [number, string]> => [(await get(root, "/v1/namespaces/never/issues/a")).status, sourceOn({ span: "locate", lines: again.mock.calls.map((c) => String(c[0])) })];
  // A namespace that does not exist: remembered for 5 s, so that one just created elsewhere is not refused for 25.
  expect(await located()).toEqual([404, "config"]);
  age();
  expect(await located()).toEqual([404, "memory"]);
  clock.ahead_ms += 6_000;
  expect(await located()).toEqual([404, "config"]);
});

// ---- a read started ahead of the revocation check (src/entry/gateway.ts `authenticated`) -------------------
// An account with one issue, in an isolate that holds no copy of its revocation record recent enough to decide
// by (the clock is past LIMITS.trust_ms), and config reads that take 300 ms. `order`: what happened when. A read
// finds its namespace in the isolate's memory at any age, so the one config read it makes is the revocation record's.
const AHEAD_ISSUE = "/v1/namespaces/n/issues/a";
type Idle = Readonly<{ root: string; child: Readonly<{ token: string; token_id: string }>; order: string[] }>;
const idle = async (account: string): Promise<Idle> => {
  const root = await mint(account);
  const child = await minted(root);
  expect((await send(root, "PUT", "/v1/namespaces/n", {}, { "idempotency-key": "n" })).status).toBe(201);
  expect((await send(root, "PUT", AHEAD_ISSUE, { title: "secret" }, { "idempotency-key": "a" })).status).toBe(201);
  clock.ahead_ms += 31_000;
  const order: string[] = [];
  vi.spyOn(door, "pass").mockImplementation((at, work) => {
    order.push(...(at === "entity" ? ["entity started"] : []));
    return at === "config" ? work().then((answer) => settle(300).then(() => (order.push("config answered"), answer))) : pass(at, work);
  });
  return { root, child, order };
};

test("read ahead: with no trusted copy of the revocation record, an issue read is started before the record answers, and released once it has", async () => {
  const { root, order } = await idle("config-faults-ahead");
  const spy = vi.spyOn(console, "log").mockImplementation(() => none);
  const got = await get(root, AHEAD_ISSUE);
  expect([got.status, read(got, object({ title: str })), order]).toEqual([200, some({ title: "secret" }), ["entity started", "config answered"]]);
  expect(spy.mock.calls.map((c) => String(c[0])).findLast((l) => l.includes('"span":"gateway"'))).toContain('"read.ahead":true');
});

test("read ahead, token revoked: 401 token_revoked exactly as when nothing was started, nothing of the issue, and the discarded read is on the ledger", async () => {
  const { child, order } = await idle("config-faults-discarded");
  const account = exports.AccountDO.getByName(getOr(map(names.accountId(await accountId("config-faults-discarded")), names.accountName), ""));
  expect((await account.revoke({ t: "token", token_id: child.token_id, expires_at: Math.floor(real() / 1000) + 3_600 })).revoked).toEqual([child.token_id]);
  const spy = vi.spyOn(console, "log").mockImplementation(() => none);
  const refused = await get(child.token, AHEAD_ISSUE);
  expect([refused.status, errorCode(refused), header(refused, "etag"), header(refused, "x-touched"), order]).toEqual([401, "token_revoked", "", "[]", ["entity started", "config answered"]]);
  // The isolate now holds the record, so the same token's next read is refused before anything is started: the same response.
  const again = await get(child.token, AHEAD_ISSUE);
  const same = (got: typeof again) => [got.status, got.body, [...got.headers].filter(([name]) => name !== "x-request-id")]; // each request has its own
  expect(same(again)).toEqual(same(refused));
  expect(order).toEqual(["entity started", "config answered"]);
  await settle(50);
  const lines = spy.mock.calls.map((c) => String(c[0]));
  // One event each. The first says what the discarded read touched and cost; the second touched nothing.
  expect(lines.filter((l) => l.includes('"span":"gateway"')).length).toBe(2);
  expect(andThen(andThen(option(lines.find((l) => l.includes('"read.discarded":true'))), json), object({ status: int, "read.ahead": bool, "touch.issue": int, "cost.issue.requests": int }))).toEqual(some({ status: 401, "read.ahead": true, "touch.issue": 1, "cost.issue.requests": 1 }));
  expect(lines.findLast((l) => l.includes('"span":"gateway"'))).not.toContain('"read.');
});

test("read ahead is for reads: a write in the same situation does not call the issue until the revocation record has answered", async () => {
  const { root, order } = await idle("config-faults-write-waits");
  expect((await send(root, "PATCH", AHEAD_ISSUE, { title: "changed" })).status).toBe(200);
  // two config reads at once, the revocation record and the namespace record (a write's gate), then the issue
  expect(order).toEqual(["config answered", "config answered", "entity started"]);
});
