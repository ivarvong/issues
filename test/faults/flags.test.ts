// Feature flags under faults (docs/flags.md). A flag record that cannot be read never fails a request: the
// gateway decides by what its isolate last held, and failing that by the registry's defaults.
// Same door as faults.test.ts. vitest has no Workers Cache, so every read of a record that is not in the
// isolate's memory reaches the entrypoint behind the cache, and the three replicas behind that.
//
// The clock: an isolate trusts its copy of a flag record for LIMITS.flags_trust_ms (25 s). `later()` moves this file's clock past
// that, so the next request reads again. The clock only ever moves forward.
import { env } from "cloudflare:workers";
import { afterEach, expect, test, vi } from "vitest";
import type { Decoder } from "../../src/core/decode.ts";
import { int, json, object, str } from "../../src/core/decode.ts";
import { andThen, getOr, map, none, option } from "../../src/core/option.ts";
import type { Site } from "../../src/rpc.ts";
import { door } from "../../src/rpc.ts";
import { call, get, header, idem, mint, read, send } from "../support/client.ts";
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
  expect(last(cold(), "gateway", { ...FLAGS, "flags.reason": str, "flag.index_await_put": (u) => (u === true ? { t: "some", value: 1 } : none) })).toEqual({ "flags.source": "defaults", "flags.version": 0, "flags.reason": "error", "flag.index_await_put": 1 });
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
  expect(last(failing(), "flags.replicas", { [outcome]: str, "replicas.answered": int, "flags.version": int })).toEqual({ [outcome]: "error", "replicas.answered": 2, "flags.version": version });
  heal();
  // stalling: the entrypoint answers from the first two replicas, so the stalled one holds nothing up; its
  // timeout is only seen in the line written once all three asks have ended
  later();
  const stalling = logged();
  inject([site], "stall");
  const started = real();
  expect(await create(token, "main", "stalling")).toEqual([201, "false"]);
  expect(real() - started).toBeLessThan(250);
  expect(last(stalling(), "gateway", FLAGS)).toEqual({ "flags.source": "cache", "flags.version": version });
  await settle(450);
  expect(last(stalling(), "flags.replicas", { [outcome]: str, "replicas.answered": int, "flags.version": int })).toEqual({ [outcome]: "timeout", "replicas.answered": 2, "flags.version": version });
  expect(await create(token, "main", "refreshed")).toEqual([201, "false"]);
  expect(last(stalling(), "gateway", FLAGS)).toEqual({ "flags.source": "fresh", "flags.version": version });
  heal();
  await setFlags({});
});

test("a read of either record that never answers costs the request its bound and nothing else", async () => {
  const token = await mint("flag-faults-bound");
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

test("FLAGS_STALL stalls the reads of the replicas it names, and nothing else", async () => {
  const token = await mint("flag-faults-setting");
  await call(token, "PUT", "/v1/namespaces/main", none, idem("main"));
  const version = await setFlags({ index_await_put: { percentage: 0 } });
  Reflect.set(env, "FLAGS_STALL", "1");
  later();
  const lines = logged();
  expect(await create(token, "main", "stalled")).toEqual([201, "false"]);
  await settle(450);
  expect(last(lines(), "flags.replicas", { "replica.0.outcome": str, "replica.1.outcome": str, "replica.2.outcome": str, "flags.version": int })).toEqual({ "replica.0.outcome": "answered", "replica.1.outcome": "timeout", "replica.2.outcome": "answered", "flags.version": version });
  // the operator's own reads and writes are not stalled
  expect(await setFlags({})).toBe(version + 1);
  Reflect.set(env, "FLAGS_STALL", "");
});

test("hedge_entity_reads off for an account: a slow read of its issue is sent once, another account's is sent twice", async () => {
  const [plain, unhedged] = [await mint("flag-faults-hedged"), await mint("flag-faults-unhedged")];
  await Promise.all([plain, unhedged].map(async (token) => {
    await call(token, "PUT", "/v1/namespaces/main", none, idem("main"));
    await create(token, "main", "one");
  }));
  const written = await send(TEST_MAGIC_TOKEN, "PUT", "/v1/accounts/flag-faults-unhedged/flags", { flags: { hedge_entity_reads: { account: false } } }, { "if-match": '"0"' });
  expect(written.status).toBe(200);
  // every call to an issue object answers after 1.7 s: later than the hedge (1.5 s), well inside the bound (5 s)
  const sent = { entity: 0 };
  const slow = (): void => {
    sent.entity = 0;
    vi.spyOn(door, "pass").mockImplementation((at, work) => {
      sent.entity += at === "entity" ? 1 : 0;
      return at === "entity" ? settle(1_700).then(work) : pass(at, work);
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
