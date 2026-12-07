// Pools (partition sets): limits, the default record, random placement, and the growth machine
// that AccountConfigDO runs.
//
// Growth is an explicit machine. A pool doubles, and nothing moves.
//
//   stable      --grow-->            announcing   version+1: fresh shards become listable
//   announcing  --last ack-->        opening      version+1: fresh shards become writable in the record
//   opening     --last ack-->        stable
//   any         --seal(shard)-->     same phase   version+1: shard leaves `writable`; pending acks restart
//
// Rule 9: a shard accepts new rows only after EVERY shard has acknowledged a version that lists it.
// That is the `announcing` phase: a lister holding an older record reads at least one shard, sees the
// newer pool_version echoed, and refetches the record before it answers.
//
// Only version changes are stored (two writes per growth). Ack progress is volatile: after a crash the
// pending setPool calls are simply sent again, and setPool is idempotent.

import { shardName } from "./names.ts";
import type { Option } from "./option.ts";
import { head } from "./option.ts";

export const LIMITS = {
  write_budget_per_s: 300, // above it a shard requests growth. It still accepts every put.
  rate_window_ms: 30_000,
  byte_cap: 2 * 1024 * 1024 * 1024,
  growth_fraction: 0.8, // of the byte cap: the shard requests growth before it seals
  cache_switch_k: 8, // above it list responses move from max-age=0 to max-age=5
  // How long a write waits for its row to be acknowledged. A create waits longer: it is the write whose
  // absence from a list is most visible (the issue is not there at all), and its first put may open a shard.
  awaited_put_ms: 200,
  awaited_create_ms: 500,
  // Every RPC has an explicit bound. A call that exceeds it is an unknown outcome, never a hang. Each bound sits
  // near the call's own measured p99.9 to maximum (docs/internals.md "RPC bounds" has the figures and what
  // happens when each is hit), and a bound a caller waits on is longer than the bounds of the calls made
  // inside it, so the inner call gives up first and the outer one hears why.
  // A write to an issue or namespace object, every send together. It may wait awaited_create_ms for the index.
  rpc_entity_ms: 2_000,
  // A write not answered within this is sent once more, and the first answer wins. Past awaited_create_ms: a
  // create that is only waiting for its index is not sent twice. 1,000, not 600: a create whose index put
  // stalls takes the object's start (80 to 130 ms) + the 500 ms wait + its commit, 780 to 850 ms at p99 in the
  // shard-put-stall experiment, so at 600 every such create was sent twice for nothing.
  rpc_hedge_ms: 1_000,
  // A send to an issue or namespace object that fails with an error the platform marks retryable is sent once
  // more, on a new stub, after a random wait under min(max, 2 * base): 0 to 100 ms. Inside the same bound.
  rpc_entity_backoff_ms: 50,
  rpc_entity_backoff_max_ms: 250,
  // A read of an issue or namespace object, both sends together, and when the second is sent.
  rpc_entity_read_ms: 1_000,
  // 250: past a read of an object in another region (92 to 117 ms from EWR to the EU, measured), which a
  // threshold of 100 sent twice every time for no gain.
  rpc_read_hedge_ms: 250,
  // One row to a shard, or one pool announcement. No request waits this long (see awaited_put_ms): past it the
  // issue's retry timer owns the row.
  rpc_shard_write_ms: 1_000,
  // One shard's page for a list, both sends together, and when the second is sent.
  rpc_shard_read_ms: 2_000,
  rpc_shard_hedge_ms: 900,
  // A config record read through the cache by a request that holds no copy to answer from, and the object
  // read behind that cache. The second is shorter: the entrypoint answers 503 first, and the cache then
  // serves the copy it holds (stale-if-error).
  rpc_config_ms: 1_250,
  rpc_config_source_ms: 1_000,
  // A pool record, at every hop: the read through the cache, the object behind it, and a shard asking for
  // growth or a seal. Reading it drives unfinished growth (up to two rounds of announcements to every
  // shard), so it is not bounded like a plain read. No write waits on it.
  rpc_pool_ms: 5_000,
  // A purge of one cached record after an archive, a revocation or a flag change.
  rpc_purge_ms: 500,
  rpc_stream_ms: 5_000,
  // The longest the service waits for a client to send its request body.
  body_ms: 5_000,
  // Feature flags (core/flags.ts, docs/flags.md). A request waits this long for a flag record and then goes
  // on without it (a stale copy, or the defaults); the read itself carries on behind the answer, for at most
  // rpc_flags_fill_ms, and fills the isolate's copy for the next request.
  rpc_flags_ms: 50,
  rpc_flags_fill_ms: 1_000,
  // A config record this old in an isolate is read again behind the answer (entry/config.ts `behind`), so a
  // busy isolate holds a copy about this old and its requests do not wait on the cache.
  refresh_after_ms: 1_000,
  // How old a copy of a flag record, a revocation record or a namespace record an isolate still decides by
  // without waiting (it is refreshed behind the answer meanwhile). With the cache's 5 s behind it, a flag
  // change, a revocation or an archive is in force everywhere within 30 s. (A namespace remembered as missing
  // is trusted for MEMO_MS only: entry/config.ts `namespaceTrustMs`.)
  trust_ms: 25_000,
  // One flag replica's read or store. Three are asked at once, so this is also how long the ruleset's
  // entrypoint can take behind the cache.
  rpc_flag_replica_ms: 300,
  // An issue body longer than this many characters is stored apart from the issue's row, which is rewritten on
  // every write (do/issue.ts). At or under it the body rides in the row and costs no table and no row of its own.
  inline_body_characters: 4_096,
  // Patch replay memory: a patch's key is remembered for this long, and at most this many keys per entity.
  op_memory_ms: 86_400_000,
  op_log: 1024,
  // Single-token revocations an account can hold at once. The record is read by every isolate every few seconds.
  max_revoked: 1_000,
  // The account's record of its mints (do/account-config.ts `minted`): each mint drops at most this many
  // expired rows, so the record holds what has not expired plus at most what expired since the last mints.
  minted_tidy: 100,
  // The most tokens one page of GET /v1/tokens lists.
  token_page: 100,
  // Index retries: first wait, and the age of an unlisted change past which the timer stops being armed.
  retry_first_ms: 1_000,
  retry_horizon_ms: 3_600_000,
  // The list lifetime used when a namespace's record cannot be read. See entry/gateway.ts `list`.
  list_max_age_degraded_s: 60,
  // A list: the fan-out is cut off at rpc_list_run_ms, and the gateway waits rpc_list_ms for the cached
  // entrypoint that runs it. Two full rounds of shard reads do not fit: the second is normally a short refill.
  rpc_list_run_ms: 3_000,
  rpc_list_ms: 3_500,
  // The promise to clients (README, "Seeing your own write"): a write the index holds is in every list sent
  // this long after it. It follows from the cut-off above, which must stay below it.
  list_ms: 10_000,
  // The most bytes of request body that are read: 1 MiB. The largest text field is 65,536 characters, and a
  // character outside the basic plane written as a pair of JSON escapes is 12 bytes: 786,432 bytes for one
  // valid `body`. Anything past the cap is answered 413 before it is held in memory.
  body_bytes: 1024 * 1024,
  // The most comment text one page of comments carries, in UTF-8 bytes of the bodies. A page ends before the
  // comment that would pass it, and always holds at least one comment. Without it a page of 100 comments of
  // 65,536 four-byte characters is 26 MB.
  comment_page_bytes: 1024 * 1024,
  // An export page (entry/export.ts, README "Export"). It ends before the item that would take its items' JSON
  // past export_page_bytes (one item larger than that is a page of its own: the largest is about 786 KiB).
  // No read is begun after export_page_ms, and every read's bound is cut to what is left of export_ms, so a
  // page is answered within export_ms of its walk starting, with whatever it has by then. Issues are read
  // export_batch at a time: that many issue bodies and one page of comments are held at once, no more.
  export_page_bytes: 1024 * 1024,
  export_page_ms: 2_000,
  export_ms: 4_000,
  export_batch: 10,
} as const;
export type Limits = Readonly<Record<keyof typeof LIMITS, number>>;

