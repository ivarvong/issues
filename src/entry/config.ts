// ConfigEntry: the cached read path to the control plane (static stability). Pool records, namespace
// records and revocation records are read here through Workers Cache, never by calling a per-account or
// per-namespace object from a request path. Every header is derived from a written staleness bound.
//
//   GET  /config?read=pool&pool=…&version=…            that version or newer  max-age=31536000, immutable
//   GET  /config?read=namespace&account_id=…&namespace=…  namespace record    settings.ts CACHE_NAMESPACE; not found: max-age=5
//   GET  /config?read=revocations&account_id=…         revocation record      settings.ts CACHE_REVOCATIONS
//   GET  /config?read=flags                            global flag ruleset    settings.ts CACHE_FLAGS
//   GET  /config?read=overrides&account_id=…           account flag overrides settings.ts CACHE_OVERRIDES
// Each ends with &jurisdiction=…&location_hint=…: the place is part of the cache key.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Aged, Memo } from "../cache.ts";
import { memo, fresh } from "../cache.ts";
import type { Decoder } from "../core/decode.ts";
import { array, bool, int, intOf, json, object, str } from "../core/decode.ts";
import type { FaultRule } from "../core/faults.ts";
import { armedFor, rulesIn } from "../core/faults.ts";
import * as F from "../core/flags.ts";
import * as names from "../core/names.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, isSome, lookup, map, match, none, option, some } from "../core/option.ts";
import * as P from "../core/pool.ts";
import type { Revocations } from "../core/token.ts";
import { touchedOf } from "../core/cost.ts";
import type { Touched } from "../core/types.ts";
import { poolRecordOf } from "../do/pool.ts";
import type { Place } from "../core/token.ts";
import { ANYWHERE, jurisdictionOf, locationOf } from "../core/token.ts";
import type { Site } from "../rpc.ts";
import { arming, bounded, cachedFetch, call, named, origin, placeFrom, stubOf } from "../rpc.ts";
import { cachePolicy, forgetMode, memoMs } from "../settings.ts";
import { annotate } from "../telemetry.ts";
import { asking, chosenOf, repair, replicaAttrs, soonest } from "./flags.ts";

const POOL_VERSION = "max-age=31536000, immutable";
const NAMESPACE_MISSING = "max-age=5";

const reply = ({ status, body, cache, tag, touched }: Readonly<{ status: number; body: unknown; cache: string; tag: string; touched: Touched }>): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": cache, "cache-tag": tag, "x-touched": JSON.stringify(touched) },
  });
// An error must say no-store: a response without Cache-Control is cached heuristically.
const unavailable = (): Response => new Response("{}", { status: 503, headers: { "cache-control": "no-store" } });

type Ctx = ExecutionContext;
const accountStub = (ctx: Ctx, place: Place, account_id: names.AccountId) => stubOf({ namespace: ctx.exports.AccountDO, place, name: names.accountName(account_id), bound_ms: P.LIMITS.rpc_config_source_ms });

const servePool = async ({ ctx, place, pool, version }: Readonly<{ ctx: Ctx; place: Place; pool: string; version: Option<number> }>): Promise<Response> => {
  // Reading the pool record drives unfinished growth, so it has its own bound (LIMITS.rpc_pool_ms). A pool is
  // named by the ID of what it belongs to: anything else is a path this code did not make, and reaches no object.
  const known = isSome(names.namespaceId(pool)) || isSome(names.accountId(pool));
  const answer = known ? await call("config.source", () => stubOf({ namespace: ctx.exports.PoolDO, place, name: pool, bound_ms: P.LIMITS.rpc_pool_ms }).getPool(), P.LIMITS.rpc_pool_ms) : none;
  return match(answer, {
    none: unavailable,
    some: (a) =>
      match(version, {
        none: unavailable,
        // A versioned read answers with that version or a newer one, and then never changes.
        some: (v) => (a.record.version >= v ? reply({ status: 200, body: a.record, cache: POOL_VERSION, tag: `pool:${pool}`, touched: a.touched }) : unavailable()),
      }),
  });
};

const serveNamespace = async ({ ctx, place, account_id, namespace }: Readonly<{ ctx: Ctx; place: Place; account_id: Option<names.AccountId>; namespace: Option<names.Namespace> }>): Promise<Response> => {
  const name = andThen(account_id, (a) => map(namespace, (n) => names.namespaceName(a, n)));
  const answer =
    name.t === "some"
      ? await call("config.source", () => stubOf({ namespace: ctx.exports.NamespaceDO, place, name: name.value, bound_ms: P.LIMITS.rpc_config_source_ms }).get(), P.LIMITS.rpc_config_source_ms)
      : none;
  const tag = getOr(map(name, tagOf), "");
  return match(answer, {
    none: unavailable,
    some: (a) =>
      a.entity.t === "some" && a.entity.value.data.t === "namespace"
        ? reply({ status: 200, body: { exists: true, namespace_id: a.entity.value.identity.namespace_id, revision: a.entity.value.sync.revision, archived: a.entity.value.data.archived, jurisdiction: a.entity.value.data.place.jurisdiction, location_hint: a.entity.value.data.place.location_hint }, cache: cachePolicy("CACHE_NAMESPACE"), tag, touched: a.touched })
        : reply({ status: 404, body: { exists: false, namespace_id: "", revision: 0, archived: false, jurisdiction: "", location_hint: "" }, cache: NAMESPACE_MISSING, tag, touched: a.touched }),
  });
};

