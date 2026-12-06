// Transitions for IndexShard (one partition of a secondary index) over an abstract row store: the shell
// loads the one stored row a message addresses and applies the effects in one transaction.
//
// A shard accepts every put. It never refuses a row: an entity has one home for life, so a refusal would
// only leave an issue unlisted. Fullness and load are things a shard REPORTS (in every put reply, and to the
// control plane), and the pool responds by sealing it or growing:
//
//   put      stored revision >= incoming      -> stale_revision (nothing changes)
//            otherwise                        -> ok: row, labels and version move together
//
// The version (a list's ETag is made of every shard's) rises by one with every put that changed a row, and it
// is NOT stored on every put. What is stored is a lease: a number the version has not reached yet. A put
// stores a new lease only when the version reaches the one held (the first put after a wake, then every
// VERSION_LEASE puts); a shard that wakes takes the stored lease as its version. So a version is never given
// twice for two different contents, and it never goes down: within a wake it counts up, and a wake starts
// above everything the wake before could have given. It jumps by up to VERSION_LEASE across a wake, which
// costs one list its 304.
//   after a write:
//            database >= byte_cap             -> the shard marks itself closed and asks to be sealed
//            database >= growth_fraction of the cap, or write rate over budget
//                                             -> growth is requested, once per pool version
//
// `writable` is advice for placement (new issues stop being sent here), not a door.
// put is idempotent, so the RPC is safe to retry: a replayed put answers stale_revision, which the entity
// reads as acknowledged.

import type { Option } from "./option.ts";
import { match } from "./option.ts";
import type { Limits } from "./pool.ts";
import type { Load, Outcome, Row } from "./types.ts";

export type Meta = Readonly<{ version: number; pool_version: number; writable: boolean }>;

// Write rate over two tumbling windows: the previous one fades out as the current one fills.
export type Rate = Readonly<{ window: number; current: number; previous: number }>;

// How far ahead of the version the stored lease is set. One row written per this many puts, in place of one per put.
export const VERSION_LEASE = 1_024;

export type Shard = Readonly<{
  meta: Meta; // `version`: the current one, as every reply gives it
  lease: number; // the version as stored: above every version given so far, unless nothing was put since the wake
  bytes: number; // the size of the shard's database, read by the shell before each call. The only measure of fullness.
  rate: Rate; // volatile
  asked_growth_at: number; // volatile: the pool version growth was last requested at
}>;

// Shards 0 and 1 start writable. All others start closed until the pool opens them.
export const initial = (n: number): Shard => ({
  meta: { version: 0, pool_version: 0, writable: n < 2 },
  lease: 0,
  bytes: 0,
  rate: { window: 0, current: 0, previous: 0 },
  asked_growth_at: -1,
});

// A shard as it wakes with a stored meta row: the stored version is the lease, and where its version starts.
export const woken = (n: number, stored: Meta): Shard => ({ ...initial(n), meta: stored, lease: stored.version });
// The meta row as it is stored: the lease in place of the version.
const stored = (s: Shard): Meta => ({ ...s.meta, version: s.lease });

export type ShardEffect =
  | Readonly<{ t: "row_put"; row: Row }>
  | Readonly<{ t: "label_add"; label: string; created_at: number; id: string }>
  | Readonly<{ t: "label_del"; label: string; created_at: number; id: string }>
  | Readonly<{ t: "meta"; meta: Meta }> // the meta row to store: its `version` is the lease
  | Readonly<{ t: "ask_grow"; seen_version: number }>
  | Readonly<{ t: "ask_seal" }>;

export type ShardStep<R> = Readonly<{ shard: Shard; effects: readonly ShardEffect[]; reply: R }>;
export type PutReply = Readonly<{ outcome: Outcome; pool_version: number; load: Load }>;
export type Env = Readonly<{ now: number }>;

const roll = (r: Rate, now: number, limits: Limits): Rate => {
  const window = Math.floor(now / limits.rate_window_ms);
  return window === r.window
    ? r
    : { window, current: 0, previous: window === r.window + 1 ? r.current : 0 };
};

export const writesPerSecond = (r0: Rate, now: number, limits: Limits): number => {
  const r = roll(r0, now, limits);
  const into = (now % limits.rate_window_ms) / limits.rate_window_ms;
  return (r.previous * (1 - into) + r.current) / (limits.rate_window_ms / 1000);
};

