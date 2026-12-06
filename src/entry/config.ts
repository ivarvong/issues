// ConfigEntry: the cached read path to the control plane (static stability). Pool records, namespace
// records and revocation records are read here through Workers Cache, never by calling a per-account or
// per-namespace object from a request path. Every header is derived from a written staleness bound.
//
//   GET  /config?read=pool&pool=…&version=…            that version or newer  max-age=31536000, immutable
//   GET  /config?read=namespace&account=…&namespace=…  namespace record       settings.ts CACHE_NAMESPACE; not found: max-age=5
//   GET  /config?read=revocations&account=…            revocation record      settings.ts CACHE_REVOCATIONS
// Each ends with &jurisdiction=…&location_hint=…: the place is part of the cache key.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Aged } from "../cache.ts";
import { memo, fresh } from "../cache.ts";
import type { Decoder } from "../core/decode.ts";
import { array, bool, int, intOf, json, object, oneOf, str } from "../core/decode.ts";
import * as names from "../core/names.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, lookup, map, match, none, option, some } from "../core/option.ts";
import * as P from "../core/pool.ts";
import type { Revocations } from "../core/token.ts";
import type { Touched } from "../core/types.ts";
import { poolRecordOf } from "../do/account-config.ts";
import type { Place } from "../core/token.ts";
import { ANYWHERE, jurisdictionOf, locationOf } from "../core/token.ts";
import { bounded, cachedFetch, call, named, origin, placeFrom, stubOf } from "../rpc.ts";
import { cachePolicy, forgetMode, memoMs } from "../settings.ts";
import { annotate } from "../telemetry.ts";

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
const config = (ctx: Ctx, place: Place, account: names.Account) => stubOf({ namespace: ctx.exports.AccountConfigDO, place, name: names.accountName(account), bound_ms: P.LIMITS.rpc_config_ms });