const serveRevocations = async (ctx: Ctx, place: Place, account_id: Option<names.AccountId>): Promise<Response> => {
  const answer = account_id.t === "some" ? await call("config.source", () => accountStub(ctx, place, account_id.value).getRevocations(), P.LIMITS.rpc_config_source_ms) : none;
  return match(answer, {
    none: unavailable,
    some: (a) => reply({ status: 200, body: { name: a.name, version: a.version, revoked_before: a.revoked_before, revoked: a.revoked }, cache: cachePolicy("CACHE_REVOCATIONS"), tag: revocationsTag(getOr<string>(account_id, "")), touched: a.touched }),
  });
};

// The global flag ruleset: all three replicas are asked at once, each within its bound, and the greatest
// (version, change_id) among the first two to answer is the answer (one, if only one answers). None: 503, so the
// cache keeps serving what it has (stale-if-error). A replica that answered with less is sent the greater
// one behind the answer. Every such read says how each replica did: one `flags.replicas` line.
//
// Fault rules ride this record, and this read is the one place they come from, so it is the one read a rule
// must never be able to shut for good (docs/chaos.md, "Self-healing"). A fault here is armed only from what
// THIS isolate read from the replicas ITSELF at most LIMITS.trust_ms ago (`direct`): never from the cache's
// copy, which the cache would go on serving while this read fails. A rule that stops this read from
// answering therefore stops renewing itself, and within trust_ms the read is sent clean again and sees
// whatever the replicas hold by then: the same rule, or the kill switch's empty section. Only a rule that
// names no account is aimed at this read (core/faults.ts `armedFor` with no request).
const direct: { read: Option<Readonly<{ ruleset: F.Ruleset; at: number }>> } = { read: none };
const serveFlags = async (ctx: Ctx): Promise<Response> => {
  const now = Date.now();
  arming(armedFor({ rules: getOr(map(direct.read, (held) => (now - held.at <= P.LIMITS.trust_ms ? rulesIn(held.ruleset.faults) : [])), []), now, context: none }));
  const asks = asking(ctx);
  const answers = await soonest(asks, 2);
  const chosen = chosenOf(answers);
  map(chosen, (ruleset) => {
    direct.read = some({ ruleset: getOr(map(direct.read, (held) => F.storeStep(held.ruleset, ruleset)), ruleset), at: now });
  });
  // The line and the repair wait for all three, behind the answer.
  ctx.waitUntil(
    Promise.all(asks).then((all) => {
      annotate("flags.replicas", { ...replicaAttrs(all, chosenOf(all)), "replicas.waited_for": answers.length });
      return map(chosenOf(all), (ruleset) => repair(ctx, all, ruleset));
    }),
  );
  return match(chosen, {
    none: unavailable,
    some: (ruleset) => reply({ status: 200, body: ruleset, cache: cachePolicy("CACHE_FLAGS"), tag: FLAGS_TAG, touched: answers.flatMap((a) => a.touched) }),
  });
};

// One account's flag overrides, from its object, like its revocations.
const serveOverrides = async (ctx: Ctx, place: Place, account_id: Option<names.AccountId>): Promise<Response> => {
  const answer = account_id.t === "some" ? await call("config.source", () => accountStub(ctx, place, account_id.value).getFlagOverrides(), P.LIMITS.rpc_config_source_ms) : none;
  return match(answer, {
    none: unavailable,
    some: (a) => reply({ status: 200, body: F.overridesJson(a.overrides), cache: cachePolicy("CACHE_OVERRIDES"), tag: overridesTag(getOr<string>(account_id, "")), touched: a.touched }),
  });
};

// What each read takes, besides `read` itself and the place. Strict, like the list URL: every read has one
// spelling, so a name this code does not know, a missing one or a repeated one is a path it cannot read.
const TAKES: Readonly<Record<string, readonly string[]>> = { pool: ["pool", "version"], namespace: ["account_id", "namespace"], revocations: ["account_id"], flags: [], overrides: ["account_id"] };

