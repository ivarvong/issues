// IndexShard: one partition of a secondary index. Holds a small derived row per entity homed here.
// A thin shell over core/shard.ts. Every method is idempotent and marked retryable.
import { DurableObject } from "cloudflare:workers";
import { retryable } from "cloudflare:durable-objects";
import type { Decoder } from "../core/decode.ts";
import { array, int, jsonOf, maybe, num, object, str } from "../core/decode.ts";
import type { Counts } from "../core/merge.ts";
import * as names from "../core/names.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, map, match, none, nullable, some } from "../core/option.ts";
import { LIMITS } from "../core/pool.ts";
import type { ShardQ } from "../core/query.ts";
import * as S from "../core/shard.ts";
import { ONE_CALL } from "../core/cost.ts";
import type { Load, Outcome, Row, Touched } from "../core/types.ts";
import { call, limitsOf, placeOf, stubOf } from "../rpc.ts";
import { annotate } from "../telemetry.ts";
import type { Sql } from "../rpc/sqlite.ts";
import { background, carried, invoked } from "./invocation.ts";
import type { Tables } from "./sql.ts";
import { all, one, stored, tablesOf } from "./sql.ts";

const DDL = [
  // `seq` is SQLite's rowid: assigned max+1 on insert and kept on update, so max(seq) is the number of rows
  // ever inserted. That is the row count, as an estimate (it does not go down when a stray row is removed),
  // read in O(log n), once per wake. Nothing else counts rows.
  `CREATE TABLE IF NOT EXISTS row (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, display_id TEXT NOT NULL, revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    state TEXT NOT NULL, title TEXT NOT NULL, creator TEXT NOT NULL,
    assignee TEXT, comment_count INTEGER NOT NULL, labels TEXT NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS by_created ON row (created_at DESC, id)",
  "CREATE INDEX IF NOT EXISTS by_updated ON row (updated_at DESC, id)",
  `CREATE TABLE IF NOT EXISTS label (
    label TEXT NOT NULL, created_at INTEGER NOT NULL, id TEXT NOT NULL,
    PRIMARY KEY (label, created_at, id)) WITHOUT ROWID`,
  // `version` is a lease, not the current version: a number the version has not reached (core/shard.ts).
  `CREATE TABLE IF NOT EXISTS meta (
    one INTEGER PRIMARY KEY CHECK (one = 1),
    version INTEGER NOT NULL, pool_version INTEGER NOT NULL, writable INTEGER NOT NULL)`,
];

const rowOf: Decoder<Row> = object({
  id: str,
  display_id: str,
  revision: int,
  created_at: int,
  updated_at: int,
  state: str,
  title: str,
  creator: str,
  assignee: maybe(str),
  comment_count: int,
  labels: jsonOf(array(str)),
});
const metaOf = object({ version: int, pool_version: int, writable: int });
const COLUMNS = "id, display_id, revision, created_at, updated_at, state, title, creator, assignee, comment_count, labels";
const estimateOf = object({ n: maybe(num) });

// `load` and `rows` are the shard describing itself: database bytes, write rate, estimated rows. The entity
// forwards them in its event, so nothing else has to report them.
export type PutReply = Readonly<{ outcome: Outcome; pool_version: number; load: Load; rows: number; touched: Touched }>;
export type TopReply = Readonly<{ outcome: Outcome; rows: readonly Row[]; version: number; pool_version: number; counts: Counts; touched: Touched }>;
export type SummaryReply = Readonly<{
  outcome: Outcome;
  version: number;
  pool_version: number;
  counts: Counts;
  rows: number;
  writes_per_s: number;
  writable: boolean;
  touched: Touched;
}>;

// Keyset query. Column names come from a closed set, values are always bound.
// A label filter in creation order walks the label table, whose key is (label, created_at, id): it reads the
// matching rows only. Every other list walks `row` along the index of its order and stops at the limit.
const topQuery = (q: ShardQ): Readonly<{ text: string; bindings: readonly SqlStorageValue[] }> => {
  const byLabel = q.order === "created" ? q.filter.label : none;
  const column = byLabel.t === "some" ? "label.created_at" : q.order === "created" ? "row.created_at" : "row.updated_at";
  const id = byLabel.t === "some" ? "label.id" : "row.id";
  const clause = <T>(o: Option<T>, text: string, bind: (v: T) => readonly SqlStorageValue[]) =>
    match(o, { some: (v) => [{ text, bindings: bind(v) }], none: () => [] });
  const parts = [
    ...clause(q.filter.state, "row.state = ?", (v) => [v]),
    ...clause(q.filter.assignee, "row.assignee = ?", (v) => [v]),
    ...clause(q.filter.creator, "row.creator = ?", (v) => [v]),
    ...clause(q.filter.since, "row.updated_at >= ?", (v) => [v]),
    ...clause(byLabel, "label.label = ?", (v) => [v]),
    ...clause(byLabel.t === "some" ? none : q.filter.label, "EXISTS (SELECT 1 FROM label WHERE label.label = ? AND label.created_at = row.created_at AND label.id = row.id)", (v) => [v]),
    ...clause(q.after, `(${column} ${q.dir === "asc" ? ">" : "<"} ? OR (${column} = ? AND ${id} > ?))`, (c) => [c[0], c[0], c[1]]),
  ];
  const where = parts.length > 0 ? `WHERE ${parts.map((p) => p.text).join(" AND ")}` : "";
  return {
    text: `SELECT row.* FROM ${byLabel.t === "some" ? "label CROSS JOIN row ON row.id = label.id" : "row"} ${where} ORDER BY ${column} ${q.dir === "asc" ? "ASC" : "DESC"}, ${id} ASC LIMIT ?`,
    bindings: [...parts.flatMap((p) => p.bindings), q.limit],
  };
};

export class IndexShard extends DurableObject {
  private state: Option<S.Shard> = none;
  // Every statement of this object runs through this port, which brings its storage up to date first and counts it (sql.ts `stored`).
  private readonly sql: Sql = stored(this.ctx.storage).sql;
  // Every public method is one invocation: counted, and reported as one wide event (invocation.ts).
  private served<R extends Readonly<{ outcome: string; touched: Touched }>>({ method, work }: Readonly<{ method: string; work: () => R }>): Promise<R> {
    return invoked({ ctx: this.ctx, object: "IndexShard", method, work, outcome: (reply) => reply.outcome, identity: () => ({}), carry: carried });
  }

  // Whether the schema exists: asked of SQLite once per wake (sql.ts `Tables`), and known from then on, since
  // only this object's first write makes it.
  private readonly tables: Tables = tablesOf(this.sql);
  private exists(): boolean {
    return this.tables.has("meta");
  }

  // A shard that was never written answers from its initial state and stores nothing.
  private current(name: string): S.Shard {
    const sql = this.sql;
    // The database's size is a property, not a statement: it reads no rows.
    const bytes = (): number => this.ctx.storage.sql.databaseSize;
    return match(this.state, {
      some: (s) => ({ ...s, bytes: bytes() }),
      none: () => {
        const n = getOr(map(names.parseShard(name), (ref) => ref.n), 0);
        const kept = this.exists() ? one({ sql, decoder: metaOf, query: "SELECT * FROM meta", bindings: [] }) : none;
        const s: S.Shard = match(kept, {
          some: (m) => ({ ...S.woken(n, { version: m.version, pool_version: m.pool_version, writable: m.writable === 1 }), bytes: bytes() }),
          none: () => S.initial(n),
        });
        this.state = some(s);
        return s;
      },
    });
  }

  private row(id: string): Option<Row> {
    return this.exists() ? one({ sql: this.sql, decoder: rowOf, query: "SELECT * FROM row WHERE id = ?", bindings: [id] }) : none;
  }

  // Estimated rows: the highest seq. One index seek when the shard wakes; after that the shard counts the rows
  // it inserts (`inserted`), which is what the next seek would say.
  private estimate: Option<number> = none;
  private rows(): number {
    const sql = this.sql;
    const rows = match(this.estimate, {
      some: (held) => held,
      none: () => (this.exists() ? getOr(andThen(one({ sql, decoder: estimateOf, query: "SELECT max(seq) AS n FROM row", bindings: [] }), (e) => e.n), 0) : 0),
    });
    this.estimate = some(rows);
    return rows;
  }
  private inserted(): number {
    const rows = this.rows() + 1;
    this.estimate = some(rows);
    return rows;
  }

  private counts(): Counts {
    return { total: this.rows() };
  }

  private apply(name: string, shard: S.Shard, effects: readonly S.ShardEffect[]): void {
    const sql = this.sql;
    const writes = effects.filter((e) => e.t !== "ask_grow" && e.t !== "ask_seal");
    const making = writes.length > 0 && !this.exists();
    this.ctx.storage.transactionSync(() => {
      (making ? DDL : []).forEach((ddl) => sql.exec(ddl));
      writes.forEach((e) => {
        switch (e.t) {
          case "row_put":
            sql.exec(
              // An upsert, not a replace: the row keeps its seq when it changes. created_at is not in the SET:
              // an entity's never changes, and SQLite rewrites an index entry for every indexed column that is
              // named there, changed or not (measured: a row written for `by_created` on every put).
              `INSERT INTO row (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (id) DO UPDATE SET display_id = excluded.display_id, revision = excluded.revision,
                 updated_at = excluded.updated_at, state = excluded.state, title = excluded.title,
                 creator = excluded.creator, assignee = excluded.assignee, comment_count = excluded.comment_count, labels = excluded.labels`,
              ...[e.row.id, e.row.display_id, e.row.revision, e.row.created_at, e.row.updated_at, e.row.state, e.row.title],
              ...[e.row.creator, nullable(e.row.assignee), e.row.comment_count, JSON.stringify(e.row.labels)],
            );
            break;
          case "label_add":
            sql.exec("INSERT OR REPLACE INTO label (label, created_at, id) VALUES (?, ?, ?)", e.label, e.created_at, e.id);
            break;
          case "label_del":
            sql.exec("DELETE FROM label WHERE label = ? AND created_at = ? AND id = ?", e.label, e.created_at, e.id);
            break;
          case "meta":
            sql.exec(
              "INSERT OR REPLACE INTO meta (one, version, pool_version, writable) VALUES (1, ?, ?, ?)",
              ...[e.meta.version, e.meta.pool_version, e.meta.writable ? 1 : 0],
            );
            break;
        }
      });
    });
    this.tables.made(making ? ["meta"] : []);
    this.state = some(shard);
    // Growth and sealing are requested from the control plane, never awaited by the write that noticed.
    effects.forEach((e) => (e.t === "ask_grow" || e.t === "ask_seal" ? background({ ctx: this.ctx, work: this.ask(name, e) }) : none));
  }

  private async ask(name: string, e: Extract<S.ShardEffect, { t: "ask_grow" | "ask_seal" }>): Promise<void> {
    const ref = names.parseShard(name);
    const account = match(ref, { some: (r) => names.poolAccount(r.pool), none: () => none });
    await (ref.t === "some" && account.t === "some"
      ? call(
          "config.ask",
          () => e.t === "ask_grow"
            ? stubOf({ namespace: this.ctx.exports.AccountConfigDO, place: placeOf(this.ctx.id), name: names.accountName(account.value), bound_ms: LIMITS.rpc_pool_ms }).grow({
                pool: ref.value.pool,
                seen_version: e.seen_version,
              })
            : stubOf({ namespace: this.ctx.exports.AccountConfigDO, place: placeOf(this.ctx.id), name: names.accountName(account.value), bound_ms: LIMITS.rpc_pool_ms }).seal({
                pool: ref.value.pool,
                shard: name,
              }),
          LIMITS.rpc_pool_ms,
        )
      : Promise.resolve(none));
  }

  private touched(name: string): Touched {
    return [{ cls: "shard", name, via: "direct", cost: ONE_CALL }];
  }

  put(i: Readonly<{ shard: string; row: Row }>): Promise<PutReply> {
    return this.served({ method: "put", work: () => this.putting(i) });
  }
  private putting(i: Readonly<{ shard: string; row: Row }>): PutReply {
    const limits = limitsOf(this.env);
    const existing = this.row(i.row.id);
    // Read before the row goes in: a new row is then one more.
    const before = this.rows();
    const st = S.put({ shard: this.current(i.shard), existing, row: i.row, env: { now: Date.now() }, limits });
    this.apply(i.shard, st.shard, st.effects);
    const rows = existing.t === "none" && st.reply.outcome === "ok" ? this.inserted() : before;
    annotate("shard.put", {
      method: "put",
      jurisdiction: placeOf(this.ctx.id).jurisdiction,
      outcome: st.reply.outcome,
      id: i.row.id,
      revision: i.row.revision,
      db_bytes: st.reply.load.bytes,
      rows,
      writes_per_s: st.reply.load.writes_per_s,
    });
    return { ...st.reply, rows, touched: this.touched(i.shard) };
  }

  setPool(i: Readonly<{ shard: string; pool_version: number; writable: boolean }>): Promise<Readonly<{ outcome: Outcome; touched: Touched }>> {
    return this.served({ method: "setPool", work: () => this.poolSet(i) });
  }
  private poolSet(i: Readonly<{ shard: string; pool_version: number; writable: boolean }>): Readonly<{ outcome: Outcome; touched: Touched }> {
    const st = S.setPool(this.current(i.shard), i, limitsOf(this.env));
    this.apply(i.shard, st.shard, st.effects);
    annotate("shard.setPool", { method: "setPool", outcome: st.reply.outcome, pool_version: i.pool_version, writable: i.writable });
    return { ...st.reply, touched: this.touched(i.shard) };
  }

  top(i: Readonly<{ shard: string; q: ShardQ }>): Promise<TopReply> {
    return this.served({ method: "top", work: () => this.topRows(i) });
  }
  private topRows(i: Readonly<{ shard: string; q: ShardQ }>): TopReply {
    const s = this.current(i.shard);
    const query = topQuery(i.q);
    const rows = this.exists() ? all({ sql: this.sql, decoder: rowOf, query: query.text, bindings: query.bindings }) : [];
    return { outcome: "ok", rows, version: s.meta.version, pool_version: s.meta.pool_version, counts: {}, touched: this.touched(i.shard) };
  }

  summary(i: Readonly<{ shard: string }>): Promise<SummaryReply> {
    return this.served({ method: "summary", work: () => this.summarized(i) });
  }
  private summarized(i: Readonly<{ shard: string }>): SummaryReply {
    const s = this.current(i.shard);
    return {
      outcome: "ok",
      version: s.meta.version,
      pool_version: s.meta.pool_version,
      counts: this.counts(),
      rows: this.rows(),
      writes_per_s: S.writesPerSecond(s.rate, Date.now(), limitsOf(this.env)),
      writable: s.meta.writable,
      touched: this.touched(i.shard),
    };
  }

  // Every method above is idempotent: the runtime may run it again when it cannot tell whether a call arrived.
  static {
    const p = this.prototype;
    retryable(p.put, p.top, p.summary, p.setPool);
  }
}
