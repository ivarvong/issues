// Fault injection in production (docs/chaos.md): the operator's endpoints, what a rule injects and for whom,
// and the ways it stops: at its end time, when the record that carries it cannot be read, at the kill switch,
// and with the deploy's own setting. The faults here are injected by RULES, through the same code a deploy
// runs; the door is only used to break the flag replicas themselves.
//
// The clock: an isolate acts on the fault rules it read at most LIMITS.trust_ms (25 s) ago. `ahead()` moves
// this file's clock. The clock only ever moves forward.
import { env, exports } from "cloudflare:workers";
import { afterEach, expect, test, vi } from "vitest";
import { anything, array, int, json, object, record, str } from "../../src/core/decode.ts";
import { andThen, getOr, lookup, map, none, option } from "../../src/core/option.ts";
import type { Site } from "../../src/rpc.ts";
import { door } from "../../src/rpc.ts";
import { call, errorCode, get, header, idem, mint, read, send } from "../support/client.ts";
import type { Got } from "../support/client.ts";
import { TEST_MAGIC_TOKEN } from "../support/fixtures.ts";

const real = Date.now.bind(Date);
const clock = { ahead_ms: 0 };
Date.now = (): number => real() + clock.ahead_ms;
const ahead = (seconds: number): void => {
  clock.ahead_ms += seconds * 1_000;
};
const pass = door.pass;
const drop = (sites: readonly Site[]): void => {
  vi.spyOn(door, "pass").mockImplementation((at, work) => (sites.includes(at) ? Promise.reject(new Error("injected: dropped")) : pass(at, work)));
};
const logged = (): (() => readonly string[]) => {
  const spy = vi.spyOn(console, "log").mockImplementation(() => none);
  return () => spy.mock.calls.map((c) => String(c[0]));
};
afterEach(() => {
  vi.restoreAllMocks();
  Reflect.set(env, "FAULT_INJECTION", "");
});
const settle = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const REPLICA_SITES: readonly Site[] = ["flags.replica.0", "flags.replica.1", "flags.replica.2"];

// ---- the operator's side ------------------------------------------------------------------------------
type Shown = Readonly<{ version: number; ids: readonly string[]; injection: string }>;
const NOT_SHOWN: Shown = { version: -1, ids: [], injection: "" };
const shown = (got: Got): Shown => getOr(map(read(got, object({ version: int, faults: array(object({ id: str })), injection: str })), (b) => ({ version: b.version, ids: b.faults.map((f) => f.id), injection: b.injection })), NOT_SHOWN);
const faults = async (): Promise<Shown> => shown(await get(TEST_MAGIC_TOKEN, "/v1/faults"));
const putFaults = async (rules: readonly unknown[]): Promise<Got> => send(TEST_MAGIC_TOKEN, "PUT", "/v1/faults", { faults: rules }, { "if-match": `"${(await faults()).version}"` });
const kill = (): Promise<Got> => call(TEST_MAGIC_TOKEN, "DELETE", "/v1/faults", none, {});
type Rule = Readonly<{ id: string; fault: unknown; where: unknown; accounts: readonly string[]; seconds: number; widened: boolean }>;
const rule = ({ id, fault, where, accounts, seconds, widened }: Rule): unknown => ({ id, fault, where, target: { accounts, percentage: 100 }, widened, expires_at: new Date(Date.now() + seconds * 1_000).toISOString(), note_code: "verification" });
const STALL = { t: "stall" };
const FIRST_READ = { side: "client", site: "entity", attempt: 1 };

// ---- the customer's side ------------------------------------------------------------------------------
// An account with a namespace `main` and an issue `one` in it.
const account = async (name: string): Promise<string> => {
  const token = await mint(name);
  await call(token, "PUT", "/v1/namespaces/main", none, idem("main"));
  await send(token, "PUT", "/v1/namespaces/main/issues/one", { title: "one" }, idem("one"));
  return token;
};
const ISSUE = "/v1/namespaces/main/issues/one";
// What one request says of faults: its status, the rules its answer names, and its wide event's fields.
const fields = (lines: readonly string[], found: (line: string) => boolean): Readonly<Record<string, unknown>> => getOr(andThen(andThen(option(lines.findLast(found)), json), record(anything)), {});
const told = (lines: readonly string[], found: (line: string) => boolean, names: readonly string[]): readonly unknown[] => names.map((name) => getOr(lookup(fields(lines, found), name), "-"));
const gateway = (line: string): boolean => line.includes('"span":"gateway"');
const WIDE = ["fault.armed", "fault.count", "fault.rules"];
const asked = async (token: string, headers: Readonly<Record<string, string>> = {}): Promise<readonly unknown[]> => {
  const lines = logged();
  const got = await get(token, ISSUE, headers);
  const said = [got.status, header(got, "x-fault-armed"), ...told(lines(), gateway, WIDE)];
  vi.restoreAllMocks();
  return said;
};
const CLEAN = [200, "", "-", "-", "-"];

