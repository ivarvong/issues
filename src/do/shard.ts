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
import type { Load, Outcome, Row, Touched } from "../core/types.ts";
import { bounded, limitsOf, within } from "../rpc.ts";
import { annotate } from "../telemetry.ts";
import { all, hasTable, one } from "./sql.ts";

const DDL = [
  // `seq` is SQLite's rowid: assigned max+1 on insert and kept on update, so max(seq) is the number of rows
  // ever inserted. That is the row count, as an estimate (it does not go down when a stray row is removed),
  // read in O(log n). Nothing else counts rows.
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
// Shards created before 2026-12-05 keyed `row` by id with no rowid. Rebuild once, oldest first, so seq follows
// creation order. Delete this once no such shard remains.
const MIGRATE = [
  "ALTER TABLE row RENAME TO row_old",
  "DROP INDEX IF EXISTS by_created",
  "DROP INDEX IF EXISTS by_updated",
  "DROP TABLE IF EXISTS count",
];
const estimateOf = object({ n: maybe(num) });

export type PutReply = Readonly<{ outcome: Outcome; pool_version: number; load: Load; touched: Touched }>;
export type RemoveReply = Readonly<{ outcome: Outcome; pool_version: number; load: Load; touched: Touched }>;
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
const topQuery = (q: ShardQ): Readonly<{ text: string; bindings: readonly SqlStorageValue[] }> => {
  const column = q.order === "created" ? "row.created_at" : "row.updated_at";
  const clause = <T>(o: Option<T>, text: string, bind: (v: T) => readonly SqlStorageValue[]) =>
    match(o, { some: (v) => [{ text, bindings: bind(v) }], none: () => [] });
  const parts = [
    ...clause(q.filter.state, "row.state = ?", (v) => [v]),
    ...clause(q.filter.assignee, "row.assignee = ?", (v) => [v]),
    ...clause(q.filter.creator, "row.creator = ?", (v) => [v]),
    ...clause(q.filter.since, "row.updated_at >= ?", (v) => [v]),
    ...clause(q.filter.label, "EXISTS (SELECT 1 FROM label WHERE label.label = ? AND label.created_at = row.created_at AND label.id = row.id)", (v) => [v]),
    ...clause(q.after, `(${column} ${q.dir === "asc" ? ">" : "<"} ? OR (${column} = ? AND row.id > ?))`, (c) => [c[0], c[0], c[1]]),
  ];
  const where = parts.length > 0 ? `WHERE ${parts.map((p) => p.text).join(" AND ")}` : "";
  return {
    text: `SELECT row.* FROM row ${where} ORDER BY ${column} ${q.dir === "asc" ? "ASC" : "DESC"}, row.id ASC LIMIT ?`,
    bindings: [...parts.flatMap((p) => p.bindings), q.limit],
  };
};

export class IndexShard extends DurableObject {
  private state: Option<S.Shard> = none;

  private exists(): boolean {
    return hasTable(this.ctx.storage.sql, "meta");
  }

  // A shard that was never written answers from its initial state and stores nothing.
  private current(name: string): S.Shard {
    const sql = this.ctx.storage.sql;
    return match(this.state, {
      some: (s) => ({ ...s, bytes: sql.databaseSize }),
      none: () => {
        const n = getOr(map(names.parseShard(name), (ref) => ref.n), 0);
        const stored = this.exists() ? one(sql, metaOf, "SELECT * FROM meta") : none;
        this.migrate();
        const s: S.Shard = match(stored, {
          some: (m) => ({ ...S.initial(n), meta: { version: m.version, pool_version: m.pool_version, writable: m.writable === 1 }, bytes: sql.databaseSize }),
          none: () => S.initial(n),
        });
        this.state = some(s);
        return s;
      },
    });
  }

  private row(id: string): Option<Row> {
    return this.exists() ? one(this.ctx.storage.sql, rowOf, "SELECT * FROM row WHERE id = ?", id) : none;
  }

  private migrate(): void {
    const sql = this.ctx.storage.sql;
    const old = hasTable(sql, "row") && all(sql, object({ sql: str }), "SELECT sql FROM sqlite_master WHERE name = 'row'").some((t) => t.sql.includes("WITHOUT ROWID"));
    (old ? [true] : []).forEach(() =>
      this.ctx.storage.transactionSync(() => {
        MIGRATE.forEach((q) => sql.exec(q));
        DDL.forEach((ddl) => sql.exec(ddl));
        sql.exec(`INSERT INTO row (${COLUMNS}) SELECT ${COLUMNS} FROM row_old ORDER BY created_at, id`);
        sql.exec("DROP TABLE row_old");
      }),
    );
  }

  // Estimated rows: the highest seq. One index seek.
  private rows(): number {
    const sql = this.ctx.storage.sql;
    return this.exists() ? getOr(andThen(one(sql, estimateOf, "SELECT max(seq) AS n FROM row"), (e) => e.n), 0) : 0;
  }

  private counts(): Counts {
    return { total: this.rows() };
  }

  private apply(name: string, shard: S.Shard, effects: readonly S.ShardEffect[]): void {
    const sql = this.ctx.storage.sql;
    const writes = effects.filter((e) => e.t !== "ask_grow" && e.t !== "ask_seal");
    this.ctx.storage.transactionSync(() => {
      (writes.length > 0 ? DDL : []).forEach((ddl) => sql.exec(ddl));
      writes.forEach((e) => {
        switch (e.t) {
          case "row_put":
            sql.exec(
              // An upsert, not a replace: the row keeps its seq when it changes.
              `INSERT INTO row (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (id) DO UPDATE SET display_id = excluded.display_id, revision = excluded.revision,
                 created_at = excluded.created_at, updated_at = excluded.updated_at, state = excluded.state, title = excluded.title,
                 creator = excluded.creator, assignee = excluded.assignee, comment_count = excluded.comment_count, labels = excluded.labels`,
              ...[e.row.id, e.row.display_id, e.row.revision, e.row.created_at, e.row.updated_at, e.row.state, e.row.title],
              ...[e.row.creator, nullable(e.row.assignee), e.row.comment_count, JSON.stringify(e.row.labels)],
            );
            break;
          case "row_del":
            sql.exec("DELETE FROM row WHERE id = ?", e.id);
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
    this.state = some(shard);
    // Growth and sealing are requested from the control plane, never awaited by the write that noticed.
    effects.forEach((e) => (e.t === "ask_grow" || e.t === "ask_seal" ? this.ctx.waitUntil(this.ask(name, e)) : none));
  }

  private async ask(name: string, e: Extract<S.ShardEffect, { t: "ask_grow" | "ask_seal" }>): Promise<void> {
    const ref = names.parseShard(name);
    const account = match(ref, { some: (r) => names.poolAcc(r.pool), none: () => none });
    await (ref.t === "some" && account.t === "some"
      ? bounded(
          e.t === "ask_grow"
            ? this.ctx.exports.AccountConfigDO.getByName(names.accountName(account.value), within(LIMITS.rpc_config_ms)).grow({
                pool: ref.value.pool,
                seen_version: e.seen_version,
              })
            : this.ctx.exports.AccountConfigDO.getByName(names.accountName(account.value), within(LIMITS.rpc_config_ms)).seal({
                pool: ref.value.pool,
                shard: name,
              }),
          LIMITS.rpc_config_ms,
        )
      : Promise.resolve(none));
  }

  private touched(name: string): Touched {
    return [{ cls: "shard", name, via: "direct" }];
  }

  // Size report: database bytes and row count, to Basin table issues.shard_sizes. No alarm: a shard reports when
  // it is written and the last report is older than shard_report_ms, so an idle shard costs nothing and its
  // last report stays true. Both numbers are cheap: SQLite knows its size, and rows is max(seq), an estimate.
  private reported_at = 0;
  private report(name: string, shard: S.Shard): void {
    const now = Date.now();
    const limits = limitsOf(this.env);
    const due = now - this.reported_at >= limits.shard_report_ms;
    this.reported_at = due ? now : this.reported_at;
    const row = {
      ts: new Date(now).toISOString(),
      pool: getOr(map(names.parseShard(name), (r) => r.pool), ""),
      shard: name,
      n: getOr(map(names.parseShard(name), (r) => r.n), 0),
      db_bytes: this.ctx.storage.sql.databaseSize,
      rows: this.rows(),
      writes_per_s: S.writesPerSecond(shard.rate, now, limits),
      version: shard.meta.version,
      pool_version: shard.meta.pool_version,
      writable: shard.meta.writable,
    };
    (due ? [row] : []).forEach((r) => {
      annotate("shard.report", { method: "report", outcome: "ok", db_bytes: r.db_bytes, rows: r.rows });
      this.ctx.waitUntil(bounded(this.env.SHARD_STATS.send([r]).then(() => true, () => false), LIMITS.rpc_stream_ms));
    });
  }

  put(i: Readonly<{ shard: string; row: Row }>): PutReply {
    const limits = limitsOf(this.env);
    const st = S.put(this.current(i.shard), this.row(i.row.id), i.row, { now: Date.now() }, limits);
    this.apply(i.shard, st.shard, st.effects);
    this.report(i.shard, st.shard);
    annotate("shard.put", { method: "put", outcome: st.reply.outcome, id: i.row.id, revision: i.row.revision });
    return { ...st.reply, touched: this.touched(i.shard) };
  }

  remove(i: Readonly<{ shard: string; id: string; revision: number }>): RemoveReply {
    const limits = limitsOf(this.env);
    const st = S.remove(this.current(i.shard), this.row(i.id), i.revision);
    this.apply(i.shard, st.shard, st.effects);
    annotate("shard.remove", { method: "remove", outcome: st.reply.outcome, id: i.id, revision: i.revision });
    return { ...st.reply, load: S.loadOf(st.shard, Date.now(), limits), touched: this.touched(i.shard) };
  }

  setPool(i: Readonly<{ shard: string; pool_version: number; writable: boolean }>): Readonly<{ outcome: Outcome; touched: Touched }> {
    const st = S.setPool(this.current(i.shard), i, limitsOf(this.env));
    this.apply(i.shard, st.shard, st.effects);
    annotate("shard.setPool", { method: "setPool", outcome: st.reply.outcome, pool_version: i.pool_version, writable: i.writable });
    return { ...st.reply, touched: this.touched(i.shard) };
  }

  top(i: Readonly<{ shard: string; q: ShardQ }>): TopReply {
    const s = this.current(i.shard);
    const query = topQuery(i.q);
    const rows = this.exists() ? all(this.ctx.storage.sql, rowOf, query.text, ...query.bindings) : [];
    return { outcome: "ok", rows, version: s.meta.version, pool_version: s.meta.pool_version, counts: {}, touched: this.touched(i.shard) };
  }

  summary(i: Readonly<{ shard: string }>): SummaryReply {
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
    retryable(p.put, p.remove, p.top, p.summary, p.setPool);
  }
}
