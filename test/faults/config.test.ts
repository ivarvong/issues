// An isolate's own copies of the config records (src/entry/config.ts): refreshed behind the answer, and never
// replaced by an older answer.
// Same door as flags.test.ts, and the same kind of clock. vitest has no Workers Cache, so a read of a record
// reaches the entrypoint behind the cache and the object behind that: an old answer is made here by holding
// a real one back at the door.
import { exports } from "cloudflare:workers";
import { afterEach, expect, test, vi } from "vitest";
import { json, object, str } from "../../src/core/decode.ts";
import * as names from "../../src/core/names.ts";
import { andThen, getOr, map, none, option, some } from "../../src/core/option.ts";
import { door } from "../../src/rpc.ts";
import { errorCode, get, mint, read, send } from "../support/client.ts";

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
  const account = exports.AccountConfigDO.getByName(getOr(map(names.account("config-faults-behind"), names.accountName), ""));
  expect((await account.revoke({ t: "token", token_id: child.token_id, expires_at: Math.floor(real() / 1000) + 3_600 })).revoked).toEqual([child.token_id]);
  age();
  const spy = vi.spyOn(console, "log").mockImplementation(() => none);
  const lines = (): readonly string[] => spy.mock.calls.map((c) => String(c[0]));
  late(300);
  const started = real();
  const answered = await get(child.token, NAMESPACES);
  // decided by the copy held, which does not have the revocation yet, well before the read behind it lands
  expect([answered.status, sourced(lines()), real() - started < 250]).toEqual([200, "memory", true]);
  await settle(450);
  // the clock has not moved: the copy is newer because it was read again, not because it ran out
  expect([errorCode(await get(child.token, NAMESPACES)), sourced(lines())]).toEqual(["token_revoked", "memory"]);
});

// The `source` on the last line of one kind ("gate": a write's view of its namespace; "locate": where a request found it).
const sourceOn = (span: "gate" | "locate", lines: readonly string[]): string =>
  getOr(map(andThen(andThen(option(lines.findLast((l) => l.includes(`"span":"${span}"`))), json), object({ [`${span}.source`]: str })), (line) => String(line[`${span}.source`])), "no such line");

test("an isolate decides by its copy of a namespace record for LIMITS.trust_ms, as for a revocation record, and by a namespace remembered as missing for MEMO_MS only", async () => {
  const root = await mint("config-faults-namespace");
  expect((await send(root, "PUT", "/v1/namespaces/held", {}, { "idempotency-key": "held" })).status).toBe(201); // the isolate now holds the record
  // Archived at the namespace's object itself, as by another isolate: this one is not told.
  const held = exports.NamespaceDO.getByName(getOr(andThen(names.account("config-faults-namespace"), (a) => map(names.namespace("held"), (n) => names.namespaceName(a, n))), ""));
  expect((await held.patch({ op: "archive", hash: "archive", if_revision: none, archived: some(true), shards: [] })).outcome).toBe("ok");
  const spy = vi.spyOn(console, "log").mockImplementation(() => none);
  const lines = (): readonly string[] => spy.mock.calls.map((c) => String(c[0]));
  const create = (key: string) => send(root, "PUT", `/v1/namespaces/held/issues/${key}`, { title: key }, { "idempotency-key": key });
  // 6 s on: past the old 5 s and inside the 25. Decided by the copy held, and read again behind the answer.
  clock.ahead_ms += 6_000;
  late(300);
  expect([(await create("a")).status, sourceOn("gate", lines())]).toEqual([201, "memory"]);
  await settle(450);
  expect([errorCode(await create("b")), sourceOn("gate", lines())]).toEqual(["archived", "memory"]);
  vi.restoreAllMocks();
  const again = vi.spyOn(console, "log").mockImplementation(() => none);
  const located = async (): Promise<readonly [number, string]> => [(await get(root, "/v1/namespaces/never/issues/a")).status, sourceOn("locate", again.mock.calls.map((c) => String(c[0])))];
  // A namespace that does not exist: remembered for 5 s, so that one just created elsewhere is not refused for 25.
  expect(await located()).toEqual([404, "config"]);
  age();
  expect(await located()).toEqual([404, "memory"]);
  clock.ahead_ms += 6_000;
  expect(await located()).toEqual([404, "config"]);
});
