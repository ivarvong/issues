// AccountConfigDO: the control plane for one account. Pool records, the revocation record, the account's
// feature-flag overrides (core/flags.ts) and the record of the tokens minted in it.
// Request paths never call it directly: they read it through ConfigEntry's cache, with defaults.
// A thin shell over core/pool.ts. Every method is idempotent and marked retryable.
import { DurableObject } from "cloudflare:workers";
import { retryable } from "cloudflare:durable-objects";
import type { Decoder } from "../core/decode.ts";
import { array, canonical, int, jsonOf, maybe, object, oneOf, str } from "../core/decode.ts";
import * as F from "../core/flags.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, map, none, option, some } from "../core/option.ts";
import * as P from "../core/pool.ts";
import type { Minted, Revocations, Revoked, TokenCursor } from "../core/token.ts";
import { ACTIONS, MAX_TTL_S } from "../core/token.ts";
import { ONE_CALL, costIn } from "../core/cost.ts";
import type { Outcome, Touch, Touched } from "../core/types.ts";
import { call, limitsOf, placeOf, stubOf } from "../rpc.ts";
import { annotate } from "../telemetry.ts";
import type { Sql } from "../rpc/sqlite.ts";
import { carried, invoked } from "./invocation.ts";
import type { Tables } from "./sql.ts";
import { all, one, stored, tablesOf } from "./sql.ts";

// All five are made together, by the object's first write of any kind: an object has all of them or none.
const DDL = [
  "CREATE TABLE IF NOT EXISTS pool (name TEXT PRIMARY KEY, record TEXT NOT NULL) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS revoked (token_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS revocation (one INTEGER PRIMARY KEY CHECK (one = 1), revoked_before INTEGER NOT NULL)",
  // How many times the revocation record was written. It only ever rises, so it orders two copies of the
  // record: the mark and the count of revoked tokens do not (entries leave when they expire).
  "CREATE TABLE IF NOT EXISTS revocation_version (one INTEGER PRIMARY KEY CHECK (one = 1), version INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS flag_overrides (one INTEGER PRIMARY KEY CHECK (one = 1), version INTEGER NOT NULL, flags TEXT NOT NULL)",
];
// The table whose presence says the schema is there.
const SCHEMA = "pool";
// The record of mints: made by the first mint recorded, apart from the five above, so an object that holds
// them (it has seen a revoke or a pool) and one that does not are both brought to it by a mint.
//   minted        one row per token minted in the account and not yet tidied away, in mint order. Everything
//                 about the token but the token. Keyed by issue time, so a page of the list is a range.
//   minted_expiry what the tidying walks: the expired rows, oldest first, without reading the rest.
//   minted_since  when this object began recording: the issue time of the first token it recorded. Every
//                 token issued since is in the record; one issued before it may not be (it may predate recording).
const MINTED = "minted";
const MINTED_DDL = [
  "CREATE TABLE IF NOT EXISTS minted (issued_at INTEGER NOT NULL, token_id TEXT NOT NULL, ancestors TEXT NOT NULL, root_issued_at INTEGER NOT NULL, scope TEXT NOT NULL, actions TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (issued_at, token_id)) WITHOUT ROWID",
  "CREATE INDEX IF NOT EXISTS minted_expiry ON minted (expires_at)",
  "CREATE TABLE IF NOT EXISTS minted_since (one INTEGER PRIMARY KEY CHECK (one = 1), since INTEGER NOT NULL)",
];
// A row of `minted`: the two lists are stored as JSON text.
const mintedRow: Decoder<Minted> = object({ token_id: str, ancestors: jsonOf(array(str)), root_issued_at: int, scope: str, actions: jsonOf(array(oneOf(ACTIONS))), issued_at: int, expires_at: int });
// The revocation record is bounded (LIMITS.max_revoked). At the bound, a single-token revocation is refused
// and the caller revokes by time instead. A revocation is never silently left out of the record.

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
// `version`: rises with every revoke. Of two copies of the record, the one with the greater version is the newer.
export type RevocationsReply = Readonly<{ outcome: Outcome; full: boolean; version: number; revoked_before: number; revoked: readonly string[]; touched: Touched }>;
// token: that token and every token minted from it; `expires_at` (seconds) is when the entry may be dropped.
// before: ms. Every token whose root was issued before it. The mark only ever moves forward.
export type Revoke = Readonly<{ t: "token"; token_id: string; expires_at: number }> | Readonly<{ t: "before"; before: number }>;