// ---- purge on write -------------------------------------------------------------------------------------
// A cached record is purged by its tag when its object changes, so how long it may be cached is not how long
// a change takes to show: a revocation or an archive is in force once the purge has spread (and this
// isolate's memo has run out), whatever max-age says. A purge reaches only the entrypoint that asks for it,
// so the gateway asks ConfigEntry. A purge that fails or is rate-limited is reported and the write still
// stands: the change then shows when the cached copy runs out, as it would without purging.
// Purges are scarce: Workers Cache gets the free-tier purge limit whatever the plan, 5 requests a minute with
// a burst of 25 (measured 2026-12-06: a refused purge answers error 1134 in about 10 ms, and the revoked token
// then worked for the whole cache lifetime). So a purge only hurries a rare change along. The cache lifetime
// alone must keep the promised bound, and only revoke and archive spend a purge.
const tagOf = (name: string): string => `namespace:${name}`;
export const namespaceTag = (account_id: names.AccountId, namespace: names.Namespace): string => tagOf(names.namespaceName(account_id, namespace));
export const revocationsTag = (account_id: string): string => `revocations:${account_id}`;
export const FLAGS_TAG = "flags";
export const overridesTag = (account_id: string): string => `overrides:${account_id}`;
export const forget = async (ctx: Ctx, tag: string): Promise<void> => {
  const started = Date.now();
  const purged = await call("config.purge", () => ctx.exports.ConfigEntry.forget({ tags: [tag] }), P.LIMITS.rpc_purge_ms);
  annotate("config.purge", {
    "purge.kind": getOr(option(tag.split(":")[0]), ""),
    "purge.mode": forgetMode(),
    "purge.success": getOr(map(purged, (p) => p.success), false),
    // The platform's own error codes, joined: fixed vocabulary, no free text. "unanswered": the call did not return.
    "purge.errors": getOr(map(purged, (p) => p.errors), "unanswered"),
    "purge.took_ms": Date.now() - started,
  });
};

export class ConfigEntry extends WorkerEntrypoint {
  async forget({ tags }: Readonly<{ tags: readonly string[] }>): Promise<Readonly<{ success: boolean; errors: string }>> {
    // No cache context (the local runtime has none): nothing is cached there, so nothing is purged.
    const asked = { tags: [...tags] };
    const purging = match(option(this.ctx.cache), {
      none: () => Promise.resolve({ success: false, errors: "no_cache" }),
      some: (held) => (forgetMode() === "invalidate" ? held.invalidate(asked) : held.purge(asked)).then((result) => ({ success: result.success, errors: result.errors.map((e) => String(e.code)).join(",") })),
    });
    return getOr(await bounded(purging, P.LIMITS.rpc_purge_ms), { success: false, errors: "timeout" });
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const place = placeFrom(url);
    const given = [...url.searchParams.keys()];
    const at = (name: string): string => getOr(option(url.searchParams.get(name)), "");
    const wanted = map(lookup(TAKES, at("read")), (taken) => ["read", ...taken, "jurisdiction", "location_hint"]);
    const sound = url.pathname === "/config" && getOr(map(wanted, (expected) => expected.length === given.length && expected.every((name) => url.searchParams.getAll(name).length === 1)), false);
    const route = `${request.method} ${at("read")}`;
    annotate("config.read", { route });
    switch (sound ? route : "") {
      case "GET pool":
        return origin({ entrypoint: "ConfigEntry", read: "pool", place, work: () => servePool({ ctx: this.ctx, place, pool: at("pool"), version: intOf(at("version")) }) });
      case "GET namespace":
        return origin({ entrypoint: "ConfigEntry", read: "namespace", place, work: () => serveNamespace({ ctx: this.ctx, place, account_id: names.accountId(at("account_id")), namespace: names.namespace(at("namespace")) }) });
      case "GET revocations":
        return origin({ entrypoint: "ConfigEntry", read: "revocations", place, work: () => serveRevocations(this.ctx, place, names.accountId(at("account_id"))) });
      case "GET flags":
        return origin({ entrypoint: "ConfigEntry", read: "flags", place, work: () => serveFlags(this.ctx) });
      case "GET overrides":
        return origin({ entrypoint: "ConfigEntry", read: "overrides", place, work: () => serveOverrides(this.ctx, place, names.accountId(at("account_id"))) });
      default: {
        annotate("config.bad_path", { outcome: "bad_path", names: given.join(",") });
        return new Response("{}", { status: 404, headers: { "cache-control": "no-store" } });
      }
    }
  }
}

// ---- the client side: how request paths read config ------------------------------------------------------

type Fetched<T> = Readonly<{ status: number; value: Option<T>; touched: Touched }>;
// Whatever a config read touched, it touched because the cache missed.
const touchOf: Decoder<Touched> = (u) => map(touchedOf(u), (ts) => ts.map((t) => ({ ...t, via: "cache_miss" as const })));

// A response served from cache touched nothing: its recorded touches belong to the request that filled it.
const CACHED = ["HIT", "STALE", "UPDATING"];

// The canonical config URL. It is the whole cache key: named parameters in one fixed order (see TAKES).
type Asked =
  | Readonly<{ read: "pool"; pool: string; version: number }>
  | Readonly<{ read: "namespace"; account_id: names.AccountId; namespace: names.Namespace }>
  | Readonly<{ read: "revocations"; account_id: names.AccountId }>
  | Readonly<{ read: "flags" }>
  | Readonly<{ read: "overrides"; account_id: names.AccountId }>;
