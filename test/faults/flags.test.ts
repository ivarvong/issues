// Feature flags under faults (docs/flags.md). A flag record that cannot be read never fails a request: the
// gateway decides by what its isolate last held, and failing that by the registry's defaults.
// Same door as faults.test.ts. vitest has no Workers Cache, so every read of a record that is not in the
// isolate's memory reaches the entrypoint behind the cache, and the three replicas behind that.
//
// The clock: an isolate trusts its copy of a flag record for LIMITS.trust_ms (25 s). `later()` moves this file's clock past
// that, so the next request reads again. The clock only ever moves forward.
import { exports } from "cloudflare:workers";
import { afterEach, expect, test, vi } from "vitest";
import type { Decoder } from "../../src/core/decode.ts";
import { anything, int, json, object, record, str } from "../../src/core/decode.ts";
import type * as F from "../../src/core/flags.ts";
import { EMPTY_RULESET, REPLICA_PROTOCOL } from "../../src/core/flags.ts";
import { ANYWHERE } from "../../src/core/token.ts";
import { REPLICA_POLICY } from "../../src/entry/flags.ts";
import { andThen, getOr, map, none, option } from "../../src/core/option.ts";
import * as names from "../../src/core/names.ts";
import { LIMITS } from "../../src/core/pool.ts";
import type { Site } from "../../src/rpc.ts";
import { addressOf, door, send as rpcSend } from "../../src/rpc.ts";
import { accountId, call, errorCode, get, header, idem, mint, read, send } from "../support/client.ts";
import type { Got } from "../support/client.ts";
import { TEST_MAGIC_TOKEN } from "../support/fixtures.ts";

const real = Date.now.bind(Date);
const clock = { ahead_ms: 0 };
Date.now = (): number => real() + clock.ahead_ms;
const later = (): void => {
  clock.ahead_ms += 31_000;
};

type Kind = "drop" | "stall";
const pass = door.pass;
const inject = (sites: readonly Site[], kind: Kind): void => {
  vi.spyOn(door, "pass").mockImplementation((at, work) => (!sites.includes(at) ? pass(at, work) : kind === "drop" ? Promise.reject(new Error("injected: dropped")) : new Promise<never>(() => none)));
};
const logged = (): (() => readonly string[]) => {
  const spy = vi.spyOn(console, "log").mockImplementation(() => none);
  return () => spy.mock.calls.map((c) => String(c[0]));
};
const heal = (): void => {
  vi.restoreAllMocks();
};
afterEach(heal);
const settle = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
// The entrypoint's `flags.replicas` line is written once all three asks have ended, which may be after the
// request is answered: a request waits LIMITS.rpc_flags_ms (50 ms) for a flag record and then goes on, and the
// read carries on behind the answer for at most LIMITS.rpc_flags_fill_ms. Until that line is among `lines`, or
// that long has passed without it. (Looked for, not listened for: a promise resolved from the entrypoint's
// request, as by a console.log spy, left the test hanging.)
const REPLICAS_LINE = '"span":"flags.replicas"';
const looking = ({ lines, until }: Readonly<{ lines: () => readonly string[]; until: number }>): Promise<void> =>
  lines().some((line) => line.includes(REPLICAS_LINE)) || real() > until ? Promise.resolve() : settle(20).then(() => looking({ lines, until }));
const replicasLine = (lines: () => readonly string[]): Promise<void> => looking({ lines, until: real() + LIMITS.rpc_flags_fill_ms + 100 });
// Whether the request's read of the record answered inside its 50 ms or the request went on without it is a
// matter of how busy the machine is, not of what the code decided: either is a correct outcome. A field that
// is one of `allowed` reads as all of them joined; any other value reads as itself.
const either = (allowed: readonly string[]): Decoder<string> => (u) => map(str(u), (value) => (allowed.includes(value) ? allowed.join(" or ") : value));
const READ_OR_HELD = either(["cache", "stale"]);
const FAILED_OR_UNWAITED = either(["error", "timeout"]);

