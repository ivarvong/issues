// ConfigEntry: the cached read path to the control plane (static stability). Pool records, namespace
// records and revocation records are read here through Workers Cache, never by calling a per-account or
// per-namespace object from a request path. Every header is derived from a written staleness bound.
//
//   GET  /pool/{pool}             current record        max-age=3600, swr=86400, sie=604800 (version echo corrects it)
//   GET  /pool/{pool}/{version}   that version or newer max-age=31536000, immutable
//   GET  /ns/{acc}/{ns}           namespace record      max-age=60, swr=300, sie=3600; not found: max-age=5
//   GET  /revocations/{acc}       revocation record     max-age=30, swr=30, sie=3600
//   POST /purge/{tag}             purge this entrypoint's cache by tag (purge is per entrypoint), best effort
import { WorkerEntrypoint } from "cloudflare:workers";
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
import { bounded, within } from "../rpc.ts";
import { annotate } from "../telemetry.ts";

const POOL_CURRENT = "max-age=3600, stale-while-revalidate=86400, stale-if-error=604800";
const POOL_VERSION = "max-age=31536000, immutable";
const NS_FOUND = "max-age=60, stale-while-revalidate=300, stale-if-error=3600";
const NS_MISSING = "max-age=5";
const REVOCATIONS = "max-age=30, stale-while-revalidate=30, stale-if-error=3600";

const reply = (status: number, body: unknown, cache: string, tag: string, touched: Touched): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": cache, "cache-tag": tag, "x-touched": JSON.stringify(touched) },
  });
// An error must say no-store: a response without Cache-Control is cached heuristically.
const unavailable = (): Response => new Response("{}", { status: 503, headers: { "cache-control": "no-store" } });

type Ctx = ExecutionContext;
const config = (ctx: Ctx, acc: names.Acc) => ctx.exports.AccountConfigDO.getByName(names.accountName(acc), within(P.LIMITS.rpc_config_ms));

const servePool = async (ctx: Ctx, pool: string, version: Option<number>): Promise<Response> => {
  const acc = names.poolAcc(pool);
  const answer = acc.t === "some" ? await bounded(config(ctx, acc.value).getPool({ pool }), P.LIMITS.rpc_config_ms) : none;
  return match(answer, {
    none: unavailable,
    some: (a) =>
      match(version, {
        none: () => reply(200, a.record, POOL_CURRENT, `pool:${pool}`, a.touched),
        // A versioned read answers with that version or a newer one, and then never changes.
        some: (v) => (a.record.version >= v ? reply(200, a.record, POOL_VERSION, `pool:${pool}`, a.touched) : unavailable()),
      }),
  });
};

const serveNamespace = async (ctx: Ctx, acc: Option<names.Acc>, ns: Option<names.Ns>): Promise<Response> => {
  const name = andThen(acc, (a) => map(ns, (n) => names.nsName(a, n)));
  const answer =
    name.t === "some"
      ? await bounded(ctx.exports.NamespaceDO.getByName(name.value, within(P.LIMITS.rpc_entity_ms)).get(), P.LIMITS.rpc_entity_ms)
      : none;
  const tag = `ns:${getOr(name, "")}`;
  return match(answer, {
    none: unavailable,
    some: (a) =>
      a.entity.t === "some" && a.entity.value.data.t === "ns"
        ? reply(200, { exists: true, archived: a.entity.value.data.archived, list_max_age: a.entity.value.data.list_max_age }, NS_FOUND, tag, a.touched)
        : reply(404, { exists: false, archived: false, list_max_age: 0 }, NS_MISSING, tag, a.touched),
  });
};

const serveRevocations = async (ctx: Ctx, acc: Option<names.Acc>): Promise<Response> => {
  const answer = acc.t === "some" ? await bounded(Promise.resolve(config(ctx, acc.value).getRevocations()), P.LIMITS.rpc_config_ms) : none;
  return match(answer, {
    none: unavailable,
    some: (a) => reply(200, { revoked_before: a.revoked_before, revoked: a.revoked }, REVOCATIONS, `revocations:${getOr<string>(acc, "")}`, a.touched),
  });
};