type Pairs = readonly (readonly [string, Option<string>])[];
const own = (asked: Asked): Pairs => {
  switch (asked.read) {
    case "pool":
      return [["pool", some(asked.pool)], ["version", some(String(asked.version))]];
    case "namespace":
      return [["account_id", some(asked.account_id)], ["namespace", some(asked.namespace)]];
    case "revocations":
    case "overrides":
      return [["account_id", some(asked.account_id)]];
    case "flags":
      return [];
  }
};
const urlOf = (asked: Asked, place: Place): string =>
  `https://config.internal/config?${named([["read", some(asked.read)], ...own(asked), ["jurisdiction", some(place.jurisdiction)], ["location_hint", some(place.location_hint)]])}`;

// `site` and `bound_ms`: which call this is at the door and in telemetry, and its bound. The flag records
// have their own (they are read on every request, and a request does not wait long for them).
type Reading<T> = Readonly<{ ctx: Ctx; place: Place; asked: Asked; decoder: Decoder<T>; site: Site; bound_ms: number }>;
const readAt = async <T>({ ctx, place, asked, decoder, site, bound_ms }: Reading<T>): Promise<Option<Fetched<T>>> => {
  const got = await cachedFetch({ site, read: asked.read, place, work: () => ctx.exports.ConfigEntry.fetch(new Request(urlOf(asked, place))), bound_ms });
  return got.t === "some" && got.value.response.status !== 503
    ? some({
        status: got.value.response.status,
        value: andThen(json(got.value.text), decoder),
        touched: CACHED.includes(getOr(option(got.value.response.headers.get("cf-cache-status")), ""))
          ? []
          : getOr(andThen(andThen(option(got.value.response.headers.get("x-touched")), json), touchOf), []),
      })
    : none;
};
const read = <T>(reading: Omit<Reading<T>, "site" | "bound_ms">): Promise<Option<Fetched<T>>> => readAt({ ...reading, site: "config", bound_ms: P.LIMITS.rpc_config_ms });

// What this isolate remembers is remembered per jurisdiction: the same name elsewhere is another thing.
const inPlace = (place: Place, key: string): string => `${place.jurisdiction}|${key}`;
// Refresh behind the answer. A request is answered from this isolate's copy for as long as that copy is within
// `trust_ms`, and waits on the cache only when the isolate holds nothing that recent (it is new, or was idle).
// Once the copy is LIMITS.refresh_after_ms old, the request that notices reads the record again after
// answering (waitUntil, LIMITS.rpc_flags_fill_ms at most), one read at a time per record. The staleness
// promise holds: no copy older than `trust_ms` is trusted (LIMITS.trust_ms; for a namespace remembered as
// missing MEMO_MS, see `namespaceTrustMs`). MEMO_MS=0 (the measuring setting) still asks the cache every time.
const trustMs = (): number => (memoMs() === 0 ? 0 : P.LIMITS.trust_ms);
const refreshes = memo<true>({ budget_bytes: 256 * 1024, weigh: () => 64 });
type Behind = Readonly<{ ctx: Ctx; record: string; age_ms: number; trust_ms: number; now: number; refresh: () => Promise<unknown> }>;
const behind = ({ ctx, record, age_ms, trust_ms, now, refresh }: Behind): void => {
  const due = age_ms > P.LIMITS.refresh_after_ms && age_ms <= trust_ms && fresh(refreshes.get(record, now), P.LIMITS.rpc_flags_fill_ms).t === "none";
  return due ? (refreshes.set(record, true, now), ctx.waitUntil(refresh())) : void 0;
};
const ageOf = <V>(held: Option<Aged<V>>): number => getOr(map(held, (h) => h.age_ms), 0);
// `source`: where the value came from. memory: this isolate's copy, within the staleness bound. config: read
// now (through the edge cache). stale: config was unreadable and an older copy was used. default: nothing held.
export type Source = "memory" | "config" | "stale" | "default";
export type Read<T> = Readonly<{ value: T; touched: Touched; source: Source; age_ms: number }>;
// An isolate's copy of a record never goes backwards. A read behind the answer that began before a newer write
// (or before a newer read) can land after it, and the cache may briefly answer with less than the isolate has
// already seen. So an answer is kept only when it is at least as new as the copy held; an older one changes
// nothing, neither the copy nor its age. Answers what the isolate holds afterwards.
type Learning<T> = Readonly<{ held: Memo<T>; key: string; offered: T; versionOf: (record: T) => number; now: number }>;
const learn = <T>({ held: memory, key, offered, versionOf, now }: Learning<T>): T =>
  match(andThen(memory.get(key, now), (h) => (versionOf(h.value) > versionOf(offered) ? some(h.value) : none)), {
    some: (newer) => newer,
    none: () => (memory.set(key, offered, now), offered),
  });

// Pool record: memory, then the cached entrypoint, then stale memory, then the built-in default.
// A stale record is always safe for writers, and the version echo makes it safe for listers.
const pools = memo<P.PoolRecord>({ budget_bytes: 4 * 1024 * 1024, weigh: (p) => 200 + 100 * (p.listable.length + p.writable.length) });
const newest = (a: Option<P.PoolRecord>, b: Option<P.PoolRecord>): Option<P.PoolRecord> =>
  a.t === "some" && b.t === "some" ? some(a.value.version >= b.value.version ? a.value : b.value) : a.t === "some" ? a : b;