test("the operator's endpoints: read, replace on the version read, and clear; only an operator, only rules that pass, and a flags write leaves them be", async () => {
  const customer = await mint("chaos-operator");
  const before = await faults();
  expect([before.ids, before.injection]).toEqual([[], "by_rule"]);
  const stall = rule({ id: "stall", fault: STALL, where: FIRST_READ, accounts: ["internal-chaos"], seconds: 600, widened: false });
  const refused = await Promise.all([
    get(customer, "/v1/faults"),
    send(customer, "PUT", "/v1/faults", { faults: [stall] }, { "if-match": `"${before.version}"` }),
    call(customer, "DELETE", "/v1/faults", none, {}),
    send(TEST_MAGIC_TOKEN, "PUT", "/v1/faults", { faults: [stall] }), // no version
    send(TEST_MAGIC_TOKEN, "PUT", "/v1/faults", { faults: [stall] }, { "if-match": `"${before.version + 7}"` }),
    putFaults([rule({ id: "wide", fault: STALL, where: FIRST_READ, accounts: ["acme"], seconds: 600, widened: false })]), // a customer, not widened
    putFaults([rule({ id: "long", fault: STALL, where: FIRST_READ, accounts: ["internal-chaos"], seconds: 3_700, widened: false })]),
    putFaults([{ id: "bare" }]),
  ]);
  expect(refused.map((got) => [got.status, errorCode(got)])).toEqual([
    [403, "forbidden"],
    [403, "forbidden"],
    [403, "forbidden"],
    [400, "invalid_request"],
    [412, "precondition_failed"],
    [400, "invalid_request"],
    [400, "invalid_request"],
    [400, "invalid_request"],
  ]);
  expect(await faults()).toEqual(before);
  const written = await putFaults([stall]);
  expect([written.status, shown(written), header(written, "etag")]).toEqual([200, { version: before.version + 1, ids: ["stall"], injection: "by_rule" }, `"${before.version + 1}"`]);
  // the flags and the fault rules are two sections of one versioned record: a write of one carries the other
  const flags = await send(TEST_MAGIC_TOKEN, "PUT", "/v1/flags", { flags: { index_await_put: { percentage: 100 } } }, { "if-match": `"${before.version + 1}"` });
  expect([flags.status, await faults()]).toEqual([200, { version: before.version + 2, ids: ["stall"], injection: "by_rule" }]);
  // the kill switch: no version, no body, and sent again it finds nothing to do
  const [killed, again] = [await kill(), await kill()];
  expect([killed.status, shown(killed), again.status, shown(again)]).toEqual([200, { version: before.version + 3, ids: [], injection: "by_rule" }, 200, { version: before.version + 3, ids: [], injection: "by_rule" }]);
  expect(getOr(map(read(await get(TEST_MAGIC_TOKEN, "/v1/flags"), object({ flags: anything })), (b) => b.flags), {})).toMatchObject({ index_await_put: { percentage: 100 } });
}, 20_000);

test("a rule injects into the requests it is aimed at and no other, says so on the call and the request, and injects nothing once it has expired", async () => {
  const [chaos, other, customer] = [await account("internal-chaos"), await account("internal-other"), await account("chaos-customer")];
  const written = await putFaults([
    rule({ id: "short", fault: STALL, where: FIRST_READ, accounts: ["internal-chaos"], seconds: 40, widened: false }),
    rule({ id: "long", fault: { t: "delay", ms: 20 }, where: { side: "client", site: "entity" }, accounts: ["internal-other"], seconds: 3_000, widened: false }),
  ]);
  expect(written.status).toBe(200);
  // the first send to the issue's object never answers: the read's hedge answers it
  const lines = logged();
  const started = real();
  const got = await get(chaos, ISSUE);
  const took_ms = real() - started;
  const injected = (line: string): boolean => line.includes('"span":"rpc.call"') && line.includes('"fault.injected":true');
  expect([got.status, header(got, "x-fault-armed"), took_ms >= 200 && took_ms < 900, ...told(lines(), gateway, WIDE), ...told(lines(), (l) => l.includes('"span":"rpc.hedged"'), ["site", "outcome"])]).toEqual([200, "short", true, "short", 1, "short", "entity", "second"]);
  // a call that was faulted says so on its own line: what was injected, on which side, by which rule
  const slowed = await get(other, ISSUE);
  expect([slowed.status, ...told(lines(), injected, ["site", "outcome", "fault.kind", "fault.side", "fault.rule"])]).toEqual([200, "entity", "answered", "delay", "client", "long"]);
  vi.restoreAllMocks();
  expect([await asked(other), await asked(customer)]).toEqual([[200, "long", "long", 1, "long"], CLEAN]);
  // past the short rule's end time. The first request after the pause reads the record again; the rule is
  // still stored, the isolate holds it, and it injects nothing. The other rule goes on.
  ahead(41);
  await asked(chaos);
  await settle(300);
  expect([await asked(chaos), await asked(other), (await faults()).ids]).toEqual([CLEAN, [200, "long", "long", 1, "long"], ["short", "long"]]);
  // the next write of the record drops what has expired
  const version = (await faults()).version;
  await send(TEST_MAGIC_TOKEN, "PUT", "/v1/flags", { flags: {} }, { "if-match": `"${version}"` });
  expect((await faults()).ids).toEqual(["long"]);
  await kill();
}, 30_000);