export class ConfigEntry extends WorkerEntrypoint {
  override async fetch(request: Request): Promise<Response> {
    const parts = new URL(request.url).pathname.split("/").slice(1).map(decodeURIComponent);
    const at = (i: number): string => getOr(head(parts.slice(i)), "");
    const route = `${request.method} ${at(0)} ${parts.length}`;
    annotate("config.read", { route });
    switch (route) {
      case "GET pool 2":
        return servePool(this.ctx, at(1), none);
      case "GET pool 3":
        return servePool(this.ctx, at(1), intOf(at(2)));
      case "GET ns 3":
        return serveNamespace(this.ctx, names.acc(at(1)), names.ns(at(2)));
      case "GET revocations 2":
        return serveRevocations(this.ctx, names.acc(at(1)));
      case "POST purge 2": {
        const cache = option(this.ctx.cache);
        const done = cache.t === "some" ? await bounded(cache.value.purge({ tags: [at(1)] }), P.LIMITS.rpc_config_ms) : none;
        const success = getOr(map(done, (d) => d.success), false);
        annotate("config.purge", {
          method: "purge",
          outcome: cache.t === "none" ? "no_cache_api" : done.t === "none" ? "timeout" : success ? "ok" : "refused",
          errors: getOr(map(done, (d) => d.errors.map((e) => `${e.code}`).join(",")), ""),
        });
        return new Response(JSON.stringify({ purged: success }), { headers: { "cache-control": "no-store" } });
      }
      default:
        return new Response("{}", { status: 404, headers: { "cache-control": "no-store" } });
    }
  }
}

// ---- the client side: how request paths read config ------------------------------------------------------

type Fetched<T> = Readonly<{ status: number; value: Option<T>; touched: Touched }>;
// Whatever a config read touched, it touched because the cache missed.
const touchOf: Decoder<Touched> = (u) =>
  map(array(object({ cls: oneOf(["issue", "ns", "shard", "config"]), name: str }))(u), (ts) => ts.map((t) => ({ ...t, via: "cache_miss" as const })));

// A response served from cache touched nothing: its recorded touches belong to the request that filled it.
const CACHED = ["HIT", "STALE", "UPDATING"];