// The version echo, for writers: a shard said the pool is at `version`. If this isolate holds less, read that
// version (its own cache key, so a stale entry for the unversioned path cannot answer).
// Answers whether it learned a newer record.
type Versioned = Readonly<{ ctx: Ctx; place: Place; pool: string; version: number; now: number }>;
export const followPool = async (asked: Versioned): Promise<boolean> => {
  const held = getOr(map(pools.get(inPlace(asked.place, asked.pool), asked.now), (h) => h.value.version), 0);
  const newer = asked.version > held ? await readPoolVersion(asked) : none;
  return newer.t === "some";
};
export const readPool = ({ place, pool, now }: Readonly<{ place: Place; pool: string; now: number }>): Promise<Read<P.PoolRecord>> => {
  // No read (#5). A pool that never grew has the default record, and a pool that grew says so: every shard
  // echoes the pool's version on every answer, and followPool reads that version. So this isolate holds
  // either what an echo taught it or the default, which is the oldest record and safe for the same reason
  // any stale record is: writers may use it, and listers are corrected by the echo.
  const held = map(pools.get(inPlace(place, pool), now), (h) => h.value);
  map(held, (record) => pools.set(inPlace(place, pool), record, now)); // keep what is in use from ageing out
  return Promise.resolve({ value: getOr(held, P.defaultRecord(pool)), touched: [], source: held.t === "some" ? "memory" : "default", age_ms: 0 });
};

export const readPoolVersion = async ({ ctx, place, pool, version, now }: Versioned): Promise<Option<Read<P.PoolRecord>>> => {
  const fetched = await readAt({ ctx, place, asked: { read: "pool", pool, version }, decoder: poolRecordOf, site: "config", bound_ms: P.LIMITS.rpc_pool_ms });
  const value = andThen(fetched, (f) => f.value);
  map(newest(value, map(pools.get(inPlace(place, pool), now), (h) => h.value)), (record) => pools.set(inPlace(place, pool), record, now));
  return map(value, (record) => ({ value: record, touched: getOr(map(fetched, (f) => f.touched), []), source: "config", age_ms: 0 }));
};

