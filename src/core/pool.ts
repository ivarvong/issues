// Pools (partition sets): limits, the default record, two-choice placement, and the growth machine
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
import { head, lookup, getOr } from "./option.ts";
import type { Load } from "./types.ts";

export const LIMITS = {
  write_budget_per_s: 80, // above it a shard answers busy for new ids and requests growth
  rate_window_ms: 30_000,
  byte_cap: 2 * 1024 * 1024 * 1024,
  growth_fraction: 0.8, // of the row cap: the shard requests growth before it seals
  cache_switch_k: 8, // above it list responses move from max-age=0 to max-age=5
  awaited_put_ms: 200, // how long a write waits for its row to be acknowledged
  max_shards: 256, // bounds the pool record
  // Every RPC has an explicit bound. A call that exceeds it is an unknown outcome, never a hang.
  rpc_entity_ms: 5_000,
  rpc_shard_write_ms: 2_000,
  rpc_shard_read_ms: 3_000,
  rpc_config_ms: 5_000,
  rpc_stream_ms: 5_000,
  list_max_age_cap_s: 300, // the longest list lifetime a namespace may ask for
  // The list lifetime used when a namespace's record cannot be read. See entry/gateway.ts `list`.
  list_max_age_degraded_s: 60,
  shard_report_ms: 60_000, // a shard that is being written reports its size at most this often // one send to the event stream
  list_ms: 10_000,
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

// ---- placement (power of two choices) ------------------------------------------------------------
//
// Why random, and not a hash of the key: a shard is never asked "is this name taken?". Uniqueness is decided
// by the entity object, which is addressed by idFromName(name) and consults only its own row. A shard is a
// derived list of rows and nothing else, so no reader or writer ever needs to compute which shard holds a
// key: the entity remembers its own home. That is what makes the rest possible:
//   - any writable shard is a correct place for a new row, so placement can follow load;
//   - growing a pool moves no rows and needs no split, because nothing is located by arithmetic on the key;
//   - a row on two shards for a moment (a re-home) is harmless: the list merge keeps the higher revision.

export type Loads = Readonly<Record<string, Load>>;
const noLoad: Load = { writes_per_s: 0, bytes: 0 };
const heavier = (a: Load, b: Load): boolean =>
  a.writes_per_s > b.writes_per_s || (a.writes_per_s === b.writes_per_s && a.bytes > b.bytes);

// Two distinct writable shards chosen by r1, r2 in [0, 1), the less loaded first.
export const choose = (writable: readonly string[], loads: Loads, r1: number, r2: number): readonly string[] => {
  const n = writable.length;
  const i = Math.floor(r1 * n);
  const j0 = Math.floor(r2 * (n - 1));
  const j = j0 >= i ? j0 + 1 : j0;
  const picked = n < 2 ? writable : [...writable.slice(i, i + 1), ...writable.slice(j, j + 1)];
  const load = (s: Option<string>): Load => (s.t === "some" ? getOr(lookup(loads, s.value), noLoad) : noLoad);
  return heavier(load(head(picked)), load(head(picked.slice(1)))) ? picked.toReversed() : picked;
};

// ---- the growth machine --------------------------------------------------------------------------

export type ConfigMsg =
  | Readonly<{ t: "get" }>
  | Readonly<{ t: "grow"; seen_version: number }>
  | Readonly<{ t: "seal"; shard: string }>
  | Readonly<{ t: "ack"; shard: string; version: number }>;

export type ConfigEffect =
  | Readonly<{ t: "store"; record: PoolRecord }>
  | Readonly<{ t: "set_pool"; shard: string; pool_version: number; writable: boolean }>
  | Readonly<{ t: "purge" }>;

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

const canGrow = (r: PoolRecord, limits: Limits): boolean =>
  r.growth.t === "stable" && r.listable.length * 2 <= limits.max_shards;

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
          : moved({ ...r, growth: { t: "stable" } }, [{ t: "purge" }]);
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

export const poolStep = (pool: string, r: PoolRecord, m: ConfigMsg, limits: Limits): ConfigStep => {
  switch (m.t) {
    case "get":
      // Every call first resumes unfinished growth: this is what drives it to completion without an alarm.
      return { record: r, effects: announce(r) };
    case "grow":
      return canGrow(r, limits) && r.version <= m.seen_version ? begin(pool, r) : { record: r, effects: announce(r) };
    case "ack":
      return onAck(r, m.shard, m.version);
    case "seal": {
      const next = sealed(r, m.shard);
      return !r.writable.includes(m.shard)
        ? { record: r, effects: announce(r) }
        : next.writable.length < 2 && canGrow(next, limits)
          ? begin(pool, next) // rule 7: a pool is never one shard
          : moved(next, [{ t: "purge" }]);
    }
  }
};