const read = async <T>(ctx: Ctx, path: string, d: Decoder<T>): Promise<Option<Fetched<T>>> => {
  const res = await bounded(ctx.exports.ConfigEntry.fetch(new Request(`https://config.internal${path}`)), P.LIMITS.rpc_config_ms);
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
export type Read<T> = Readonly<{ value: T; touched: Touched }>;

// Pool record: memory, then the cached entrypoint, then stale memory, then the built-in default.
// A stale record is always safe for writers, and the version echo makes it safe for listers.
const pools = memo<P.PoolRecord>(2_000);
const newest = (a: Option<P.PoolRecord>, b: Option<P.PoolRecord>): Option<P.PoolRecord> =>
  a.t === "some" && b.t === "some" ? some(a.value.version >= b.value.version ? a.value : b.value) : a.t === "some" ? a : b;

// The version echo, for writers: a shard said the pool is at `version`. If this isolate holds less, read that
// version (its own cache key, so a stale entry for the unversioned path cannot answer).
// Answers whether it learned a newer record.
export const followPool = async (ctx: Ctx, pool: string, version: number, now: number): Promise<boolean> => {
  const held = getOr(map(pools.get(pool, now), (h) => h.value.version), 0);
  const newer = version > held ? await readPoolVersion(ctx, pool, version, now) : none;
  return newer.t === "some";
};
export const readPool = (_ctx: Ctx, pool: string, now: number): Promise<Read<P.PoolRecord>> => {
  // No read (#5). A pool that never grew has the default record, and a pool that grew says so: every shard
  // echoes the pool's version on every answer, and followPool reads that version. So this isolate holds
  // either what an echo taught it or the default, which is the oldest record and safe for the same reason
  // any stale record is: writers may use it, and listers are corrected by the echo.
  const held = map(pools.get(pool, now), (h) => h.value);
  map(held, (record) => pools.set(pool, record, now)); // keep what is in use from ageing out
  return Promise.resolve({ value: getOr(held, P.defaultRecord(pool)), touched: [] });
};

export const readPoolVersion = async (ctx: Ctx, pool: string, version: number, now: number): Promise<Option<Read<P.PoolRecord>>> => {
  const fetched = await read(ctx, `/pool/${seg(pool)}/${version}`, poolRecordOf);
  const value = andThen(fetched, (f) => f.value);
  map(newest(value, map(pools.get(pool, now), (h) => h.value)), (record) => pools.set(pool, record, now));
  return map(value, (record) => ({ value: record, touched: getOr(map(fetched, (f) => f.touched), []) }));
};

// Namespace record. "unknown": config is unreachable and nothing recent is held.
export type NsStatus = "active" | "archived" | "missing" | "unknown";
// What the gateway needs to know about a namespace: whether it takes writes, and how long its lists may be cached.
export type NsView = Readonly<{ status: NsStatus; list_max_age: number }>;
// Unreadable and nothing recent held. Writes are refused (503). Lists are still served, at the degraded lifetime.
const UNKNOWN: NsView = { status: "unknown", list_max_age: P.LIMITS.list_max_age_degraded_s };
const namespaces = memo<NsView>(10_000);
const nsRecord = object({ exists: bool, archived: bool, list_max_age: int });
export const readNamespace = async (ctx: Ctx, acc: names.Acc, ns: names.Ns, now: number): Promise<Read<NsView>> => {
  const key = names.nsName(acc, ns);
  const held = namespaces.get(key, now);
  const recent = held.t === "some" && held.value.age_ms <= (held.value.value.status === "missing" ? 5_000 : 60_000) ? some(held.value.value) : none;
  const fetched = recent.t === "some" ? none : await read(ctx, `/ns/${seg(acc)}/${seg(ns)}`, nsRecord);
  const view = andThen(fetched, (f) =>
    map(f.value, (r): NsView => ({ status: !r.exists ? "missing" : r.archived ? "archived" : "active", list_max_age: r.list_max_age })),
  );
  map(view, (v) => namespaces.set(key, v, now));
  return {
    value: getOr(recent.t === "some" ? recent : view.t === "some" ? view : fresh(held, 3_600_000), UNKNOWN),
    touched: getOr(map(fetched, (f) => f.touched), []),
  };
};
export const noteNamespace = (acc: names.Acc, ns: names.Ns, view: NsView, now: number): void => namespaces.set(names.nsName(acc, ns), view, now);

// Revocation record. none: unreadable and no copy under an hour old, so the caller answers 503.
const revocations = memo<Revocations>(10_000);
const revocationRecord: Decoder<Revocations> = object({ revoked_before: int, revoked: array(str) });
export const readRevocations = async (ctx: Ctx, acc: names.Acc, now: number): Promise<Option<Read<Revocations>>> => {
  const held = revocations.get(acc, now);
  const recent = fresh(held, 30_000);
  const fetched = recent.t === "some" ? none : await read(ctx, `/revocations/${seg(acc)}`, revocationRecord);
  const value = andThen(fetched, (f) => f.value);
  map(value, (r) => revocations.set(acc, r, now));
  return map(recent.t === "some" ? recent : value.t === "some" ? value : fresh(held, 3_600_000), (r) => ({
    value: r,
    touched: getOr(map(fetched, (f) => f.touched), []),
  }));
};
export const noteRevocations = (acc: names.Acc, r: Revocations, now: number): void => revocations.set(acc, r, now);

export const purgeConfig = async (ctx: Ctx, tag: string): Promise<void> => {
  const res = await bounded(ctx.exports.ConfigEntry.fetch(new Request(`https://config.internal/purge/${seg(tag)}`, { method: "POST" })), P.LIMITS.rpc_config_ms);
  await (res.t === "some" ? bounded(res.value.text(), P.LIMITS.rpc_config_ms) : Promise.resolve(none)); // read it, or the subrequest shows as canceled
};