export const loadOf = (s: Shard, now: number, limits: Limits): Load => ({
  writes_per_s: writesPerSecond(s.rate, now, limits),
  bytes: s.bytes,
});

const isFull = (bytes: number, limits: Limits): boolean => bytes >= limits.byte_cap;

const unindex = (r: Row): readonly ShardEffect[] =>
  r.labels.map((label): ShardEffect => ({ t: "label_del", label, created_at: r.created_at, id: r.id }));
const index = (r: Row): readonly ShardEffect[] =>
  r.labels.map((label): ShardEffect => ({ t: "label_add", label, created_at: r.created_at, id: r.id }));
const lacking = (r: Row, other: Row): Row => ({ ...r, labels: r.labels.filter((label) => !other.labels.includes(label)) });
// The label rows that have to change for `row` to replace `old`: the labels it lost leave and the labels it
// gained arrive. A label it keeps is the same label row (label, created_at, id) and is not touched: most puts
// (a title, a comment, a state) change no label at all. A row keeps the created_at it was first put with (an
// entity's never changes, and the shell's upsert does not rewrite it), so that is the one its label rows carry.
type Relabel = Readonly<{ leave: readonly ShardEffect[]; arrive: readonly ShardEffect[] }>;
const relabel = (existing: Option<Row>, row: Row): Relabel =>
  match(existing, {
    none: (): Relabel => ({ leave: [], arrive: index(row) }),
    some: (old): Relabel => ({ leave: unindex(lacking(old, row)), arrive: index({ ...lacking(row, old), created_at: old.created_at }) }),
  });

export const put = ({ shard: s, existing, row, env, limits }: Readonly<{ shard: Shard; existing: Option<Row>; row: Row; env: Env; limits: Limits }>): ShardStep<PutReply> => {
  const stale = match(existing, { some: (old) => old.revision >= row.revision, none: () => false });
  const rate0 = roll(s.rate, env.now, limits);
  const rate = { ...rate0, current: rate0.current + 1 };
  const sealing = s.meta.writable && isFull(s.bytes, limits);
  const pressed = s.bytes >= limits.growth_fraction * limits.byte_cap || writesPerSecond(rate, env.now, limits) > limits.write_budget_per_s;
  const asking = !sealing && pressed && s.asked_growth_at < s.meta.pool_version;
  const meta: Meta = { ...s.meta, version: s.meta.version + 1, writable: s.meta.writable && !sealing };
  // The lease is renewed when the version reaches it. The meta row is written then, and when this put seals.
  const renewing = meta.version >= s.lease;
  const shard: Shard = { ...s, meta, lease: renewing ? meta.version + VERSION_LEASE : s.lease, rate, asked_growth_at: asking ? s.meta.pool_version : s.asked_growth_at };
  const labels = relabel(existing, row);
  return stale
    ? { shard: s, effects: [], reply: { outcome: "stale_revision", pool_version: s.meta.pool_version, load: loadOf(s, env.now, limits) } }
    : {
        shard,
        effects: [
          ...labels.leave,
          { t: "row_put", row },
          ...labels.arrive,
          ...(renewing || sealing ? [{ t: "meta", meta: stored(shard) } as const] : []),
          ...(sealing ? [{ t: "ask_seal" } as const] : []),
          ...(asking ? [{ t: "ask_grow", seen_version: s.meta.pool_version } as const] : []),
        ],
        reply: { outcome: "ok", pool_version: meta.pool_version, load: loadOf(shard, env.now, limits) },
      };
};

// The pool tells a shard the pool version and whether new issues are being placed on it. Older news is ignored,
// and a full shard never reopens.
export const setPool = (
  s: Shard,
  i: Readonly<{ pool_version: number; writable: boolean }>,
  limits: Limits,
): ShardStep<Readonly<{ outcome: Outcome }>> => {
  const news = i.pool_version >= s.meta.pool_version;
  const meta: Meta = news
    ? { ...s.meta, pool_version: i.pool_version, writable: i.writable && !isFull(s.bytes, limits) }
    : s.meta;
  const shard: Shard = { ...s, meta };
  return { shard, effects: news ? [{ t: "meta", meta: stored(shard) }] : [], reply: { outcome: "ok" } };
};
