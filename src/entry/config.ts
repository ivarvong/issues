// ConfigEntry: the cached read path to the control plane (static stability). Pool records, namespace
// records and revocation records are read here through Workers Cache, never by calling a per-account or
// per-namespace object from a request path. Every header is derived from a written staleness bound.
//
//   GET  /pool/{pool}/{version}   that version or newer max-age=31536000, immutable
//   GET  /namespace/{account}/{namespace}           namespace record      max-age=60, swr=300, sie=3600; not found: max-age=5
//   GET  /revocations/{account}       revocation record     max-age=30, swr=30, sie=3600
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Aged } from "../cache.ts";
import { memo, fresh } from "../cache.ts";
import type { Decoder } from "../core/decode.ts";
import { array, bool, int, intOf, json, object, oneOf, str } from "../core/decode.ts";
import * as names from "../core/names.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, head, map, match, none, option, some } from "../core/option.ts";
import * as P from "../core/pool.ts";
import type { Revocations } from "../core/token.ts";
import type { Touched } from "../core/types.ts";
import { poolRecordOf } from "../do/account-config.ts";
import type { Place } from "../core/token.ts";
import { ANYWHERE, jurisdictionOf, locationOf } from "../core/token.ts";
import { bounded, call, placeFrom, placeQuery, stubOf } from "../rpc.ts";
import { annotate } from "../telemetry.ts";

const POOL_VERSION = "max-age=31536000, immutable";
const NAMESPACE_FOUND = "max-age=5, stale-if-error=3600";
const NAMESPACE_MISSING = "max-age=5";
const REVOCATIONS = "max-age=5, stale-if-error=3600";

const reply = (status: number, body: unknown, cache: string, tag: string, touched: Touched): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": cache, "cache-tag": tag, "x-touched": JSON.stringify(touched) },
  });
// An error must say no-store: a response without Cache-Control is cached heuristically.
const unavailable = (): Response => new Response("{}", { status: 503, headers: { "cache-control": "no-store" } });

type Ctx = ExecutionContext;
const config = (ctx: Ctx, place: Place, account: names.Account) => stubOf(ctx.exports.AccountConfigDO, place, names.accountName(account), P.LIMITS.rpc_config_ms);

const servePool = async (ctx: Ctx, place: Place, pool: string, version: Option<number>): Promise<Response> => {
  const account = names.poolAccount(pool);
  const answer = account.t === "some" ? await call("config.source", () => config(ctx, place, account.value).getPool({ pool }), P.LIMITS.rpc_config_ms) : none;
  return match(answer, {
    none: unavailable,
    some: (a) =>
      match(version, {
        none: unavailable,
        // A versioned read answers with that version or a newer one, and then never changes.
        some: (v) => (a.record.version >= v ? reply(200, a.record, POOL_VERSION, `pool:${pool}`, a.touched) : unavailable()),
      }),
  });
};

const serveNamespace = async (ctx: Ctx, place: Place, account: Option<names.Account>, namespace: Option<names.Namespace>): Promise<Response> => {
  const name = andThen(account, (a) => map(namespace, (n) => names.namespaceName(a, n)));
  const answer =
    name.t === "some"
      ? await call("config.source", () => stubOf(ctx.exports.NamespaceDO, place, name.value, P.LIMITS.rpc_entity_ms).get(), P.LIMITS.rpc_entity_ms)
      : none;
  const tag = `namespace:${getOr(name, "")}`;
  return match(answer, {
    none: unavailable,
    some: (a) =>
      a.entity.t === "some" && a.entity.value.data.t === "namespace"
        ? reply(200, { exists: true, archived: a.entity.value.data.archived, list_max_age: a.entity.value.data.list_max_age, jurisdiction: a.entity.value.data.place.jurisdiction, location_hint: a.entity.value.data.place.location_hint }, NAMESPACE_FOUND, tag, a.touched)
        : reply(404, { exists: false, archived: false, list_max_age: 0, jurisdiction: "", location_hint: "" }, NAMESPACE_MISSING, tag, a.touched),
  });
};