const REPLICA_SITES: readonly Site[] = ["flags.replica.0", "flags.replica.1", "flags.replica.2"];
const versionOf = (got: Got): number => getOr(map(read(got, object({ version: int })), (b) => b.version), -1);
// Replace the global ruleset on top of whatever is current. The isolate holds the new one at once.
const setFlags = async (flags: unknown): Promise<number> => {
  const current = versionOf(await get(TEST_MAGIC_TOKEN, "/v1/flags"));
  return versionOf(await send(TEST_MAGIC_TOKEN, "PUT", "/v1/flags", { flags }, { "if-match": `"${current}"` }));
};
const create = async (token: string, namespace: string, key: string): Promise<readonly [number, string]> => {
  const made = await send(token, "PUT", `/v1/namespaces/${namespace}/issues/${key}`, { title: key }, idem(key));
  return [made.status, header(made, "x-indexed")];
};
// The last line of a kind, as fields.
const last = (lines: readonly string[], span: string, shape: Readonly<Record<string, Decoder<unknown>>>): unknown =>
  getOr<unknown>(andThen(andThen(option(lines.findLast((l) => l.includes(`"span":"${span}"`))), json), object(shape)), "no such line");
const FLAGS = { "flags.source": str, "flags.version": int } as const;

test("all three replicas failing: a cold isolate decides by the defaults, a warm one by its stale copy, and no request fails", async () => {
  const token = await mint("flag-faults-all"); // minting reads no flags: this isolate has never held a ruleset
  const cold = logged();
  inject(REPLICA_SITES, "drop");
  const namespace = await call(token, "PUT", "/v1/namespaces/main", none, idem("main"));
  expect([namespace.status, await create(token, "main", "cold")]).toEqual([201, [201, "true"]]);
  // error: the entrypoint's 503 came back inside the request's wait; timeout: the request stopped waiting first
  expect(last(cold(), "gateway", { ...FLAGS, "flags.reason": FAILED_OR_UNWAITED, "flag.index_await_put": (u) => (u === true ? { t: "some", value: 1 } : none) })).toEqual({ "flags.source": "defaults", "flags.version": 0, "flags.reason": "error or timeout", "flag.index_await_put": 1 });
  await replicasLine(cold);
  expect(last(cold(), "flags.replicas", { "replica.0.outcome": str, "replica.1.outcome": str, "replica.2.outcome": str, "replicas.answered": int })).toEqual({ "replica.0.outcome": "error", "replica.1.outcome": "error", "replica.2.outcome": "error", "replicas.answered": 0 });
  heal();
  // warm: the isolate holds a ruleset that turns the awaited put off, then loses every replica
  const version = await setFlags({ index_await_put: { percentage: 0 } });
  later();
  const warm = logged();
  inject(REPLICA_SITES, "drop");
  expect(await create(token, "main", "warm")).toEqual([201, "false"]);
  expect(last(warm(), "gateway", FLAGS)).toEqual({ "flags.source": "stale", "flags.version": version });
  heal();
  expect(await setFlags({})).toBe(version + 1);
});

test.each([0, 1, 2])("replica %i failing, then stalling: the ruleset is still resolved from the other two", async (index) => {
  const token = await mint(`flag-faults-one-${index}`);
  await call(token, "PUT", "/v1/namespaces/main", none, idem("main"));
  const version = await setFlags({ index_await_put: { percentage: 0 } });
  const site = REPLICA_SITES[index] as Site;
  const outcome = `replica.${index}.outcome`;
  // failing: the entrypoint answers at once from the two that are left
  later();
  const failing = logged();
  inject([site], "drop");
  expect(await create(token, "main", "failing")).toEqual([201, "false"]);
  await replicasLine(failing);
  expect(last(failing(), "flags.replicas", { [outcome]: str, "replicas.answered": int, "flags.version": int })).toEqual({ [outcome]: "error", "replicas.answered": 2, "flags.version": version });
  heal();
  // stalling: the entrypoint answers from the first two replicas (`replicas.waited_for`), so the stalled one
  // holds nothing up; its timeout is only seen in the line written once all three asks have ended
  later();
  const stalling = logged();
  inject([site], "stall");
  expect(await create(token, "main", "stalling")).toEqual([201, "false"]);
  expect(last(stalling(), "gateway", { ...FLAGS, "flags.source": READ_OR_HELD })).toEqual({ "flags.source": "cache or stale", "flags.version": version });
  await replicasLine(stalling);
  expect(last(stalling(), "flags.replicas", { [outcome]: str, "replicas.answered": int, "replicas.waited_for": int, "flags.version": int })).toEqual({ [outcome]: "timeout", "replicas.answered": 2, "replicas.waited_for": 2, "flags.version": version });
  expect(await create(token, "main", "refreshed")).toEqual([201, "false"]);
  expect(last(stalling(), "gateway", FLAGS)).toEqual({ "flags.source": "fresh", "flags.version": version });
  heal();
  await setFlags({});
});

