// The list fan-out (scatter-gather) as an explicit machine, plus the merge, cursor and ETag.
//
//   reading     --a shard fails-->                           failed
//   reading     --last read, a shard echoed a newer pool-->  refetching
//   reading     --last read, a full shard may hold rows
//                 that belong on this page-->                reading (refill those shards)
//   reading     --last read-->                               done (page)
//   refetching  --record with a newer version-->             reading (start again on every listable shard)
//   refetching  --anything else-->                           failed
//
// Never a partial list: one failed shard fails the request, and stale-if-error serves the last good page.

import { b64url, int, json, pair, str, unb64url } from "./decode.ts";
import type { Option } from "./option.ts";
import { andThen, last, lookup, map, match, none, somes } from "./option.ts";
import type { PoolRecord } from "./pool.ts";
import type { Cursor, Dir, Filter, Order, ShardQ } from "./query.ts";
import { compareCursor, compareRows, cursorOf } from "./query.ts";
import type { Row } from "./types.ts";

export type ListQ = Readonly<{ order: Order; dir: Dir; filter: Filter; after: Option<Cursor>; per_page: number }>;

export type Counts = Readonly<Record<string, number>>;

// What one shard answered: `top` (rows) or `summary` (counts, no rows).
export type Read = Readonly<{ rows: readonly Row[]; version: number; pool_version: number; counts: Counts }>;

export type ListMsg =
  | Readonly<{ t: "read"; shard: string; result: Option<Read> }> // none: the call failed or timed out
  | Readonly<{ t: "pool"; record: Option<PoolRecord> }>;

export type ListEffect =
  | Readonly<{ t: "top"; shard: string; q: ShardQ }>
  | Readonly<{ t: "summary"; shard: string }>
  | Readonly<{ t: "fetch_pool"; version: number }>;

export type Stats = Readonly<{ shards_read: number; rows_fetched: number; refills: number; refetched: number }>;

export type Page = Readonly<{
  rows: readonly Row[];
  next: Option<Cursor>;
  counts: Counts;
  etag: string;
  k: number;
  pool_version: number;
  stats: Stats;
}>;

export type ListReply = Readonly<{ t: "pending" }> | Readonly<{ t: "page"; page: Page }> | Readonly<{ t: "failed" }>;

type Got = Readonly<{ rows: readonly Row[]; version: number; counts: Counts; full: boolean }>;

export type Phase =
  | Readonly<{ t: "reading"; waiting: readonly string[]; newest: number }>
  | Readonly<{ t: "refetching"; version: number }>
  | Readonly<{ t: "done" }>;

export type ListState = Readonly<{
  q: ListQ;
  record: PoolRecord;
  got: Readonly<Record<string, Got>>;
  phase: Phase;
  stats: Stats;
}>;

export type ListStep = Readonly<{ state: ListState; effects: readonly ListEffect[]; reply: ListReply }>;

// ---- pure pieces ---------------------------------------------------------------------------------

export const fetchSize = (per_page: number, k: number): number => Math.ceil((2 * per_page) / k) + 5;

export const encodeCursor = (c: Cursor): string => b64url(JSON.stringify(c));
export const decodeCursor = (s: string): Option<Cursor> => andThen(andThen(unb64url(s), json), pair(int, str));

// When an id appears twice (a re-home in progress) keep the row with the higher revision.
export const merge = (lists: readonly (readonly Row[])[], order: Order, dir: Dir): readonly Row[] => {
  // A Map keeps the last entry per key: sorted by revision, that is the highest one.
  const best = new Map(
    lists
      .flat()
      .toSorted((a, b) => a.revision - b.revision)
      .map((r) => [r.id, r] as const),
  );
  return [...best.values()].toSorted((a, b) => compareRows({ left: a, right: b, order, direction: dir }));
};

const fnv1a = (s: string): string =>
  Array.from(s, (c) => c.charCodeAt(0))
    .reduce((h, c) => Math.imul(h ^ c, 16777619) >>> 0, 2166136261)
    .toString(16)
    .padStart(8, "0");

// A hash of every shard's version plus the pool version.
export const etagOf = (pool_version: number, versions: readonly number[]): string =>
  `"${fnv1a(`${pool_version}:${versions.join(".")}`)}"`;

export const sumCounts = (all: readonly Counts[]): Counts => {
  const entries = all.flatMap((c) => Object.entries(c));
  const states = [...new Set(entries.map(([state]) => state))];
  return Object.fromEntries(
    states.map((state) => [state, entries.filter(([s]) => s === state).reduce((sum, [, n]) => sum + n, 0)] as const),
  );
};

// ---- the machine ---------------------------------------------------------------------------------

const noStats: Stats = { shards_read: 0, rows_fetched: 0, refills: 0, refetched: 0 };

const ask = (s: ListState, shard: string, after: Option<Cursor>): ListEffect =>
  s.q.per_page === 0
    ? { t: "summary", shard }
    : {
        t: "top",
        shard,
        q: {
          order: s.q.order,
          dir: s.q.dir,
          filter: s.q.filter,
          after,
          limit: fetchSize(s.q.per_page, s.record.listable.length),
        },
      };