// Namespace record. "unknown": config is unreachable and nothing recent is held.
export type NamespaceStatus = "active" | "archived" | "missing" | "unknown";
// What the gateway needs to know about a namespace: its ID, by which everything in it is addressed; whether it
// takes writes; and where it lives.
// `namespace_id`: none unless the namespace exists. It never changes once it does.
// `place`: where the namespace's issues and shards live. It never changes once the namespace exists.
// `revision`: the namespace object's revision, which rises with every change to it (0: it does not exist, or
// is unknown). Of two views of one namespace, the one with the greater revision is the newer.
export type NamespaceView = Readonly<{ status: NamespaceStatus; namespace_id: Option<names.NamespaceId>; place: Place; revision: number }>;
// Unreadable and nothing recent held. Writes are refused (503). Lists are still served, at the degraded lifetime
// (see entry/gateway.ts `list`).
const UNKNOWN: NamespaceView = { status: "unknown", namespace_id: none, place: ANYWHERE, revision: 0 };
// How stale a namespace record or a revocation list may be: an archive or a revocation is in force
// everywhere within LIMITS.trust_ms plus the edge cache's lifetime behind it (see settings.ts): 30 s.
const sourceOf = <V>(recent: boolean, read_now: boolean, held: Option<Aged<V>>): Readonly<{ source: Source; age_ms: number }> => ({
  source: recent ? "memory" : read_now ? "config" : held.t === "some" ? "stale" : "default",
  age_ms: read_now && !recent ? 0 : getOr(map(held, (h) => h.age_ms), 0),
});
const namespaces = memo<NamespaceView>({ budget_bytes: 4 * 1024 * 1024, weigh: () => 200 });
const namespaceRecord = object({ exists: bool, namespace_id: str, revision: int, archived: bool, jurisdiction: jurisdictionOf, location_hint: locationOf });
type Sought = Readonly<{ ctx: Ctx; place: Place; account_id: names.AccountId; namespace: names.Namespace; now: number }>;
const viewOf = (r: Readonly<{ exists: boolean; namespace_id: string; revision: number; archived: boolean; jurisdiction: Place["jurisdiction"]; location_hint: Place["location_hint"] }>): NamespaceView => ({
  status: !r.exists ? "missing" : r.archived ? "archived" : "active",
  namespace_id: names.namespaceId(r.namespace_id),
  place: { jurisdiction: r.jurisdiction, location_hint: r.location_hint },
  revision: r.revision,
});
const learnNamespace = (key: string, view: NamespaceView, now: number): NamespaceView => learn({ held: namespaces, key, offered: view, versionOf: (v) => v.revision, now });
const readNamespaceBehind = async ({ ctx, place, account_id, namespace, now }: Sought): Promise<void> => {
  const fetched = await readAt({ ctx, place, asked: { read: "namespace", account_id, namespace }, decoder: namespaceRecord, site: "config", bound_ms: P.LIMITS.rpc_flags_fill_ms });
  return void map(andThen(fetched, (f) => f.value), (r) => learnNamespace(inPlace(place, names.namespaceName(account_id, namespace)), viewOf(r), now));
};
// How old a copy of a namespace record this isolate still decides by. One that exists (active or archived):
// LIMITS.trust_ms, like a revocation record, so an archive is in force everywhere within 30 s. One remembered
// as missing: MEMO_MS (5 s) only, so a namespace that was just created is usable everywhere within 10 s.
const namespaceTrustMs = (view: NamespaceView): number => (view.status === "missing" ? Math.min(memoMs(), trustMs()) : trustMs());
export const readNamespace = async ({ ctx, place, account_id, namespace, now }: Sought): Promise<Read<NamespaceView>> => {
  const key = inPlace(place, names.namespaceName(account_id, namespace));
  const held = namespaces.get(key, now);
  const trust_ms = getOr(map(held, (h) => namespaceTrustMs(h.value)), 0);
  const recent = fresh(held, trust_ms);
  const fetched = recent.t === "some" ? none : await read({ ctx, place, asked: { read: "namespace", account_id, namespace }, decoder: namespaceRecord });
  const view = andThen(fetched, (f) => map(f.value, (r) => learnNamespace(key, viewOf(r), now)));
  behind({ ctx, record: `namespace:${key}`, age_ms: ageOf(held), trust_ms, now, refresh: () => readNamespaceBehind({ ctx, place, account_id, namespace, now }) });
  return {
    value: getOr(recent.t === "some" ? recent : view.t === "some" ? view : fresh(held, 3_600_000), UNKNOWN),
    touched: getOr(map(fetched, (f) => f.touched), []),
    ...sourceOf(recent.t === "some", view.t === "some", held),
  };
};
// Which namespace a name means and where its issues live, for a request that only needs to find them (a read).
// A namespace is never deleted, and neither its ID nor its place ever changes, so a copy of any age answers
// this: after the first read in an isolate, locating a namespace costs nothing. (A name that could come to mean
// another namespace, which is what a rename or a restore under the same name would need, has to be bounded here
// first: this is the one place that trusts a copy without looking at its age.) Its state (archived or not) is NOT taken from here: see readNamespace.
export const locateNamespace = async (sought: Sought): Promise<Read<NamespaceView>> => {
  const held = namespaces.get(inPlace(sought.place, names.namespaceName(sought.account_id, sought.namespace)), sought.now);
  const known = held.t === "some" && (held.value.value.status === "active" || held.value.value.status === "archived");
  return known ? { value: held.value.value, touched: [], source: "memory", age_ms: held.value.age_ms } : readNamespace(sought);
};
export const noteNamespace = ({ place, account_id, namespace, view, now }: Readonly<{ place: Place; account_id: names.AccountId; namespace: names.Namespace; view: NamespaceView; now: number }>): void =>
  void learnNamespace(inPlace(place, names.namespaceName(account_id, namespace)), view, now);

// Revocation record. none: unreadable and no copy under an hour old, so the caller answers 503.
// A full record (1,000 revoked ids) is about 100 KB: 16 MB holds 160 of those, or tens of thousands of empty ones.
// `version`: how many times the account's record was written (do/account.ts). Of two copies, the one
// with the greater version is the newer; two of the same version differ only by entries that have expired.
// `name`: what the account is called, for the request's own event: it is in no token (core/token.ts) and this is
// the record every request holds. "" for an account that has none.
export type RevocationRecord = Revocations & Readonly<{ version: number; name: string }>;
const revocations = memo<RevocationRecord>({ budget_bytes: 16 * 1024 * 1024, weigh: (r) => 200 + 100 * r.revoked.length });
const revocationRecord: Decoder<RevocationRecord> = object({ name: str, version: int, revoked_before: int, revoked: array(str) });
const learnRevocations = (key: string, record: RevocationRecord, now: number): RevocationRecord => learn({ held: revocations, key, offered: record, versionOf: (r) => r.version, now });
export const readRevocations = async ({ ctx, place, account_id, now }: Readonly<{ ctx: Ctx; place: Place; account_id: names.AccountId; now: number }>): Promise<Option<Read<RevocationRecord>>> => {
  const held = revocations.get(inPlace(place, account_id), now);
  const recent = fresh(held, trustMs());
  const fetched = recent.t === "some" ? none : await read({ ctx, place, asked: { read: "revocations", account_id }, decoder: revocationRecord });
  const value = map(andThen(fetched, (f) => f.value), (r) => learnRevocations(inPlace(place, account_id), r, now));
  behind({
    ctx,
    record: `revocations:${inPlace(place, account_id)}`,
    age_ms: ageOf(held),
    trust_ms: trustMs(),
    now,
    refresh: async () => {
      const again = await readAt({ ctx, place, asked: { read: "revocations", account_id }, decoder: revocationRecord, site: "config", bound_ms: P.LIMITS.rpc_flags_fill_ms });
      return map(andThen(again, (f) => f.value), (r) => learnRevocations(inPlace(place, account_id), r, now));
    },
  });
  const checked = map(recent.t === "some" ? recent : value.t === "some" ? value : fresh(held, 3_600_000), (r): Read<RevocationRecord> => ({
    value: r,
    touched: getOr(map(fetched, (f) => f.touched), []),
    ...sourceOf(recent.t === "some", value.t === "some", held),
  }));
  // What this request checked the token against. A revoked token that was accepted shows here as an old copy.
  annotate("revocations", match(checked, {
    some: (r) => ({ "revocations.source": r.source, "revocations.age_ms": r.age_ms, "revocations.count": r.value.revoked.length }),
    none: () => ({ "revocations.source": "none", "revocations.age_ms": -1, "revocations.count": 0 }),
  }));
  return checked;
};
// Whether this isolate holds a copy of the account's revocation record recent enough to decide by: a request
// that finds one does not wait for `readRevocations`.
export const trustsRevocations = ({ place, account_id, now }: Readonly<{ place: Place; account_id: names.AccountId; now: number }>): boolean =>
  fresh(revocations.get(inPlace(place, account_id), now), trustMs()).t === "some";