// `outcome`: ok, or precondition_failed when `if_version` is not the version held. Either way `overrides` is
// what the object holds now.
// The record of mints (README "Listing tokens"). `tokens`: a page in mint order, unexpired only. `revoked_before`
// and `revoked`: the revocation record as it stands for those tokens and their ancestors, read in the same
// call, so the page and its revocations are one moment. `since`: when recording began (ms), none if no mint
// was ever recorded.
export type MintRecordReply = Readonly<{ outcome: Outcome; touched: Touched }>;
export type TokensReply = Readonly<{ outcome: Outcome; tokens: readonly Minted[]; more: boolean; revoked_before: number; revoked: readonly Revoked[]; since: Option<number>; touched: Touched }>;

export type OverridesReply = Readonly<{ outcome: Outcome; overrides: F.Overrides; touched: Touched }>;
const overridesRow: Decoder<F.Overrides> = object({ version: int, flags: jsonOf(F.overrideFlagsOf) });
const sameFlags = (a: F.Overrides["flags"], b: F.Overrides["flags"]): boolean => canonical(F.overrideFlagsJson(a)) === canonical(F.overrideFlagsJson(b));

type Run = Readonly<{ record: P.PoolRecord; touched: Touched }>;

export class AccountConfigDO extends DurableObject {
  // Every statement of this object runs through this port, which brings its storage up to date first and counts it (sql.ts `stored`).
  private readonly sql: Sql = stored(this.ctx.storage).sql;
  // Whether the schema is there: asked of SQLite once per wake, not on every read (sql.ts `Tables`).
  private readonly tables: Tables = tablesOf(this.sql);
  private made(): boolean {
    return this.tables.has(SCHEMA);
  }
  // One write, in one transaction, making the schema first if this object does not know it has it.
  private write<T>(work: () => T): T {
    const making = this.tables.unknown(SCHEMA);
    const done = this.ctx.storage.transactionSync(() => {
      (making ? DDL : []).forEach((ddl) => this.sql.exec(ddl));
      return work();
    });
    this.tables.made(making ? [SCHEMA] : []);
    return done;
  }
  // Every public method is one invocation: counted, and reported as one wide event (invocation.ts).
  private served<R extends Readonly<{ outcome: string; touched: Touched }>>({ method, work }: Readonly<{ method: string; work: () => R | Promise<R> }>): Promise<R> {
    return invoked({ ctx: this.ctx, object: "AccountConfigDO", method, work, outcome: (reply) => reply.outcome, identity: () => ({}), carry: carried });
  }

  private self(): Touch {
    return { cls: "config", name: getOr(option(this.ctx.id.name), ""), via: "direct", cost: ONE_CALL };
  }

  private stored(pool: string): P.PoolRecord {
    const sql = this.sql;
    const found = this.made() ? one({ sql, decoder: object({ record: jsonOf(poolRecordOf) }), query: "SELECT record FROM pool WHERE name = ?", bindings: [pool] }) : none;
    return getOr(map(found, (f) => f.record), P.defaultRecord(pool));
  }