test("a read of either record that never answers costs the request its bound and nothing else", async () => {
  const token = await mint("flag-faults-bound");
  // Awake first, straight at the objects and not through a request (which would leave this isolate holding the
  // account's overrides): the account's object and the namespace's. A first call to a sleeping object can take
  // over a second on a busy machine, and the bound below is the flag reads', not a wake's.
  const account = names.accountId(await accountId("flag-faults-bound"));
  await exports.AccountDO.getByName(getOr(map(account, names.accountName), "")).getRevocations();
  await exports.NamespaceDO.getByName(getOr(andThen(account, (owner) => map(names.namespace("main"), (namespace) => names.namespaceName(owner, namespace))), "")).get();
  const lines = logged();
  inject(["flags", "overrides"], "stall");
  later();
  const started = real();
  const made = await call(token, "PUT", "/v1/namespaces/main", none, idem("main"));
  expect([made.status, real() - started < 1_000]).toEqual([201, true]);
  expect(last(lines(), "gateway", { "overrides.source": str, "overrides.reason": str })).toEqual({ "overrides.source": "defaults", "overrides.reason": "timeout" });
  expect(lines().some((l) => l.includes('"rpc.unanswered"') && l.includes('"site":"flags"') && l.includes('"outcome":"timeout"'))).toBe(false); // not yet: the read is still going, behind the answer
  await settle(1_100);
  expect(lines().filter((l) => l.includes('"rpc.unanswered"') && l.includes('"outcome":"timeout"') && (l.includes('"site":"flags"') || l.includes('"site":"overrides"'))).length).toBe(2);
});

test("hedge_entity_reads off for an account: a slow read of its issue is sent once, another account's is sent twice", async () => {
  const [plain, unhedged] = [await mint("flag-faults-hedged"), await mint("flag-faults-unhedged")];
  await Promise.all([plain, unhedged].map(async (token) => {
    await call(token, "PUT", "/v1/namespaces/main", none, idem("main"));
    await create(token, "main", "one");
  }));
  const written = await send(TEST_MAGIC_TOKEN, "PUT", `/v1/accounts/${await accountId("flag-faults-unhedged")}/flags`, { flags: { hedge_entity_reads: { account: false } } }, { "if-match": '"0"' });
  expect(written.status).toBe(200);
  // every call to an issue object answers after 300 ms: later than a read's hedge (100 ms), well inside its bound (1 s)
  const sent = { entity: 0 };
  const slow = (): void => {
    sent.entity = 0;
    vi.spyOn(door, "pass").mockImplementation((at, work) => {
      sent.entity += at === "entity" ? 1 : 0;
      return at === "entity" ? settle(300).then(work) : pass(at, work);
    });
  };
  const lines = logged();
  slow();
  const once = await get(unhedged, "/v1/namespaces/main/issues/one");
  const calls_unhedged = sent.entity;
  expect(last(lines(), "gateway", { "flag.hedge_entity_reads": (u) => (u === false ? { t: "some", value: "off" } : none), "overrides.source": str })).toEqual({ "flag.hedge_entity_reads": "off", "overrides.source": "fresh" });
  slow();
  const twice = await get(plain, "/v1/namespaces/main/issues/one");
  expect([once.status, calls_unhedged, twice.status, sent.entity]).toEqual([200, 1, 200, 2]);
}, 20_000);