export type Growth =
  | Readonly<{ t: "stable" }>
  | Readonly<{ t: "announcing"; fresh: readonly string[]; pending: readonly string[] }>
  | Readonly<{ t: "opening"; fresh: readonly string[]; pending: readonly string[] }>;

// Membership view with an epoch.
export type PoolRecord = Readonly<{
  version: number;
  listable: readonly string[];
  writable: readonly string[]; // subset of listable
  growth: Growth;
}>;

// A pool with no stored record: version 0, shards 0 and 1, both listable and writable.
export const defaultRecord = (pool: string): PoolRecord => {
  const shards = [shardName(pool, 0), shardName(pool, 1)];
  return { version: 0, listable: shards, writable: shards, growth: { t: "stable" } };
};

// ---- placement ------------------------------------------------------------------------------------
//
// Why random, and not a hash of the key: a shard is never asked "is this name taken?". Uniqueness is decided
// by the entity object, which is addressed by idFromName(name) and consults only its own row. A shard is a
// derived list of rows and nothing else, so no reader or writer ever needs to compute which shard holds a
// key: the entity remembers its own home, chosen once, for life. So:
//   - any writable shard is a correct home for a new issue;
//   - growing a pool moves no rows and needs no split, because nothing is located by arithmetic on the key.

// One writable shard, chosen by r in [0, 1).
export const choose = (writable: readonly string[], r: number): Option<string> => head(writable.slice(Math.floor(r * writable.length)));

