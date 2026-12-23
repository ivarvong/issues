// PoolDO: which index shards one pool has, and the growth of that pool. One object per pool, named by the pool:
// the ID of the namespace whose issues it lists, or of the account whose namespaces it lists (core/names.ts).
//
// It is an object of its own for two reasons. A shard finds it from its own name (`{pool}/{n}`) and nothing
// else, so a shard needs to know neither the account nor the namespace it belongs to. And an account that kept
// one of these records for every namespace that ever grew would be a collection without a bound (rule 15).
// Request paths never call it: a pool's version is echoed by its shards, and the record behind a version is read
// through ConfigEntry's cache. A thin shell over core/pool.ts. Every method is idempotent and marked retryable.
import { DurableObject } from "cloudflare:workers";
import { retryable } from "cloudflare:durable-objects";
import type { Decoder } from "../core/decode.ts";
import { array, int, jsonOf, maybe, object, oneOf, str } from "../core/decode.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, map, none, option, some } from "../core/option.ts";
import * as P from "../core/pool.ts";
import { ONE_CALL, costIn } from "../core/cost.ts";
import type { Outcome, Touch, Touched } from "../core/types.ts";
import { call, placeOf, stubOf } from "../rpc.ts";
import { annotate } from "../telemetry.ts";
import type { Sql } from "../rpc/sqlite.ts";
import { carried, invoked } from "./invocation.ts";
import type { Tables } from "./sql.ts";
import { one, stored, tablesOf } from "./sql.ts";

// Made by the first growth. A pool that never grew stores nothing and has the default record.
const TABLE = "pool";
const DDL = "CREATE TABLE IF NOT EXISTS pool (one INTEGER PRIMARY KEY CHECK (one = 1), record TEXT NOT NULL)";

const growthOf: Decoder<P.Growth> = (u) =>
  andThen(object({ t: oneOf(["stable", "announcing", "opening"]), fresh: maybe(array(str)), pending: maybe(array(str)) })(u), (g): Option<P.Growth> => {
    const fresh = getOr(g.fresh, []);
    const pending = getOr(g.pending, []);
    switch (g.t) {
      case "stable":
        return some({ t: "stable" });
      case "announcing":
        return some({ t: "announcing", fresh, pending });
      case "opening":
        return some({ t: "opening", fresh, pending });
    }
  });
export const poolRecordOf: Decoder<P.PoolRecord> = object({ version: int, listable: array(str), writable: array(str), growth: growthOf });

export type PoolReply = Readonly<{ outcome: Outcome; record: P.PoolRecord; touched: Touched }>;
type Run = Readonly<{ record: P.PoolRecord; touched: Touched }>;

export class PoolDO extends DurableObject {
  // Every statement of this object runs through this port, which brings its storage up to date first and counts it (sql.ts `stored`).
  private readonly sql: Sql = stored(this.ctx.storage).sql;
  private readonly tables: Tables = tablesOf(this.sql);
  // Every public method is one invocation: counted, and reported as one wide event (invocation.ts).
  private served<R extends Readonly<{ outcome: string; touched: Touched }>>({ method, work }: Readonly<{ method: string; work: () => R | Promise<R> }>): Promise<R> {
    return invoked({ ctx: this.ctx, object: "PoolDO", method, work, outcome: (reply) => reply.outcome, identity: () => ({ pool: this.pool() }), carry: carried });
  }

  // The pool's ID: this object's own name.
  private pool(): string {
    return getOr(option(this.ctx.id.name), "");
  }
  private self(): Touch {
    return { cls: "config", name: this.pool(), via: "direct", cost: ONE_CALL };
  }

  private record(): P.PoolRecord {
    const found = this.tables.has(TABLE) ? one({ sql: this.sql, decoder: object({ record: jsonOf(poolRecordOf) }), query: "SELECT record FROM pool", bindings: [] }) : none;
    return getOr(map(found, (f) => f.record), P.defaultRecord(this.pool()));
  }
  private store(records: readonly P.PoolRecord[]): void {
    const making = this.tables.unknown(TABLE);
    this.ctx.storage.transactionSync(() => {
      (making ? [DDL] : []).forEach((ddl) => this.sql.exec(ddl));
      records.forEach((record) => this.sql.exec("INSERT OR REPLACE INTO pool (one, record) VALUES (1, ?)", JSON.stringify(record)));
    });
    this.tables.made(making ? [TABLE] : []);
  }

  // Apply a step's effects: store version changes, send every setPool with a bound, feed the acks back.
  private async drive(st: P.ConfigStep, touched: Touched): Promise<Run> {
    const records = st.effects.flatMap((e) => (e.t === "store" ? [e.record] : []));
    (records.length > 0 ? [records] : []).forEach((storing) => this.store(storing));
    const calls = st.effects.flatMap((e) => (e.t === "set_pool" ? [e] : []));
    const answers = await Promise.all(
      calls.map(async (c) => {
        const answer = await call("shard.pool", () => stubOf({ namespace: this.ctx.exports.IndexShard, place: placeOf(this.ctx.id), name: c.shard, bound_ms: P.LIMITS.rpc_shard_write_ms }).setPool({ shard: c.shard, pool_version: c.pool_version, writable: c.writable }), P.LIMITS.rpc_shard_write_ms);
        // What the call cost, as the shard said on its own entry (nothing said, or no answer: one call).
        return { call: c, acked: answer.t === "some", cost: getOr(map(answer, (a) => costIn(a.touched[0])), ONE_CALL) };
      }),
    );
    // Fold every ack through the machine; a version change it produces is driven in turn.
    const folded = answers
      .filter((a) => a.acked)
      .reduce<Readonly<{ record: P.PoolRecord; effects: readonly P.ConfigEffect[] }>>(
        (sum, a) => {
          const next = P.poolStep(this.pool(), sum.record, { t: "ack", shard: a.call.shard, version: a.call.pool_version });
          return { record: next.record, effects: [...sum.effects, ...next.effects] };
        },
        // Folded onto the record as stored NOW, not as it was before the calls: another request may have
        // moved the pool while this one waited, and an ack for a version that is no longer current counts
        // for nothing. From here to the store there is no await, so nothing can come between.
        { record: this.record(), effects: [] },
      );
    const all_touched = [...touched, ...answers.map((a): Touch => ({ cls: "shard", name: a.call.shard, via: "direct", cost: a.cost }))];
    return folded.effects.length > 0 ? this.drive(folded, all_touched) : { record: folded.record, touched: all_touched };
  }

  private async step(m: P.ConfigMsg): Promise<PoolReply> {
    const run = await this.drive(P.poolStep(this.pool(), this.record(), m), [this.self()]);
    annotate("config.transition", { method: m.t, jurisdiction: placeOf(this.ctx.id).jurisdiction, outcome: "ok", "pool.version": run.record.version, "pool.k": run.record.listable.length, growth: run.record.growth.t });
    return { outcome: "ok", record: run.record, touched: run.touched };
  }

  getPool(): Promise<PoolReply> {
    return this.served({ method: "getPool", work: () => this.step({ t: "get" }) });
  }

  grow(i: Readonly<{ seen_version: number }>): Promise<PoolReply> {
    return this.served({ method: "grow", work: () => this.step({ t: "grow", seen_version: i.seen_version }) });
  }

  seal(i: Readonly<{ shard: string }>): Promise<PoolReply> {
    return this.served({ method: "seal", work: () => this.step({ t: "seal", shard: i.shard }) });
  }

  // Every method above is idempotent: the runtime may run it again when it cannot tell whether a call arrived.
  static {
    const p = this.prototype;
    retryable(p.getPool, p.grow, p.seal);
  }
}