const servePool = async ({ ctx, place, pool, version }: Readonly<{ ctx: Ctx; place: Place; pool: string; version: Option<number> }>): Promise<Response> => {
  const account = names.poolAccount(pool);
  const answer = account.t === "some" ? await call("config.source", () => config(ctx, place, account.value).getPool({ pool }), P.LIMITS.rpc_config_ms) : none;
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

const serveNamespace = async ({ ctx, place, account, namespace }: Readonly<{ ctx: Ctx; place: Place; account: Option<names.Account>; namespace: Option<names.Namespace> }>): Promise<Response> => {
  const name = andThen(account, (a) => map(namespace, (n) => names.namespaceName(a, n)));
  const answer =
    name.t === "some"
      ? await call("config.source", () => stubOf({ namespace: ctx.exports.NamespaceDO, place, name: name.value, bound_ms: P.LIMITS.rpc_entity_ms }).get(), P.LIMITS.rpc_entity_ms)
      : none;
  const tag = getOr(map(name, tagOf), "");
  return match(answer, {
    none: unavailable,
    some: (a) =>
      a.entity.t === "some" && a.entity.value.data.t === "namespace"
        ? reply({ status: 200, body: { exists: true, archived: a.entity.value.data.archived, jurisdiction: a.entity.value.data.place.jurisdiction, location_hint: a.entity.value.data.place.location_hint }, cache: cachePolicy("CACHE_NAMESPACE"), tag, touched: a.touched })
        : reply({ status: 404, body: { exists: false, archived: false, jurisdiction: "", location_hint: "" }, cache: NAMESPACE_MISSING, tag, touched: a.touched }),
  });
};

const serveRevocations = async (ctx: Ctx, place: Place, account: Option<names.Account>): Promise<Response> => {
  const answer = account.t === "some" ? await call("config.source", () => config(ctx, place, account.value).getRevocations(), P.LIMITS.rpc_config_ms) : none;
  return match(answer, {
    none: unavailable,
    some: (a) => reply({ status: 200, body: { revoked_before: a.revoked_before, revoked: a.revoked }, cache: cachePolicy("CACHE_REVOCATIONS"), tag: revocationsTag(getOr<string>(account, "")), touched: a.touched }),
  });
};

// What each read takes, besides `read` itself and the place. Strict, like the list URL: every read has one
// spelling, so a name this code does not know, a missing one or a repeated one is a path it cannot read.
const TAKES: Readonly<Record<string, readonly string[]>> = { pool: ["pool", "version"], namespace: ["account", "namespace"], revocations: ["account"] };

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
export const namespaceTag = (account: names.Account, namespace: names.Namespace): string => tagOf(names.namespaceName(account, namespace));
export const revocationsTag = (account: string): string => `revocations:${account}`;
export const forget = async (ctx: Ctx, tag: string): Promise<void> => {
  const started = Date.now();
  const purged = await call("config.purge", () => ctx.exports.ConfigEntry.forget({ tags: [tag] }), P.LIMITS.rpc_config_ms);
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
    return getOr(await bounded(purging, P.LIMITS.rpc_config_ms), { success: false, errors: "timeout" });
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
        return origin({ read: "pool", place, work: () => servePool({ ctx: this.ctx, place, pool: at("pool"), version: intOf(at("version")) }) });
      case "GET namespace":
        return origin({ read: "namespace", place, work: () => serveNamespace({ ctx: this.ctx, place, account: names.account(at("account")), namespace: names.namespace(at("namespace")) }) });
      case "GET revocations":
        return origin({ read: "revocations", place, work: () => serveRevocations(this.ctx, place, names.account(at("account"))) });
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
const touchOf: Decoder<Touched> = (u) =>
  map(array(object({ cls: oneOf(["issue", "namespace", "shard", "config"]), name: str }))(u), (ts) => ts.map((t) => ({ ...t, via: "cache_miss" as const })));

// A response served from cache touched nothing: its recorded touches belong to the request that filled it.
const CACHED = ["HIT", "STALE", "UPDATING"];

// The canonical config URL. It is the whole cache key: named parameters in one fixed order (see TAKES).
type Asked =
  | Readonly<{ read: "pool"; pool: string; version: number }>
  | Readonly<{ read: "namespace"; account: names.Account; namespace: names.Namespace }>
  | Readonly<{ read: "revocations"; account: names.Account }>;
type Pairs = readonly (readonly [string, Option<string>])[];
const own = (asked: Asked): Pairs => {
  switch (asked.read) {
    case "pool":
      return [["pool", some(asked.pool)], ["version", some(String(asked.version))]];
    case "namespace":
      return [["account", some(asked.account)], ["namespace", some(asked.namespace)]];
    case "revocations":
      return [["account", some(asked.account)]];
  }
};
const urlOf = (asked: Asked, place: Place): string =>
  `https://config.internal/config?${named([["read", some(asked.read)], ...own(asked), ["jurisdiction", some(place.jurisdiction)], ["location_hint", some(place.location_hint)]])}`;

const read = async <T>({ ctx, place, asked, decoder }: Readonly<{ ctx: Ctx; place: Place; asked: Asked; decoder: Decoder<T> }>): Promise<Option<Fetched<T>>> => {
  const res = await cachedFetch({ site: "config", read: asked.read, place, work: () => ctx.exports.ConfigEntry.fetch(new Request(urlOf(asked, place))), bound_ms: P.LIMITS.rpc_config_ms });
  const text = res.t === "some" ? await bounded(res.value.text(), P.LIMITS.rpc_config_ms) : none;
  return res.t === "some" && text.t === "some" && res.value.status !== 503
    ? some({
        status: res.value.status,
        value: andThen(json(text.value), decoder),
        touched: CACHED.includes(getOr(option(res.value.headers.get("cf-cache-status")), ""))
          ? []
          : getOr(andThen(andThen(option(res.value.headers.get("x-touched")), json), touchOf), []),
      })
    : none;
};

// What this isolate remembers is remembered per jurisdiction: the same name elsewhere is another thing.
const inPlace = (place: Place, key: string): string => `${place.jurisdiction}|${key}`;
// `source`: where the value came from. memory: this isolate's copy, within the staleness bound. config: read
// now (through the edge cache). stale: config was unreadable and an older copy was used. default: nothing held.
export type Source = "memory" | "config" | "stale" | "default";
export type Read<T> = Readonly<{ value: T; touched: Touched; source: Source; age_ms: number }>;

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
  const fetched = await read({ ctx, place, asked: { read: "pool", pool, version }, decoder: poolRecordOf });
  const value = andThen(fetched, (f) => f.value);
  map(newest(value, map(pools.get(inPlace(place, pool), now), (h) => h.value)), (record) => pools.set(inPlace(place, pool), record, now));
  return map(value, (record) => ({ value: record, touched: getOr(map(fetched, (f) => f.touched), []), source: "config", age_ms: 0 }));
};

// Namespace record. "unknown": config is unreachable and nothing recent is held.
export type NamespaceStatus = "active" | "archived" | "missing" | "unknown";
// What the gateway needs to know about a namespace: whether it takes writes, and where it lives.
// `place`: where the namespace's issues and shards live. It never changes once the namespace exists.
export type NamespaceView = Readonly<{ status: NamespaceStatus; place: Place }>;
// Unreadable and nothing recent held. Writes are refused (503). Lists are still served, at the degraded lifetime
// (see entry/gateway.ts `list`).
const UNKNOWN: NamespaceView = { status: "unknown", place: ANYWHERE };
// How stale a namespace record or a revocation list may be: an archive or a revocation is in force
// everywhere within this memo's lifetime plus the edge cache's behind it (see settings.ts).
const sourceOf = <V>(recent: boolean, read_now: boolean, held: Option<Aged<V>>): Readonly<{ source: Source; age_ms: number }> => ({
  source: recent ? "memory" : read_now ? "config" : held.t === "some" ? "stale" : "default",
  age_ms: read_now && !recent ? 0 : getOr(map(held, (h) => h.age_ms), 0),
});
const namespaces = memo<NamespaceView>({ budget_bytes: 4 * 1024 * 1024, weigh: () => 200 });
const namespaceRecord = object({ exists: bool, archived: bool, jurisdiction: jurisdictionOf, location_hint: locationOf });
type Sought = Readonly<{ ctx: Ctx; place: Place; account: names.Account; namespace: names.Namespace; now: number }>;
export const readNamespace = async ({ ctx, place, account, namespace, now }: Sought): Promise<Read<NamespaceView>> => {
  const key = inPlace(place, names.namespaceName(account, namespace));
  const held = namespaces.get(key, now);
  const recent = held.t === "some" && held.value.age_ms <= memoMs() ? some(held.value.value) : none;
  const fetched = recent.t === "some" ? none : await read({ ctx, place, asked: { read: "namespace", account, namespace }, decoder: namespaceRecord });
  const view = andThen(fetched, (f) =>
    map(f.value, (r): NamespaceView => ({ status: !r.exists ? "missing" : r.archived ? "archived" : "active", place: { jurisdiction: r.jurisdiction, location_hint: r.location_hint } })),
  );
  map(view, (v) => namespaces.set(key, v, now));
  return {
    value: getOr(recent.t === "some" ? recent : view.t === "some" ? view : fresh(held, 3_600_000), UNKNOWN),
    touched: getOr(map(fetched, (f) => f.touched), []),
    ...sourceOf(recent.t === "some", view.t === "some", held),
  };
};
// Where a namespace's issues live, for a request that only needs to find them (a read). A namespace is never
// deleted and its place never changes, so a copy of any age answers this: after the first read in an isolate,
// locating a namespace costs nothing. Its state (archived or not) is NOT taken from here: see readNamespace.
export const locateNamespace = async (sought: Sought): Promise<Read<NamespaceView>> => {
  const held = namespaces.get(inPlace(sought.place, names.namespaceName(sought.account, sought.namespace)), sought.now);
  const known = held.t === "some" && (held.value.value.status === "active" || held.value.value.status === "archived");
  return known ? { value: held.value.value, touched: [], source: "memory", age_ms: held.value.age_ms } : readNamespace(sought);
};
export const noteNamespace = ({ place, account, namespace, view, now }: Readonly<{ place: Place; account: names.Account; namespace: names.Namespace; view: NamespaceView; now: number }>): void =>
  namespaces.set(inPlace(place, names.namespaceName(account, namespace)), view, now);

// Revocation record. none: unreadable and no copy under an hour old, so the caller answers 503.
// A full record (1,000 revoked ids) is about 100 KB: 16 MB holds 160 of those, or tens of thousands of empty ones.
const revocations = memo<Revocations>({ budget_bytes: 16 * 1024 * 1024, weigh: (r) => 200 + 100 * r.revoked.length });
const revocationRecord: Decoder<Revocations> = object({ revoked_before: int, revoked: array(str) });
export const readRevocations = async ({ ctx, place, account, now }: Readonly<{ ctx: Ctx; place: Place; account: names.Account; now: number }>): Promise<Option<Read<Revocations>>> => {
  const held = revocations.get(inPlace(place, account), now);
  const recent = fresh(held, memoMs());
  const fetched = recent.t === "some" ? none : await read({ ctx, place, asked: { read: "revocations", account }, decoder: revocationRecord });
  const value = andThen(fetched, (f) => f.value);
  map(value, (r) => revocations.set(inPlace(place, account), r, now));
  const checked = map(recent.t === "some" ? recent : value.t === "some" ? value : fresh(held, 3_600_000), (r): Read<Revocations> => ({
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
export const noteRevocations = ({ place, account, record, now }: Readonly<{ place: Place; account: names.Account; record: Revocations; now: number }>): void =>
  revocations.set(inPlace(place, account), record, now);