const serveRevocations = async (ctx: Ctx, place: Place, account: Option<names.Account>): Promise<Response> => {
  const answer = account.t === "some" ? await call("config.source", () => config(ctx, place, account.value).getRevocations(), P.LIMITS.rpc_config_ms) : none;
  return match(answer, {
    none: unavailable,
    some: (a) => reply(200, { revoked_before: a.revoked_before, revoked: a.revoked }, REVOCATIONS, `revocations:${getOr<string>(account, "")}`, a.touched),
  });
};

export class ConfigEntry extends WorkerEntrypoint {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const place = placeFrom(url);
    const parts = url.pathname.split("/").slice(1).map(decodeURIComponent);
    const at = (i: number): string => getOr(head(parts.slice(i)), "");
    const route = `${request.method} ${at(0)} ${parts.length}`;
    annotate("config.read", { route });
    switch (route) {
      case "GET pool 3":
        return servePool(this.ctx, place, at(1), intOf(at(2)));
      case "GET namespace 3":
        return serveNamespace(this.ctx, place, names.account(at(1)), names.namespace(at(2)));
      case "GET revocations 2":
        return serveRevocations(this.ctx, place, names.account(at(1)));
      default:
        return new Response("{}", { status: 404, headers: { "cache-control": "no-store" } });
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

const read = async <T>(ctx: Ctx, place: Place, path: string, d: Decoder<T>): Promise<Option<Fetched<T>>> => {
  const res = await call("config", () => ctx.exports.ConfigEntry.fetch(new Request(`https://config.internal${path}${placeQuery(place)}`)), P.LIMITS.rpc_config_ms);
  const text = res.t === "some" ? await bounded(res.value.text(), P.LIMITS.rpc_config_ms) : none;
  return res.t === "some" && text.t === "some" && res.value.status !== 503
    ? some({
        status: res.value.status,
        value: andThen(json(text.value), d),
        touched: CACHED.includes(getOr(option(res.value.headers.get("cf-cache-status")), ""))
          ? []
          : getOr(andThen(andThen(option(res.value.headers.get("x-touched")), json), touchOf), []),
      })
    : none;
};

const seg = encodeURIComponent;
// What this isolate remembers is remembered per jurisdiction: the same name elsewhere is another thing.
const inPlace = (place: Place, key: string): string => `${place.jurisdiction}|${key}`;
// `source`: where the value came from. memory: this isolate's copy, within the staleness bound. config: read
// now (through the edge cache). stale: config was unreadable and an older copy was used. default: nothing held.
export type Source = "memory" | "config" | "stale" | "default";
export type Read<T> = Readonly<{ value: T; touched: Touched; source: Source; age_ms: number }>;

// Pool record: memory, then the cached entrypoint, then stale memory, then the built-in default.
// A stale record is always safe for writers, and the version echo makes it safe for listers.
const pools = memo<P.PoolRecord>(2_000);
const newest = (a: Option<P.PoolRecord>, b: Option<P.PoolRecord>): Option<P.PoolRecord> =>
  a.t === "some" && b.t === "some" ? some(a.value.version >= b.value.version ? a.value : b.value) : a.t === "some" ? a : b;

// The version echo, for writers: a shard said the pool is at `version`. If this isolate holds less, read that
// version (its own cache key, so a stale entry for the unversioned path cannot answer).
// Answers whether it learned a newer record.
export const followPool = async (ctx: Ctx, place: Place, pool: string, version: number, now: number): Promise<boolean> => {
  const held = getOr(map(pools.get(inPlace(place, pool), now), (h) => h.value.version), 0);
  const newer = version > held ? await readPoolVersion(ctx, place, pool, version, now) : none;
  return newer.t === "some";
};
export const readPool = (_ctx: Ctx, place: Place, pool: string, now: number): Promise<Read<P.PoolRecord>> => {
  // No read (#5). A pool that never grew has the default record, and a pool that grew says so: every shard
  // echoes the pool's version on every answer, and followPool reads that version. So this isolate holds
  // either what an echo taught it or the default, which is the oldest record and safe for the same reason
  // any stale record is: writers may use it, and listers are corrected by the echo.
  const held = map(pools.get(inPlace(place, pool), now), (h) => h.value);
  map(held, (record) => pools.set(inPlace(place, pool), record, now)); // keep what is in use from ageing out
  return Promise.resolve({ value: getOr(held, P.defaultRecord(pool)), touched: [], source: held.t === "some" ? "memory" : "default", age_ms: 0 });
};

export const readPoolVersion = async (ctx: Ctx, place: Place, pool: string, version: number, now: number): Promise<Option<Read<P.PoolRecord>>> => {
  const fetched = await read(ctx, place, `/pool/${seg(pool)}/${version}`, poolRecordOf);
  const value = andThen(fetched, (f) => f.value);
  map(newest(value, map(pools.get(inPlace(place, pool), now), (h) => h.value)), (record) => pools.set(inPlace(place, pool), record, now));
  return map(value, (record) => ({ value: record, touched: getOr(map(fetched, (f) => f.touched), []), source: "config", age_ms: 0 }));
};

// Namespace record. "unknown": config is unreachable and nothing recent is held.
export type NamespaceStatus = "active" | "archived" | "missing" | "unknown";
// What the gateway needs to know about a namespace: whether it takes writes, and how long its lists may be cached.
// `place`: where the namespace's issues and shards live. It never changes once the namespace exists.
export type NamespaceView = Readonly<{ status: NamespaceStatus; list_max_age: number; place: Place }>;
// Unreadable and nothing recent held. Writes are refused (503). Lists are still served, at the degraded lifetime.
const UNKNOWN: NamespaceView = { status: "unknown", list_max_age: P.LIMITS.list_max_age_degraded_s, place: ANYWHERE };
// How stale a namespace record or a revocation list may be: an archive or a revocation is in force
// everywhere within twice this (this memo, then the edge cache behind it).
const STALE_MS = 5_000;
const sourceOf = <V>(recent: boolean, read_now: boolean, held: Option<Aged<V>>): Readonly<{ source: Source; age_ms: number }> => ({
  source: recent ? "memory" : read_now ? "config" : held.t === "some" ? "stale" : "default",
  age_ms: read_now && !recent ? 0 : getOr(map(held, (h) => h.age_ms), 0),
});
const namespaces = memo<NamespaceView>(10_000);
const namespaceRecord = object({ exists: bool, archived: bool, list_max_age: int, jurisdiction: jurisdictionOf, location_hint: locationOf });
export const readNamespace = async (ctx: Ctx, place: Place, account: names.Account, namespace: names.Namespace, now: number): Promise<Read<NamespaceView>> => {
  const key = inPlace(place, names.namespaceName(account, namespace));
  const held = namespaces.get(key, now);
  const recent = held.t === "some" && held.value.age_ms <= STALE_MS ? some(held.value.value) : none;
  const fetched = recent.t === "some" ? none : await read(ctx, place, `/namespace/${seg(account)}/${seg(namespace)}`, namespaceRecord);
  const view = andThen(fetched, (f) =>
    map(f.value, (r): NamespaceView => ({ status: !r.exists ? "missing" : r.archived ? "archived" : "active", list_max_age: r.list_max_age, place: { jurisdiction: r.jurisdiction, location_hint: r.location_hint } })),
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
export const locateNamespace = async (ctx: Ctx, place: Place, account: names.Account, namespace: names.Namespace, now: number): Promise<Read<NamespaceView>> => {
  const held = namespaces.get(inPlace(place, names.namespaceName(account, namespace)), now);
  const known = held.t === "some" && (held.value.value.status === "active" || held.value.value.status === "archived");
  return known ? { value: held.value.value, touched: [], source: "memory", age_ms: held.value.age_ms } : readNamespace(ctx, place, account, namespace, now);
};
export const noteNamespace = (place: Place, account: names.Account, namespace: names.Namespace, view: NamespaceView, now: number): void =>
  namespaces.set(inPlace(place, names.namespaceName(account, namespace)), view, now);

// Revocation record. none: unreadable and no copy under an hour old, so the caller answers 503.
const revocations = memo<Revocations>(10_000);
const revocationRecord: Decoder<Revocations> = object({ revoked_before: int, revoked: array(str) });
export const readRevocations = async (ctx: Ctx, place: Place, account: names.Account, now: number): Promise<Option<Read<Revocations>>> => {
  const held = revocations.get(inPlace(place, account), now);
  const recent = fresh(held, STALE_MS);
  const fetched = recent.t === "some" ? none : await read(ctx, place, `/revocations/${seg(account)}`, revocationRecord);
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
export const noteRevocations = (place: Place, account: names.Account, r: Revocations, now: number): void => revocations.set(inPlace(place, account), r, now);