test("when the record that carries the rules cannot be read, nothing is injected; when it can again, the rule is back; and the deploy's own setting injects nothing at all", async () => {
  const chaos = await account("internal-chaos");
  await putFaults([rule({ id: "stall", fault: STALL, where: FIRST_READ, accounts: ["internal-chaos"], seconds: 3_000, widened: false })]);
  const ARMED = [200, "stall", "stall", 1, "stall"];
  expect(await asked(chaos)).toEqual(ARMED);
  // the isolate's copy is too old to act on, and the replicas do not answer
  ahead(26);
  drop(REPLICA_SITES);
  expect(await asked(chaos)).toEqual(CLEAN);
  drop(REPLICA_SITES);
  expect(await asked(chaos)).toEqual(CLEAN);
  // readable again: the request that reads it is not faulted, the ones after it are
  vi.restoreAllMocks();
  ahead(2); // past the pause after a read that failed (LIMITS.rpc_flags_fill_ms)
  await asked(chaos);
  await settle(300);
  expect(await asked(chaos)).toEqual(ARMED);
  // FAULT_INJECTION=off: the rule stands, and is shown, and nothing is injected
  Reflect.set(env, "FAULT_INJECTION", "off");
  expect([await asked(chaos), await asked(chaos, { "x-fault": "stall" }), await faults()]).toEqual([CLEAN, CLEAN, { version: (await faults()).version, ids: ["stall"], injection: "off" }]);
  Reflect.set(env, "FAULT_INJECTION", "");
  expect(await asked(chaos)).toEqual(ARMED);
  await kill();
}, 30_000);

test("the kill switch clears every rule in one write, with a replica down, and the isolate that took it injects nothing from then on", async () => {
  const chaos = await account("internal-chaos");
  await putFaults([rule({ id: "stall", fault: STALL, where: FIRST_READ, accounts: ["internal-chaos"], seconds: 3_000, widened: false }), rule({ id: "slow", fault: { t: "delay", ms: 10 }, where: { side: "client", site: "shard.put" }, accounts: ["internal-chaos"], seconds: 3_000, widened: false })]);
  expect(await asked(chaos)).toEqual([200, "stall,slow", "stall,slow", 1, "stall"]);
  // no replica answers: the switch says it could not, and the rules stand
  drop([...REPLICA_SITES, "flags.store"]);
  const unanswered = await kill();
  vi.restoreAllMocks();
  expect([unanswered.status, errorCode(unanswered), (await faults()).ids]).toEqual([503, "unavailable", ["stall", "slow"]]);
  // one replica down: two are enough
  const lines = logged();
  drop(["flags.replica.1"]);
  const killed = await kill();
  const line = told(lines(), (l) => l.includes('"span":"faults.kill"'), ["outcome", "kill.tries"]);
  vi.restoreAllMocks();
  expect([killed.status, shown(killed).ids, line, await asked(chaos), (await faults()).ids]).toEqual([200, [], ["clear", 1], CLEAN, []]);
}, 30_000);