// ---- the growth machine --------------------------------------------------------------------------

export type ConfigMsg =
  | Readonly<{ t: "get" }>
  | Readonly<{ t: "grow"; seen_version: number }>
  | Readonly<{ t: "seal"; shard: string }>
  | Readonly<{ t: "ack"; shard: string; version: number }>;

export type ConfigEffect =
  | Readonly<{ t: "store"; record: PoolRecord }>
  | Readonly<{ t: "set_pool"; shard: string; pool_version: number; writable: boolean }>;

export type ConfigStep = Readonly<{ record: PoolRecord; effects: readonly ConfigEffect[] }>;

const pendingOf = (g: Growth): readonly string[] => {
  switch (g.t) {
    case "stable":
      return [];
    case "announcing":
    case "opening":
      return g.pending;
  }
};

// Tell every shard still owing an ack the current version and whether it may take new rows.
const announce = (r: PoolRecord): readonly ConfigEffect[] =>
  pendingOf(r.growth).map((shard) => ({
    t: "set_pool",
    shard,
    pool_version: r.version,
    writable: r.writable.includes(shard),
  }));

const moved = (record: PoolRecord, more: readonly ConfigEffect[]): ConfigStep => ({
  record,
  effects: [{ t: "store", record }, ...announce(record), ...more],
});

const begin = (pool: string, r: PoolRecord): ConfigStep => {
  const n = r.listable.length;
  const fresh = Array.from({ length: n }, (_, i) => shardName(pool, n + i));
  const listable = [...r.listable, ...fresh];
  return moved({ ...r, version: r.version + 1, listable, growth: { t: "announcing", fresh, pending: listable } }, []);
};

// A pool has no maximum size: it doubles whenever a shard asks and no growth is under way.
const canGrow = (r: PoolRecord): boolean => r.growth.t === "stable";

const onAck = (r: PoolRecord, shard: string, version: number): ConfigStep => {
  const g = r.growth;
  const counts = version === r.version && pendingOf(g).includes(shard);
  const pending = pendingOf(g).filter((s) => s !== shard);
  switch (g.t) {
    case "stable":
      return { record: r, effects: [] };
    case "announcing":
      return !counts
        ? { record: r, effects: [] }
        : pending.length > 0
          ? { record: { ...r, growth: { ...g, pending } }, effects: [] }
          : moved(
              {
                ...r,
                version: r.version + 1,
                writable: [...r.writable, ...g.fresh],
                growth: { t: "opening", fresh: g.fresh, pending: g.fresh },
              },
              [],
            );
    case "opening":
      return !counts
        ? { record: r, effects: [] }
        : pending.length > 0
          ? { record: { ...r, growth: { ...g, pending } }, effects: [] }
          : moved({ ...r, growth: { t: "stable" } }, []);
  }
};

// A sealed shard leaves `writable` in one version bump. Everyone owing an ack owes it again for the new version.
const sealed = (r: PoolRecord, shard: string): PoolRecord => {
  const base = { ...r, version: r.version + 1, writable: r.writable.filter((s) => s !== shard) };
  switch (r.growth.t) {
    case "stable":
      return base;
    case "announcing":
      return { ...base, growth: { ...r.growth, pending: r.listable } };
    case "opening":
      return { ...base, growth: { ...r.growth, pending: r.growth.fresh } };
  }
};

export const poolStep = (pool: string, r: PoolRecord, m: ConfigMsg): ConfigStep => {
  switch (m.t) {
    case "get":
      // Every call first resumes unfinished growth: this is what drives it to completion without an alarm.
      return { record: r, effects: announce(r) };
    case "grow":
      return canGrow(r) && r.version <= m.seen_version ? begin(pool, r) : { record: r, effects: announce(r) };
    case "ack":
      return onAck(r, m.shard, m.version);
    case "seal": {
      const next = sealed(r, m.shard);
      return !r.writable.includes(m.shard)
        ? { record: r, effects: announce(r) }
        : next.writable.length < 2 && canGrow(next)
          ? begin(pool, next) // rule 7: a pool is never one shard
          : moved(next, []);
    }
  }
};
