// AccountDO: one account. What it is called, its revocation record, its feature-flag overrides (core/flags.ts)
// and the record of the tokens minted in it. Named by the account's permanent ID (core/names.ts).
// Request paths never call it directly: they read it through ConfigEntry's cache, with defaults. The size of a
// pool is not here: each pool has an object of its own (do/pool.ts), so nothing here grows with the account.
// Every method is idempotent and marked retryable.
import { DurableObject } from "cloudflare:workers";
import { retryable } from "cloudflare:durable-objects";
import type { Decoder } from "../core/decode.ts";
import { array, canonical, int, jsonOf, object, oneOf, str } from "../core/decode.ts";
import * as F from "../core/flags.ts";
import type { Option } from "../core/option.ts";
import { getOr, isSome, map, none, option } from "../core/option.ts";
import type { Minted, Revocations, Revoked, TokenCursor } from "../core/token.ts";
import { ACTIONS, MAX_TTL_S } from "../core/token.ts";
import { ONE_CALL } from "../core/cost.ts";
import * as names from "../core/names.ts";
import type { Outcome, Touch, Touched } from "../core/types.ts";
import { limitsOf, placeOf } from "../rpc.ts";
import { annotate } from "../telemetry.ts";
import type { Sql } from "../rpc/sqlite.ts";
import { carried, invoked } from "./invocation.ts";
import type { Tables } from "./sql.ts";
import { all, one, stored, tablesOf } from "./sql.ts";

// The account itself: made by its create, and by nothing else, so an account exists if and only if this table does.
// `name` is a label (core/names.ts `accountLabel`): it is shown and logged, and addresses nothing.
const ACCOUNT = "account";
const ACCOUNT_DDL = "CREATE TABLE IF NOT EXISTS account (one INTEGER PRIMARY KEY CHECK (one = 1), name TEXT NOT NULL, create_token TEXT NOT NULL, create_hash TEXT NOT NULL, created_at INTEGER NOT NULL)";
const accountRow = object({ name: str, create_token: str, create_hash: str, created_at: int });
// All four are made together, by the first revocation or flag override: an object has all of them or none.
const DDL = [
  "CREATE TABLE IF NOT EXISTS revoked (token_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS revocation (one INTEGER PRIMARY KEY CHECK (one = 1), revoked_before INTEGER NOT NULL)",
  // How many times the revocation record was written. It only ever rises, so it orders two copies of the
  // record: the mark and the count of revoked tokens do not (entries leave when they expire).
  "CREATE TABLE IF NOT EXISTS revocation_version (one INTEGER PRIMARY KEY CHECK (one = 1), version INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS flag_overrides (one INTEGER PRIMARY KEY CHECK (one = 1), version INTEGER NOT NULL, flags TEXT NOT NULL)",
];
// The table whose presence says the schema is there.
const SCHEMA = "revoked";
// The record of mints: made by the first mint recorded.
//   minted        one row per token minted in the account and not yet tidied away, in mint order. Everything
//                 about the token but the token. Keyed by issue time, so a page of the list is a range.
//   minted_expiry what the tidying walks: the expired rows, oldest first, without reading the rest.
const MINTED = "minted";
const MINTED_DDL = [
  "CREATE TABLE IF NOT EXISTS minted (issued_at INTEGER NOT NULL, token_id TEXT NOT NULL, ancestors TEXT NOT NULL, root_issued_at INTEGER NOT NULL, scope TEXT NOT NULL, actions TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (issued_at, token_id)) WITHOUT ROWID",
  "CREATE INDEX IF NOT EXISTS minted_expiry ON minted (expires_at)",
];
// A row of `minted`: the two lists are stored as JSON text.
const mintedRow: Decoder<Minted> = object({ token_id: str, ancestors: jsonOf(array(str)), root_issued_at: int, scope: str, actions: jsonOf(array(oneOf(ACTIONS))), issued_at: int, expires_at: int });
// The revocation record is bounded (LIMITS.max_revoked). At the bound, a single-token revocation is refused
// and the caller revokes by time instead. A revocation is never silently left out of the record.

// An account as it is read: `created` is true for the create that made it.
export type AccountReply = Readonly<{ outcome: Outcome; created: boolean; name: string; created_at: number; touched: Touched }>;
// `name`: what the account is called, "" for one that was never created (a reserved internal-* account has no
// create). It rides this record because this is the one record of an account that every request reads anyway.
// `version`: rises with every revoke. Of two copies of the record, the one with the greater version is the newer.
export type RevocationsReply = Readonly<{ outcome: Outcome; full: boolean; name: string; version: number; revoked_before: number; revoked: readonly string[]; touched: Touched }>;
// token: that token and every token minted from it; `expires_at` (seconds) is when the entry may be dropped.
// before: ms. Every token whose root was issued before it. The mark only ever moves forward.
export type Revoke = Readonly<{ t: "token"; token_id: string; expires_at: number }> | Readonly<{ t: "before"; before: number }>;

// `outcome`: ok, or precondition_failed when `if_version` is not the version held. Either way `overrides` is
// what the object holds now.
// The record of mints (README "Listing tokens"). `tokens`: a page in mint order, unexpired only. `revoked_before`
// and `revoked`: the revocation record as it stands for those tokens and their ancestors, read in the same
// call, so the page and its revocations are one moment.
export type MintRecordReply = Readonly<{ outcome: Outcome; touched: Touched }>;
export type TokensReply = Readonly<{ outcome: Outcome; tokens: readonly Minted[]; more: boolean; revoked_before: number; revoked: readonly Revoked[]; touched: Touched }>;