test("a fault named by a request's header follows that one request through every call it makes, and only an operator or an internal account may name one", async () => {
  const [chaos, customer] = [await account("internal-chaos"), await account("chaos-customer")];
  // aimed at nobody who exists: these rules only ever apply by name
  await putFaults([
    rule({ id: "put-stalls", fault: STALL, where: { side: "client", site: "shard.put" }, accounts: ["internal-nobody"], seconds: 3_000, widened: false }),
    rule({ id: "replica-skewed", fault: { t: "unsupported" }, where: { side: "server", object: "FlagReplicaDO", site: "flags.replica.2", message_kind: "read" }, accounts: ["internal-nobody"], seconds: 3_000, widened: false }),
  ]);
  // the index put is made by the issue's object, two calls away from the gateway: the fault is injected there
  const created = async ({ token, key, headers }: Readonly<{ token: string; key: string; headers: Readonly<Record<string, string>> }>): Promise<readonly unknown[]> => {
    const lines = logged();
    const made = await send(token, "PUT", `/v1/namespaces/main/issues/${key}`, { title: key }, { ...idem(key), ...headers });
    await settle(1_100); // a put that never answers is reported when it runs into its bound
    const put = told(lines(), (l) => l.includes('"span":"rpc.call"') && l.includes('"site":"shard.put"'), ["fault.injected", "fault.rule"]);
    const said = [made.status, header(made, "x-indexed"), header(made, "x-fault-armed"), ...told(lines(), gateway, ["fault.armed"]), ...put];
    vi.restoreAllMocks();
    return said;
  };
  expect(await created({ token: chaos, key: "named", headers: { "x-fault": "put-stalls" } })).toEqual([201, "false", "put-stalls", "put-stalls", true, "put-stalls"]);
  // the same account's next request, and a customer's request with the same header: ordinary requests
  expect(await created({ token: chaos, key: "plain", headers: {} })).toEqual([201, "true", "", "-", false, "-"]);
  expect(await created({ token: customer, key: "asked", headers: { "x-fault": "put-stalls" } })).toEqual([201, "true", "", "-", false, "-"]);
  // a name that is no rule arms nothing, and fails nothing
  expect(await created({ token: chaos, key: "unknown", headers: { "x-fault": "no-such-rule" } })).toEqual([201, "true", "", "-", false, "-"]);
  // an operator's read of the flags, with one replica answering as a build that does not know the message
  const lines = logged();
  const [flags, own] = [await get(TEST_MAGIC_TOKEN, "/v1/flags", { "x-fault": "replica-skewed" }), await get(TEST_MAGIC_TOKEN, "/v1/faults", { "x-fault": "replica-skewed" })];
  const skewed = lines().filter((l) => l.includes('"span":"rpc.call"') && l.includes('"fault.rule":"replica-skewed"'));
  expect([flags.status, header(flags, "x-fault-armed"), own.status, header(own, "x-fault-armed"), skewed.length, told(skewed, () => true, ["site", "outcome", "fault.injected"])]).toEqual([200, "replica-skewed", 200, "", 1, ["flags.replica.2", "unsupported", true]]);
  vi.restoreAllMocks();
  await kill();
}, 30_000);

// The ruleset's own route, asked as the cache asks it.
const origin = async (): Promise<readonly unknown[]> => {
  const lines = logged();
  const res = await exports.ConfigEntry.fetch(new Request("https://config/config?read=flags&jurisdiction=&location_hint="));
  const ids = getOr(map(andThen(json(await res.text()), object({ faults: array(object({ id: str })) })), (b) => b.faults.map((f) => f.id)), []);
  await settle(350);
  const said = [res.status, ids, ...told(lines(), (l) => l.includes('"span":"flags.replicas"'), ["replica.0.outcome", "replica.1.outcome", "replica.2.outcome"])];
  vi.restoreAllMocks();
  return said;
};

test("a rule on the reads of the flag replicas, the path the rules themselves arrive by, cannot hold that path shut: it stops renewing itself, requests are answered throughout, and the kill switch still works", async () => {
  const customer = await account("chaos-customer");
  const reads = { side: "client", object: "FlagReplicaDO", message_kind: "read" };
  // one replica stalled: the read is answered by the other two (what the FLAGS_STALL setting used to do)
  await putFaults([rule({ id: "one-stalled", fault: STALL, where: { ...reads, site: "flags.replica.1" }, accounts: [], seconds: 3_000, widened: true })]);
  ahead(26);
  expect(await origin()).toEqual([200, ["one-stalled"], "answered", "answered", "answered"]); // read clean: this is where the route learns the rule
  expect(await origin()).toEqual([200, ["one-stalled"], "answered", "timeout", "answered"]);
  // all three stalled
  const written = await putFaults([rule({ id: "all-stalled", fault: STALL, where: reads, accounts: [], seconds: 3_000, widened: true })]);
  expect(written.status).toBe(200); // the operator's own reads and writes are never faulted
  expect(await origin()).toEqual([503, [], "timeout", "timeout", "timeout"]);
  expect((await get(customer, ISSUE)).status).toBe(200);
  await settle(700); // the read that request started, behind its answer, ends
  // nothing renews what the route holds, so within the trust time it reads clean again
  ahead(26);
  expect(await origin()).toEqual([200, ["all-stalled"], "answered", "answered", "answered"]);
  expect(await origin()).toEqual([503, [], "timeout", "timeout", "timeout"]);
  expect((await get(customer, ISSUE)).status).toBe(200);
  await settle(700); // the read that request started, behind its answer, ends
  // the kill switch, while the rule is in force: the route this isolate serves is clean at once
  const killed = await kill();
  expect([killed.status, await origin()]).toEqual([200, [200, [], "answered", "answered", "answered"]]);
}, 40_000);