export const noteRevocations = ({ place, account_id, record, now }: Readonly<{ place: Place; account_id: names.AccountId; record: RevocationRecord; now: number }>): void =>
  void learnRevocations(inPlace(place, account_id), record, now);

// ---- feature-flag records (core/flags.ts, docs/flags.md) ---------------------------------------------------
// Read on every authenticated request, so they never fail one and never hold one up for long:
//   this isolate's copy, when it is at most LIMITS.trust_ms old       "fresh"
//     (and once it is LIMITS.refresh_after_ms old it is read again behind the answer: see `behind`)
//   else the cached entrypoint, waited for LIMITS.rpc_flags_ms at most      "cache"
//   else this isolate's copy, however old                                    "stale"
//   else nothing: the caller decides every flag without the record          a reason
// A read the request stopped waiting for carries on behind the answer (waitUntil, LIMITS.rpc_flags_fill_ms
// at most) and fills this isolate's copy for the next request. An isolate never replaces what it holds with
// an older version: the cache may briefly answer with less than an isolate has already seen.
type Missed = "timeout" | "error" | "undecodable";
type Held<T> = Readonly<{ t: "held"; value: T; source: "fresh" | "cache" | "stale"; touched: Touched }> | Readonly<{ t: "missed"; reason: Missed; touched: Touched }>;
const misses = memo<Missed>({ budget_bytes: 256 * 1024, weigh: () => 64 });
type Loading<T> = Readonly<{ ctx: Ctx; place: Place; asked: Asked; decoder: Decoder<T>; site: Site; held: Memo<T>; key: string; newest: (held: T, read: T) => T; now: number }>;
const load = async <T>({ ctx, place, asked, decoder, site, held: memory, key, newest: keep, now }: Loading<T>): Promise<Held<T>> => {
  const held = memory.get(key, now);
  const recent = fresh(held, trustMs());
  // Filled inside the read itself, so a read nobody waits for (any longer) still leaves its answer behind.
  const fill = () =>
    readAt({ ctx, place, asked, decoder, site, bound_ms: P.LIMITS.rpc_flags_fill_ms }).then((fetched) => {
      const kept = map(andThen(fetched, (f) => f.value), (value) => getOr(map(memory.get(key, now), (h) => keep(h.value, value)), value));
      map(kept, (value) => memory.set(key, value, now));
      return { fetched, kept };
    });
  behind({ ctx, record: `${asked.read}:${key}`, age_ms: ageOf(held), trust_ms: trustMs(), now, refresh: fill });
  const reading = async (): Promise<Held<T>> => {
    const filling = fill();
    const waited = await bounded(filling, P.LIMITS.rpc_flags_ms);
    (waited.t === "none" ? [filling] : []).forEach((pending) => ctx.waitUntil(pending));
    const touched = getOr(andThen(waited, (w) => map(w.fetched, (f) => f.touched)), []);
    const read_now = andThen(waited, (w) => w.kept);
    const reason: Missed = waited.t === "none" ? "timeout" : waited.value.fetched.t === "none" ? "error" : "undecodable";
    return read_now.t === "some" ? { t: "held", value: read_now.value, source: "cache", touched } : held.t === "some" ? { t: "held", value: held.value.value, source: "stale", touched } : { t: "missed", reason, touched };
  };
  // A read that just went unanswered is not waited for again by every request behind it: for as long as the
  // read behind the answer may still be running, requests go straight to the old copy or to no record.
  const missed = fresh(misses.get(key, now), P.LIMITS.rpc_flags_fill_ms);
  const waiting = async (): Promise<Held<T>> => {
    const outcome = await reading();
    (outcome.t === "held" && outcome.source === "cache" ? [] : [outcome]).forEach(() => misses.set(key, outcome.t === "missed" ? outcome.reason : "timeout", now));
    return outcome;
  };
  const unwaited = (reason: Missed): Held<T> => (held.t === "some" ? { t: "held", value: held.value.value, source: "stale", touched: [] } : { t: "missed", reason, touched: [] });
  return recent.t === "some" ? { t: "held", value: recent.value, source: "fresh", touched: [] } : missed.t === "some" ? unwaited(missed.value) : waiting();
};

