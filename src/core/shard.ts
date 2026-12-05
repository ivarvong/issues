// Transitions for IndexShard (one partition of a secondary index) over an abstract row store: the shell
// loads the one stored row a message addresses and applies the effects in one transaction.
//
// A shard's door is explicit: `writable` says whether it takes NEW ids. Edits to rows it already holds
// are always accepted, so a writer with a stale pool record is always safe.
//
//   put      stored revision >= incoming      -> stale_revision (nothing changes)
//            new id, door closed              -> sealed
//            new id, write rate over budget   -> busy, and growth is requested once per pool version
//            otherwise                        -> ok: row, labels, counts and version move together
//   remove   no row                           -> not_found
//            stored revision > given          -> stale_revision
//            otherwise                        -> ok
//
// Both are idempotent, so the RPCs are safe to retry: a replayed put answers stale_revision, which the
// entity reads as acknowledged; a replayed remove answers not_found, which the entity reads as gone.

import type { Option } from "./option.ts";
import { match } from "./option.ts";
import type { Limits } from "./pool.ts";
import type { Load, Outcome, Row } from "./types.ts";

export type Meta = Readonly<{ version: number; pool_version: number; writable: boolean }>;

// Write rate over two tumbling windows: the previous one fades out as the current one fills.
export type Rate = Readonly<{ window: number; current: number; previous: number }>;

export type Shard = Readonly<{
  meta: Meta;
  rows: number;
  bytes: number;
  rate: Rate; // volatile
  asked_growth_at: number; // volatile: the pool version growth was last requested at
}>;

// Shards 0 and 1 start writable. All others start closed until the pool opens them.
export const initial = (n: number): Shard => ({
  meta: { version: 0, pool_version: 0, writable: n < 2 },
  rows: 0,
  bytes: 0,
  rate: { window: 0, current: 0, previous: 0 },
  asked_growth_at: -1,
});

export type ShardEffect =
  | Readonly<{ t: "row_put"; row: Row }>
  | Readonly<{ t: "row_del"; id: string }>
  | Readonly<{ t: "label_add"; label: string; created_at: number; id: string }>
  | Readonly<{ t: "label_del"; label: string; created_at: number; id: string }>
  | Readonly<{ t: "count"; state: string; by: number }>
  | Readonly<{ t: "meta"; meta: Meta }>
  | Readonly<{ t: "ask_grow"; seen_version: number }>
  | Readonly<{ t: "ask_seal" }>;

export type ShardStep<R> = Readonly<{ shard: Shard; effects: readonly ShardEffect[]; reply: R }>;
export type PutReply = Readonly<{ outcome: Outcome; pool_version: number; load: Load }>;
export type RemoveReply = Readonly<{ outcome: Outcome; pool_version: number }>;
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
  rows: s.rows,
});

const isFull = (rows: number, bytes: number, limits: Limits): boolean =>
  rows >= limits.row_cap || bytes >= limits.byte_cap;

const unindex = (r: Row): readonly ShardEffect[] => [
  ...r.labels.map((label): ShardEffect => ({ t: "label_del", label, created_at: r.created_at, id: r.id })),
  { t: "count", state: r.state, by: -1 },
];
const index = (r: Row): readonly ShardEffect[] => [
  ...r.labels.map((label): ShardEffect => ({ t: "label_add", label, created_at: r.created_at, id: r.id })),
  { t: "count", state: r.state, by: 1 },
];

type PutCase = "stale" | "sealed" | "busy" | "insert" | "replace";
const putCase = (s: Shard, existing: Option<Row>, row: Row, env: Env, limits: Limits): PutCase =>
  match(existing, {
    some: (old) => (old.revision >= row.revision ? "stale" : "replace"),
    none: () =>
      !s.meta.writable
        ? "sealed"
        : writesPerSecond(s.rate, env.now, limits) > limits.write_budget_per_s
          ? "busy"
          : "insert",
  });