  // Apply a step's effects: store version changes, send every setPool with a bound, feed the acks back.
  private async drive(pool: string, st: P.ConfigStep, touched: Touched): Promise<Run> {
    const sql = this.sql;
    const records = st.effects.flatMap((e) => (e.t === "store" ? [e.record] : []));
    (records.length > 0 ? [records] : []).forEach((storing) => this.write(() => storing.forEach((record) => sql.exec("INSERT OR REPLACE INTO pool (name, record) VALUES (?, ?)", pool, JSON.stringify(record)))));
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
          const next = P.poolStep(pool, sum.record, { t: "ack", shard: a.call.shard, version: a.call.pool_version });
          return { record: next.record, effects: [...sum.effects, ...next.effects] };
        },
        // Folded onto the record as stored NOW, not as it was before the calls: another request may have
        // moved the pool while this one waited, and an ack for a version that is no longer current counts
        // for nothing. From here to the store there is no await, so nothing can come between.
        { record: this.stored(pool), effects: [] },
      );
    const all_touched = [...touched, ...answers.map((a): Touch => ({ cls: "shard", name: a.call.shard, via: "direct", cost: a.cost }))];
    return folded.effects.length > 0 ? this.drive(pool, folded, all_touched) : { record: folded.record, touched: all_touched };
  }

  private async step(pool: string, m: P.ConfigMsg): Promise<PoolReply> {
    const before = this.stored(pool);
    const run = await this.drive(pool, P.poolStep(pool, before, m), [this.self()]);
    annotate("config.transition", { method: m.t, jurisdiction: placeOf(this.ctx.id).jurisdiction, outcome: "ok", "pool.version": run.record.version, "pool.k": run.record.listable.length, growth: run.record.growth.t });
    return { outcome: "ok", record: run.record, touched: run.touched };
  }

  getPool(i: Readonly<{ pool: string }>): Promise<PoolReply> {
    return this.served({ method: "getPool", work: () => this.step(i.pool, { t: "get" }) });
  }

  grow(i: Readonly<{ pool: string; seen_version: number }>): Promise<PoolReply> {
    return this.served({ method: "grow", work: () => this.step(i.pool, { t: "grow", seen_version: i.seen_version }) });
  }

  seal(i: Readonly<{ pool: string; shard: string }>): Promise<PoolReply> {
    return this.served({ method: "seal", work: () => this.step(i.pool, { t: "seal", shard: i.shard }) });
  }

  private revocations(): Revocations & Readonly<{ version: number }> {
    const sql = this.sql;
    const exists = this.made();
    return {
      version: getOr(map(exists ? one({ sql, decoder: object({ version: int }), query: "SELECT version FROM revocation_version", bindings: [] }) : none, (r) => r.version), 0),
      revoked_before: exists ? getOr(map(one({ sql, decoder: object({ revoked_before: int }), query: "SELECT revoked_before FROM revocation", bindings: [] }), (r) => r.revoked_before), 0) : 0,
      // The table never holds more than LIMITS.max_revoked unexpired rows (see `revoke`), so this is the whole set.
      revoked: exists ? all({ sql, decoder: object({ token_id: str }), query: "SELECT token_id FROM revoked WHERE expires_at > ?", bindings: [Math.floor(Date.now() / 1000)] }).map((r) => r.token_id) : [],
    };
  }

  private revocationsHeld(): RevocationsReply {
    return { outcome: "ok", full: false, ...this.revocations(), touched: [this.self()] };
  }
  getRevocations(): Promise<RevocationsReply> {
    return this.served({ method: "getRevocations", work: () => this.revocationsHeld() });
  }

  revoke(i: Revoke): Promise<RevocationsReply> {
    return this.served({ method: "revoke", work: () => this.revoking(i) });
  }
  private revoking(i: Revoke): RevocationsReply {
    const sql = this.sql;
    const now_s = Math.floor(Date.now() / 1000);
    const max = limitsOf(this.env).max_revoked;
    const full = this.write(() => {
      sql.exec("DELETE FROM revoked WHERE expires_at <= ?", now_s); // expired entries are dropped on later writes
      // Every revoke counts, changed or not: all the version has to do is rise whenever the record changes.
      sql.exec("INSERT INTO revocation_version (one, version) VALUES (1, 1) ON CONFLICT (one) DO UPDATE SET version = version + 1");
      const held = getOr(map(one({ sql, decoder: object({ n: int }), query: "SELECT count(*) AS n FROM revoked WHERE token_id != ?", bindings: [i.t === "token" ? i.token_id : ""] }), (r) => r.n), 0);
      switch (i.t) {
        case "token":
          (held < max ? [i] : []).forEach((r) => sql.exec("INSERT OR REPLACE INTO revoked (token_id, expires_at) VALUES (?, ?)", r.token_id, r.expires_at));
          return held >= max;
        case "before":
          sql.exec(
            "INSERT INTO revocation (one, revoked_before) VALUES (1, ?) ON CONFLICT (one) DO UPDATE SET revoked_before = max(revoked_before, excluded.revoked_before)",
            i.before,
          );
          return false;
      }
    });
    annotate("config.transition", { method: "revoke", jurisdiction: placeOf(this.ctx.id).jurisdiction, outcome: full ? "full" : "ok" });
    return { ...this.revocationsHeld(), full };
  }

  // One row per mint, written before the token is handed out (entry/gateway.ts `mintToken` says why in that
  // order). Idempotent: a retry carries the same token id and issue time, and the row is there already. Each
  // mint also drops up to LIMITS.minted_tidy rows that have expired, oldest first, so the table holds the
  // unexpired tokens and what expired since the last few mints, and never grows past that.
  recordMint(i: Readonly<{ minted: Minted }>): Promise<MintRecordReply> {
    return this.served({ method: "recordMint", work: () => this.recording(i.minted) });
  }
  private recording(minted: Minted): MintRecordReply {
    const sql = this.sql;
    const now = Date.now();
    // Asked once per wake: a mint is rare, so the object is usually woken by it, and a probe is cheaper than
    // running the three CREATE statements again.
    const making = !this.tables.has(MINTED);
    const tidied = this.ctx.storage.transactionSync(() => {
      (making ? MINTED_DDL : []).forEach((ddl) => sql.exec(ddl));
      (making ? [Math.min(now, minted.issued_at)] : []).forEach((since) => sql.exec("INSERT OR IGNORE INTO minted_since (one, since) VALUES (1, ?)", since));
      const dropped = sql.exec("DELETE FROM minted WHERE (issued_at, token_id) IN (SELECT issued_at, token_id FROM minted WHERE expires_at <= ? ORDER BY expires_at LIMIT ?) RETURNING token_id", now, limitsOf(this.env).minted_tidy).toArray().length;
      sql.exec(
        "INSERT OR IGNORE INTO minted (issued_at, token_id, ancestors, root_issued_at, scope, actions, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        minted.issued_at, minted.token_id, JSON.stringify(minted.ancestors), minted.root_issued_at, minted.scope, JSON.stringify(minted.actions), minted.expires_at,
      );
      return dropped;
    });
    this.tables.made(making ? [MINTED] : []);
    annotate("config.transition", { method: "recordMint", jurisdiction: placeOf(this.ctx.id).jurisdiction, outcome: "ok", "minted.tidied": tidied });
    return { outcome: "ok", touched: [this.self()] };
  }

  // A page of the unexpired tokens after `after`, in mint order, and the revocations that bear on them.
  listTokens(i: Readonly<{ after: Option<TokenCursor>; limit: number }>): Promise<TokensReply> {
    return this.served({ method: "listTokens", work: () => this.tokensListed(i) });
  }
  private tokensListed(i: Readonly<{ after: Option<TokenCursor>; limit: number }>): TokensReply {
    const sql = this.sql;
    const now = Date.now();
    const limit = Math.max(1, Math.min(i.limit, limitsOf(this.env).token_page));
    const after = getOr(i.after, { issued_at: -1, token_id: "" });
    const recording = this.tables.has(MINTED);
    const read = recording
      ? all({ sql, decoder: mintedRow, query: "SELECT token_id, ancestors, root_issued_at, scope, actions, issued_at, expires_at FROM minted WHERE (issued_at, token_id) > (?, ?) AND expires_at > ? ORDER BY issued_at, token_id LIMIT ?", bindings: [after.issued_at, after.token_id, now, limit + 1] })
      : [];
    const tokens = read.slice(0, limit);
    const since = recording ? map(one({ sql, decoder: object({ since: int }), query: "SELECT since FROM minted_since", bindings: [] }), (r) => r.since) : none;
    // Only the revocations that can bear on this page: each token's own id and its ancestors', looked up by key.
    const family = [...new Set(tokens.flatMap((t) => [t.token_id, ...t.ancestors]))];
    const exists = this.made();
    const revoked_before = exists ? getOr(map(one({ sql, decoder: object({ revoked_before: int }), query: "SELECT revoked_before FROM revocation", bindings: [] }), (r) => r.revoked_before), 0) : 0;
    // A single-token revocation is held until MAX_TTL_S after it was made (entry/gateway.ts `revokeToken`), so
    // that is when it was made. Every row stored since the epoch froze was written that way.
    const revoked: readonly Revoked[] =
      exists && family.length > 0
        ? all({ sql, decoder: object({ token_id: str, expires_at: int }), query: "SELECT token_id, expires_at FROM revoked WHERE token_id IN (SELECT value FROM json_each(?)) AND expires_at > ?", bindings: [JSON.stringify(family), Math.floor(now / 1000)] }).map((r) => ({ token_id: r.token_id, at: (r.expires_at - MAX_TTL_S) * 1000 }))
        : [];
    return { outcome: "ok", tokens, more: read.length > limit, revoked_before, revoked, since, touched: [this.self()] };
  }

  private overrides(): F.Overrides {
    const sql = this.sql;
    return getOr(this.made() ? one({ sql, decoder: overridesRow, query: "SELECT version, flags FROM flag_overrides", bindings: [] }) : none, F.NO_OVERRIDES);
  }

  getFlagOverrides(): Promise<OverridesReply> {
    return this.served({ method: "getFlagOverrides", work: (): OverridesReply => ({ outcome: "ok", overrides: this.overrides(), touched: [this.self()] }) });
  }

  // A whole-document replace, applied only on top of the version the caller read. The same write sent again
  // finds its own document already current and is answered ok, so a retry is exact.
  setFlagOverrides(i: Readonly<{ if_version: number; flags: F.Overrides["flags"] }>): Promise<OverridesReply> {
    return this.served({ method: "setFlagOverrides", work: () => this.overridesSet(i) });
  }
  private overridesSet(i: Readonly<{ if_version: number; flags: F.Overrides["flags"] }>): OverridesReply {
    const sql = this.sql;
    // Read and replace with no await between them: nothing can come in between.
    const held = this.overrides();
    const done = F.precondition({ if_version: i.if_version, held_version: held.version, same: sameFlags(held.flags, i.flags) });
    (done === "apply" ? [{ version: held.version + 1, flags: i.flags }] : []).forEach((next) =>
      this.write(() =>
        sql.exec("INSERT OR REPLACE INTO flag_overrides (one, version, flags) VALUES (1, ?, ?)", next.version, JSON.stringify(F.overrideFlagsJson(next.flags))),
      ),
    );
    const overrides = this.overrides();
    annotate("config.transition", { method: "setFlagOverrides", jurisdiction: placeOf(this.ctx.id).jurisdiction, outcome: done, "overrides.version": overrides.version });
    return { outcome: done === "stale" ? "precondition_failed" : "ok", overrides, touched: [this.self()] };
  }

  // Every method above is idempotent: the runtime may run it again when it cannot tell whether a call arrived.
  static {
    const p = this.prototype;
    retryable(p.getPool, p.grow, p.seal, p.getRevocations, p.revoke, p.getFlagOverrides, p.setFlagOverrides, p.recordMint, p.listTokens);
  }
}
