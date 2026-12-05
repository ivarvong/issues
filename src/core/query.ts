// The list query and the one ordering both shards and the merge use.
import type { Option } from "./option.ts";
import { is, match } from "./option.ts";
import type { Row } from "./types.ts";

export type Order = "created" | "updated";
export type Dir = "asc" | "desc";
export type Cursor = readonly [number, string]; // [sort value, id] of the last row returned

export type Filter = Readonly<{
  state: Option<string>; // none: every state
  label: Option<string>;
  assignee: Option<string>;
  creator: Option<string>;
  since: Option<number>; // updated_at >= since
}>;

export type ShardQ = Readonly<{ order: Order; dir: Dir; filter: Filter; after: Option<Cursor>; limit: number }>;

export const sortValue = (r: Row, order: Order): number => {
  switch (order) {
    case "created":
      return r.created_at;
    case "updated":
      return r.updated_at;
  }
};

export const cursorOf = (r: Row, order: Order): Cursor => [sortValue(r, order), r.id];

// Negative when `a` comes first. Sort value in the asked direction, then id ascending.
export const compareCursor = (a: Cursor, b: Cursor, dir: Dir): number => {
  const byValue = dir === "asc" ? a[0] - b[0] : b[0] - a[0];
  return byValue !== 0 ? byValue : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
};

export const compareRows = ({ left, right, order, direction }: Readonly<{ left: Row; right: Row; order: Order; direction: Dir }>): number =>
  compareCursor(cursorOf(left, order), cursorOf(right, order), direction);

const wants = <T>(want: Option<T>, test: (w: T) => boolean): boolean => match(want, { some: test, none: () => true });

export const matches = (r: Row, f: Filter): boolean =>
  wants(f.state, (s) => r.state === s) &&
  wants(f.label, (l) => r.labels.includes(l)) &&
  wants(f.assignee, (a) => is(r.assignee, a)) &&
  wants(f.creator, (c) => r.creator === c) &&
  wants(f.since, (t) => r.updated_at >= t);

// Reference semantics of IndexShard.top. The shell answers the same question in SQL.
export const selectTop = (rows: readonly Row[], q: ShardQ): readonly Row[] =>
  rows
    .filter((r) => matches(r, q.filter))
    .filter((r) => wants(q.after, (c) => compareCursor(cursorOf(r, q.order), c, q.dir) > 0))
    .toSorted((a, b) => compareRows({ left: a, right: b, order: q.order, direction: q.dir }))
    .slice(0, q.limit);