const refuse = (s: Shard, outcome: Outcome, env: Env, limits: Limits, effects: readonly ShardEffect[]): ShardStep<PutReply> => ({
  shard: s,
  effects,
  reply: { outcome, pool_version: s.meta.pool_version, load: loadOf(s, env.now, limits) },
});

const write = (s: Shard, existing: Option<Row>, row: Row, env: Env, limits: Limits): ShardStep<PutReply> => {
  const rows = s.rows + (existing.t === "some" ? 0 : 1);
  const sealing = s.meta.writable && isFull(rows, s.bytes, limits);
  const asking = !sealing && rows >= limits.growth_fraction * limits.row_cap && s.asked_growth_at < s.meta.pool_version;
  const meta: Meta = { ...s.meta, version: s.meta.version + 1, writable: s.meta.writable && !sealing };
  const rate = roll(s.rate, env.now, limits);
  const shard: Shard = {
    ...s,
    meta,
    rows,
    rate: { ...rate, current: rate.current + 1 },
    asked_growth_at: asking ? s.meta.pool_version : s.asked_growth_at,
  };
  return {
    shard,
    effects: [
      ...match(existing, { some: unindex, none: () => [] }),
      { t: "row_put", row },
      ...index(row),
      { t: "meta", meta },
      ...(sealing ? [{ t: "ask_seal" } as const] : []),
      ...(asking ? [{ t: "ask_grow", seen_version: s.meta.pool_version } as const] : []),
    ],
    reply: { outcome: "ok", pool_version: meta.pool_version, load: loadOf(shard, env.now, limits) },
  };
};

export const put = (s: Shard, existing: Option<Row>, row: Row, env: Env, limits: Limits): ShardStep<PutReply> => {
  const asking = s.asked_growth_at < s.meta.pool_version;
  switch (putCase(s, existing, row, env, limits)) {
    case "stale":
      return refuse(s, "stale_revision", env, limits, []);
    case "sealed":
      return refuse(s, "sealed", env, limits, []);
    case "busy":
      return refuse(
        { ...s, asked_growth_at: s.meta.pool_version },
        "busy",
        env,
        limits,
        asking ? [{ t: "ask_grow", seen_version: s.meta.pool_version }] : [],
      );
    case "insert":
    case "replace":
      return write(s, existing, row, env, limits);
  }
};

export const remove = (s: Shard, existing: Option<Row>, revision: number): ShardStep<RemoveReply> =>
  match(existing, {
    none: (): ShardStep<RemoveReply> => ({
      shard: s,
      effects: [],
      reply: { outcome: "not_found", pool_version: s.meta.pool_version },
    }),
    some: (old): ShardStep<RemoveReply> => {
      const meta: Meta = { ...s.meta, version: s.meta.version + 1 };
      return old.revision > revision
        ? { shard: s, effects: [], reply: { outcome: "stale_revision", pool_version: s.meta.pool_version } }
        : {
            shard: { ...s, meta, rows: s.rows - 1 },
            effects: [...unindex(old), { t: "row_del", id: old.id }, { t: "meta", meta }],
            reply: { outcome: "ok", pool_version: meta.pool_version },
          };
    },
  });

// The pool tells a shard the pool version and whether it may take new ids. Older news is ignored,
// and a full shard never reopens.
export const setPool = (
  s: Shard,
  i: Readonly<{ pool_version: number; writable: boolean }>,
  limits: Limits,
): ShardStep<Readonly<{ outcome: Outcome }>> => {
  const news = i.pool_version >= s.meta.pool_version;
  const meta: Meta = news
    ? { ...s.meta, pool_version: i.pool_version, writable: i.writable && !isFull(s.rows, s.bytes, limits) }
    : s.meta;
  return { shard: { ...s, meta }, effects: news ? [{ t: "meta", meta }] : [], reply: { outcome: "ok" } };
};