const begin = (q: ListQ, record: PoolRecord, stats: Stats): ListStep => {
  const state: ListState = {
    q,
    record,
    got: {},
    phase: { t: "reading", waiting: record.listable, newest: record.version },
    stats,
  };
  return { state, effects: record.listable.map((shard) => ask(state, shard, q.after)), reply: { t: "pending" } };
};

export const listStart = (q: ListQ, record: PoolRecord): ListStep => begin(q, record, noStats);

const failed = (s: ListState): ListStep => ({ state: { ...s, phase: { t: "done" } }, effects: [], reply: { t: "failed" } });
const ignored = (s: ListState): ListStep => ({ state: s, effects: [], reply: { t: "pending" } });

const gots = (s: ListState): readonly Got[] => somes(s.record.listable.map((shard) => lookup(s.got, shard)));

// A shard that returned its full quota may hold rows that sort before the page's last row.
const needsMore = (s: ListState, shard: string, page: readonly Row[]): boolean =>
  match(lookup(s.got, shard), {
    none: () => false,
    some: (g) =>
      g.full &&
      match(last(g.rows), {
        none: () => false,
        some: (mine) =>
          page.length < s.q.per_page ||
          match(last(page), {
            none: () => false,
            some: (end) => compareCursor(cursorOf(mine, s.q.order), cursorOf(end, s.q.order), s.q.dir) < 0,
          }),
      }),
  });

const conclude = (s: ListState): ListStep => {
  const all = merge(
    gots(s).map((g) => g.rows),
    s.q.order,
    s.q.dir,
  );
  const page = all.slice(0, s.q.per_page);
  const needy = s.record.listable.filter((shard) => needsMore(s, shard, page));
  const more = all.length > page.length || gots(s).some((g) => g.full);
  const refill: ListState = {
    ...s,
    phase: { t: "reading", waiting: needy, newest: s.record.version },
    stats: { ...s.stats, refills: s.stats.refills + needy.length },
  };
  return needy.length > 0
    ? {
        state: refill,
        effects: needy.map((shard) =>
          ask(
            refill,
            shard,
            andThen(lookup(s.got, shard), (g) => map(last(g.rows), (r) => cursorOf(r, s.q.order))),
          ),
        ),
        reply: { t: "pending" },
      }
    : {
        state: { ...s, phase: { t: "done" } },
        effects: [],
        reply: {
          t: "page",
          page: {
            rows: page,
            next: more ? map(last(page), (r) => cursorOf(r, s.q.order)) : none,
            counts: sumCounts(gots(s).map((g) => g.counts)),
            etag: etagOf(
              s.record.version,
              gots(s).map((g) => g.version),
            ),
            k: s.record.listable.length,
            pool_version: s.record.version,
            stats: s.stats,
          },
        },
      };
};

type Reading = Extract<Phase, { t: "reading" }>;

const onRead = ({ state: s, phase: p, shard, read: r }: Readonly<{ state: ListState; phase: Reading; shard: string; read: Read }>): ListStep => {
  const before = match(lookup(s.got, shard), { some: (g) => g.rows, none: () => [] });
  const got: Got = {
    rows: [...before, ...r.rows],
    version: r.version,
    counts: r.counts,
    full: s.q.per_page > 0 && r.rows.length >= fetchSize(s.q.per_page, s.record.listable.length),
  };
  const waiting = p.waiting.filter((w) => w !== shard);
  const newest = Math.max(p.newest, r.pool_version);
  const next: ListState = {
    ...s,
    got: { ...s.got, [shard]: got },
    phase: { t: "reading", waiting, newest },
    stats: { ...s.stats, shards_read: s.stats.shards_read + 1, rows_fetched: s.stats.rows_fetched + r.rows.length },
  };
  return waiting.length > 0
    ? ignored(next)
    : newest > s.record.version
      ? // Version echo: a shard knows a newer pool than the record used. Fetch that version and start again.
        {
          state: { ...next, phase: { t: "refetching", version: newest } },
          effects: [{ t: "fetch_pool", version: newest }],
          reply: { t: "pending" },
        }
      : conclude(next);
};

export const listStep = (s: ListState, m: ListMsg): ListStep => {
  const p = s.phase;
  switch (m.t) {
    case "read":
      return p.t === "reading" && p.waiting.includes(m.shard)
        ? match(m.result, { some: (r) => onRead({ state: s, phase: p, shard: m.shard, read: r }), none: () => failed(s) })
        : ignored(s);
    case "pool":
      return p.t === "refetching"
        ? match(m.record, {
            some: (record) =>
              record.version > s.record.version
                ? begin(s.q, record, { ...s.stats, refetched: s.stats.refetched + 1 })
                : failed(s),
            none: () => failed(s),
          })
        : ignored(s);
  }
};

export const emptyRead: Read = { rows: [], version: 0, pool_version: 0, counts: {} };
export const noFilter: Filter = { state: none, label: none, assignee: none, creator: none, since: none };
export const firstPage = (per_page: number): ListQ => ({ order: "created", dir: "desc", filter: noFilter, after: none, per_page });