// ---- two writers of one version ---------------------------------------------------------------------
// The replicas agree on which ruleset is the next version before any of them stores it (docs/flags.md), so a
// write answered 200 is that version for good. The other writer here is either a second request, or calls
// made straight to the replicas: a writer that got part of the way and stopped.
const tell = async ({ index, message }: Readonly<{ index: number; message: F.ReplicaMessage }>): Promise<F.ReplicaReply> => {
  const sent = await rpcSend({ protocol: REPLICA_PROTOCOL, address: addressOf({ namespace: exports.FlagReplicaDO, place: ANYWHERE, name: `flags-${index}` }), site: "flags.store", message, policy: REPLICA_POLICY, operation_id: none });
  expect(sent.t).toBe("answered");
  return sent.t === "answered" ? sent.reply : { ruleset: EMPTY_RULESET, promised: { round: 0, writer: "" }, granted: false, accepted: none };
};
const heldBy = async (index: number): Promise<readonly [number, string]> => {
  const reply = await tell({ index, message: { t: "read" } });
  return [reply.ruleset.version, reply.ruleset.change_id];
};
// Another writer's ruleset for `version`, promised and accepted by the replicas named, and stored by none.
const acceptedAt = async ({ indices, ballot, ruleset }: Readonly<{ indices: readonly number[]; ballot: F.Ballot; ruleset: F.Ruleset }>): Promise<readonly boolean[]> =>
  Promise.all(indices.map(async (index) => {
    await tell({ index, message: { t: "prepare", version: ruleset.version, ballot } });
    return (await tell({ index, message: { t: "accept", ballot, ruleset } })).granted;
  }));
const put = (flags: unknown, version: number): Promise<Got> => send(TEST_MAGIC_TOKEN, "PUT", "/v1/flags", { flags }, { "if-match": `"${version}"` });
const shown = async (): Promise<readonly [number, unknown]> => {
  const got = await get(TEST_MAGIC_TOKEN, "/v1/flags");
  return [versionOf(got), getOr<unknown>(map(read(got, object({ flags: record(anything) })), (b) => b.flags), "unreadable")];
};
const percent = (percentage: number): Readonly<Record<string, unknown>> => ({ index_await_put: { percentage, salt: "" } });

test("two operators replace the same version at once: one is answered 200, the other 409, and every replica holds the first one's document", async () => {
  const [current] = await shown();
  // both writers have read the replicas before either hears an answer: both see `current`, and the same round
  const made = { reads: 0 };
  const both = Promise.withResolvers<boolean>();
  vi.spyOn(door, "pass").mockImplementation((at, work) => {
    made.reads += REPLICA_SITES.includes(at) ? 1 : 0;
    const held = REPLICA_SITES.includes(at) && made.reads <= 6;
    (made.reads === 6 ? [true] : []).forEach((ready) => both.resolve(ready));
    return held ? work().then((answer) => both.promise.then(() => answer)) : pass(at, work);
  });
  const [low, high] = await Promise.all([put(percent(10), current), put(percent(90), current)]);
  heal();
  expect([low.status, high.status].toSorted((a, b) => a - b)).toEqual([200, 409]);
  const [winner, loser] = low.status === 200 ? [percent(10), percent(90)] : [percent(90), percent(10)];
  expect(await shown()).toEqual([current + 1, winner]);
  const held = await Promise.all([0, 1, 2].map(heldBy));
  expect(new Set(held.map((h) => `${h[0]}/${h[1]}`)).size).toBe(1);
  // the one that lost is told so, and its document on the old version stays refused
  expect((await put(loser, current)).status).toBe(412);
  expect(await setFlags({})).toBe(current + 2);
});

test("a writer that stopped once two replicas had accepted its ruleset: the next write finishes that one and loses to it, and the same document again is the write that happened", async () => {
  const [current] = await shown();
  const stopped: F.Ruleset = { version: current + 1, change_id: "stopped", flags: { index_await_put: { percentage: 33, salt: "" } }, faults: [] };
  expect(await acceptedAt({ indices: [0, 1], ballot: { round: 7, writer: "stopped" }, ruleset: stopped })).toEqual([true, true]);
  expect((await shown())[0]).toBe(current); // accepted is not held: no read shows it yet
  const other = await put(percent(66), current);
  expect([other.status, errorCode(other)]).toEqual([409, "conflict"]);
  expect([await shown(), await Promise.all([0, 1, 2].map(heldBy))]).toEqual([[current + 1, percent(33)], [0, 1, 2].map(() => [current + 1, "stopped"])]);
  const again = await put(percent(33), current);
  expect([again.status, versionOf(again)]).toEqual([200, current + 1]);
  expect(await setFlags({})).toBe(current + 2);
});