export type OverridesReply = Readonly<{ outcome: Outcome; overrides: F.Overrides; touched: Touched }>;
const overridesRow: Decoder<F.Overrides> = object({ version: int, flags: jsonOf(F.overrideFlagsOf) });
const sameFlags = (a: F.Overrides["flags"], b: F.Overrides["flags"]): boolean => canonical(F.overrideFlagsJson(a)) === canonical(F.overrideFlagsJson(b));

export class AccountDO extends DurableObject {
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
    return invoked({ ctx: this.ctx, object: "AccountDO", method, work, outcome: (reply) => reply.outcome, identity: () => ({ account_id: this.id() }), carry: carried });
  }

  // The account's ID: this object's own name.
  private id(): string {
    return getOr(option(this.ctx.id.name), "");
  }
  private self(): Touch {
    return { cls: "config", name: this.id(), via: "direct", cost: ONE_CALL };
  }

  // ---- the account ------------------------------------------------------------------------------------------
  private account(): Option<Readonly<{ name: string; create_token: string; create_hash: string; created_at: number }>> {
    return this.tables.has(ACCOUNT) ? one({ sql: this.sql, decoder: accountRow, query: "SELECT name, create_token, create_hash, created_at FROM account", bindings: [] }) : none;
  }
  // A reserved account is there by its name; any other one is there once it was created.
  private exists(): boolean {
    return names.internal(this.id()) || isSome(this.account());
  }

  create(i: Readonly<{ name: string; create_token: string; hash: string }>): Promise<AccountReply> {
    return this.served({ method: "create", work: () => this.creating(i) });
  }
  private creating(i: Readonly<{ name: string; create_token: string; hash: string }>): AccountReply {
    const sql = this.sql;
    const held = this.account();
    const created_at = Date.now();
    (held.t === "none" ? [i] : []).forEach((account) => {
      this.ctx.storage.transactionSync(() => {
        sql.exec(ACCOUNT_DDL);
        sql.exec("INSERT INTO account (one, name, create_token, create_hash, created_at) VALUES (1, ?, ?, ?, ?)", account.name, account.create_token, account.hash, created_at);
      });
      this.tables.made([ACCOUNT]);
    });
    const now = getOr(held, { name: i.name, create_token: i.create_token, create_hash: i.hash, created_at });
    const outcome: Outcome = now.create_token !== i.create_token ? "conflict" : now.create_hash !== i.hash ? "key_reused" : "ok";
    annotate("config.transition", { method: "create", jurisdiction: placeOf(this.ctx.id).jurisdiction, outcome });
    return { outcome, created: held.t === "none", name: now.name, created_at: now.created_at, touched: [this.self()] };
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
    return { outcome: "ok", full: false, name: getOr(map(this.account(), (a) => a.name), ""), ...this.revocations(), touched: [this.self()] };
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
  // An account that was never created records nothing, and so is minted no token: an ID mistyped in a mint is
  // refused here and never becomes an empty account.
  recordMint(i: Readonly<{ minted: Minted }>): Promise<MintRecordReply> {
    return this.served({ method: "recordMint", work: (): MintRecordReply => (this.exists() ? this.recording(i.minted) : { outcome: "not_found", touched: [this.self()] }) });
  }
  private recording(minted: Minted): MintRecordReply {
    const sql = this.sql;
    const now = Date.now();
    // Asked once per wake: a mint is rare, so the object is usually woken by it, and a probe is cheaper than
    // running the three CREATE statements again.
    const making = !this.tables.has(MINTED);
    const tidied = this.ctx.storage.transactionSync(() => {
      (making ? MINTED_DDL : []).forEach((ddl) => sql.exec(ddl));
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
    // Only the revocations that can bear on this page: each token's own id and its ancestors', looked up by key.
    const family = [...new Set(tokens.flatMap((t) => [t.token_id, ...t.ancestors]))];
    const exists = this.made();
    const revoked_before = exists ? getOr(map(one({ sql, decoder: object({ revoked_before: int }), query: "SELECT revoked_before FROM revocation", bindings: [] }), (r) => r.revoked_before), 0) : 0;
    // A single-token revocation is held until MAX_TTL_S after it was made (entry/gateway.ts `revokeToken`), so
    // that is when it was made.
    const revoked: readonly Revoked[] =
      exists && family.length > 0
        ? all({ sql, decoder: object({ token_id: str, expires_at: int }), query: "SELECT token_id, expires_at FROM revoked WHERE token_id IN (SELECT value FROM json_each(?)) AND expires_at > ?", bindings: [JSON.stringify(family), Math.floor(now / 1000)] }).map((r) => ({ token_id: r.token_id, at: (r.expires_at - MAX_TTL_S) * 1000 }))
        : [];
    return { outcome: "ok", tokens, more: read.length > limit, revoked_before, revoked, touched: [this.self()] };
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
    retryable(p.create, p.getRevocations, p.revoke, p.getFlagOverrides, p.setFlagOverrides, p.recordMint, p.listTokens);
  }
}