const encodedBytes = (u: unknown): number => 200 + 2 * JSON.stringify(u).length;
// One entry: the global ruleset, at most 256 KiB encoded.
const rulesets = memo<F.Ruleset>({ budget_bytes: 1024 * 1024, weigh: encodedBytes });
const RULESET_KEY = "flags";
// `ruleset`: a ruleset some operator wrote. `defaults`: there is none to apply, and `reason` says why:
// never_written is the ordinary state before the first write, the other three are trouble.
export type Loaded =
  | Readonly<{ t: "ruleset"; version: number; source: "fresh" | "cache" | "stale" }>
  | Readonly<{ t: "defaults"; reason: Missed | "never_written" }>;
export type LoadedRuleset = Readonly<{ loaded: Loaded; ruleset: Option<F.Ruleset>; touched: Touched }>;
export const loadRuleset = async (ctx: Ctx, now: number): Promise<LoadedRuleset> => {
  const got = await load({ ctx, place: ANYWHERE, asked: { read: "flags" }, decoder: F.rulesetOf, site: "flags", held: rulesets, key: RULESET_KEY, newest: F.storeStep, now });
  switch (got.t) {
    case "held":
      return got.value.version > 0
        ? { loaded: { t: "ruleset", version: got.value.version, source: got.source }, ruleset: some(got.value), touched: got.touched }
        : { loaded: { t: "defaults", reason: "never_written" }, ruleset: none, touched: got.touched };
    case "missed":
      return { loaded: { t: "defaults", reason: got.reason }, ruleset: none, touched: got.touched };
  }
};
// The isolate that wrote a ruleset holds it at once, as a reader and as the ruleset's own route (`direct`:
// its age is left alone, so a write never extends how long that route trusts what it holds).
export const noteRuleset = (ruleset: F.Ruleset, now: number): void => {
  rulesets.set(RULESET_KEY, getOr(map(rulesets.get(RULESET_KEY, now), (h) => F.storeStep(h.value, ruleset)), ruleset), now);
  direct.read = map(direct.read, (held) => ({ ruleset: F.storeStep(held.ruleset, ruleset), at: held.at }));
};
// The fault rules this isolate may act on now: those of the ruleset it holds, if it read that at most
// LIMITS.trust_ms ago. An older copy, or none, is no rules at all: when the record cannot be read, nothing is
// injected. Asking costs no read and no wait.
export const heldFaults = (now: number): readonly FaultRule[] => getOr(map(fresh(rulesets.get(RULESET_KEY, now), P.LIMITS.trust_ms), (ruleset) => rulesIn(ruleset.faults)), []);

// A full record is 16 KiB encoded: 4 MiB holds about 120 of those, or thousands of empty ones.
const overrides = memo<F.Overrides>({ budget_bytes: 4 * 1024 * 1024, weigh: (o) => encodedBytes(F.overridesJson(o)) });
const newerOverrides = (held: F.Overrides, read_now: F.Overrides): F.Overrides => (read_now.version >= held.version ? read_now : held);
export type LoadedOverrides = Readonly<{ t: "overrides"; version: number; source: "fresh" | "cache" | "stale" }> | Readonly<{ t: "defaults"; reason: Missed | "never_written" }>;
export type LoadedAccount = Readonly<{ loaded: LoadedOverrides; overrides: Option<F.Overrides>; touched: Touched }>;
export const loadOverrides = async ({ ctx, place, account_id, now }: Readonly<{ ctx: Ctx; place: Place; account_id: names.AccountId; now: number }>): Promise<LoadedAccount> => {
  const got = await load({ ctx, place, asked: { read: "overrides", account_id }, decoder: F.overridesOf, site: "overrides", held: overrides, key: inPlace(place, account_id), newest: newerOverrides, now });
  switch (got.t) {
    case "held":
      return got.value.version > 0
        ? { loaded: { t: "overrides", version: got.value.version, source: got.source }, overrides: some(got.value), touched: got.touched }
        : { loaded: { t: "defaults", reason: "never_written" }, overrides: none, touched: got.touched };
    case "missed":
      return { loaded: { t: "defaults", reason: got.reason }, overrides: none, touched: got.touched };
  }
};
export const noteOverrides = ({ place, account_id, record, now }: Readonly<{ place: Place; account_id: names.AccountId; record: F.Overrides; now: number }>): void =>
  overrides.set(inPlace(place, account_id), getOr(map(overrides.get(inPlace(place, account_id), now), (h) => newerOverrides(h.value, record)), record), now);