test("a write answered 200 while one replica was unreachable stands when that replica returns holding another writer's ruleset for the same version", async () => {
  const token = await mint("flag-faults-superseded");
  const [current] = await shown();
  // the other writer reached replica 2 alone, under a ballot that outranks any other, and stopped
  const ballot: F.Ballot = { round: 99, writer: "zzzz" };
  const other: F.Ruleset = { version: current + 1, change_id: "zzzz", flags: { index_await_put: { percentage: 1, salt: "" } }, faults: [] };
  expect(await acceptedAt({ indices: [2], ballot, ruleset: other })).toEqual([true]);
  // replica 2 is unreachable for the whole write: its read, its part in the agreement, and its store (stores
  // are sent to replicas 0, 1 and 2 in that order)
  const sent = { stores: 0 };
  vi.spyOn(door, "pass").mockImplementation((at, work) => {
    sent.stores += at === "flags.store" ? 1 : 0;
    return at === "flags.replica.2" || (at === "flags.store" && sent.stores % 3 === 0) ? Promise.reject(new Error("injected: dropped")) : pass(at, work);
  });
  const written = await put(percent(50), current);
  heal();
  expect([written.status, versionOf(written), (await heldBy(2))[0]]).toEqual([200, current + 1, current]);
  // the replica is back, and so is the other writer: no replica accepts its ruleset now, and no read shows it
  expect(await acceptedAt({ indices: [0, 1], ballot, ruleset: other })).toEqual([false, false]);
  expect(await shown()).toEqual([current + 1, percent(50)]);
  // read repair (a request whose isolate reads the ruleset again) brings replica 2 to what was written
  later();
  expect((await get(token, "/v1/namespaces")).status).toBe(200);
  await settle(200);
  const [first, second, third] = [await heldBy(0), await heldBy(1), await heldBy(2)];
  expect([third[0], third[1] === "zzzz", third[1] === first[1], second[1] === first[1]]).toEqual([current + 1, false, true, true]);
  expect(await setFlags({})).toBe(current + 2);
});

// ---- version skew: a replica whose code does not have what this caller sends ------------------------------
// Every stub of flags-0 made while this is in force is of such an object: its `rpc` fails as the runtime fails
// a method that does not exist.
const skewed = (): void => {
  const getByName = exports.FlagReplicaDO.getByName.bind(exports.FlagReplicaDO);
  vi.spyOn(exports.FlagReplicaDO, "getByName").mockImplementation((name, options) => {
    const stub = getByName(name, options);
    return name !== "flags-0" ? stub : new Proxy(stub, { get: (target, key): unknown => (key === "rpc" ? () => Promise.reject(new TypeError('The RPC receiver does not implement the method "rpc".')) : Reflect.get(target, key)) });
  });
};

test("a replica that answers `unsupported` counts as one that did not answer: the other two serve the write and the read, and the calls say why", async () => {
  const [current] = await shown();
  const lines = logged();
  skewed();
  const written = await put(percent(42), current);
  expect([written.status, versionOf(written), await shown()]).toEqual([200, current + 1, [current + 1, percent(42)]]);
  const unsupported = lines().filter((l) => l.includes('"span":"rpc.call"') && l.includes('"outcome":"unsupported"') && l.includes('"reason":"no_method"'));
  // the write: its read, prepare, accept and store of flags-0; then the read's
  expect([unsupported.length, unsupported.every((l) => l.includes('"object":"FlagReplicaDO"') && l.includes('"attempts":1'))]).toEqual([5, true]);
  heal();
  // flags-0 missed the write, and the next write brings it level
  expect([await heldBy(0), await setFlags({}), (await heldBy(0))[0]]).toEqual([[current, expect.any(String)], current + 2, current + 2]);
});
