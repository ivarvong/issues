// NamespaceDO: one Durable Object per namespace. Same entity machine and index sync as IssueDO;
// its row lives in the account's namespace pool.
import { retryable } from "cloudflare:durable-objects";
import type { Decoder } from "../core/decode.ts";
import { int, maybe, object, str } from "../core/decode.ts";
import * as E from "../core/entity.ts";
import * as names from "../core/names.ts";
import type { Option } from "../core/option.ts";
import { andThen, map, match, nullable } from "../core/option.ts";
import type { EntityReply, Kind } from "./entity.ts";
import { EntityDO } from "./entity.ts";
import { all, one } from "./sql.ts";

const DDL = [
  `CREATE TABLE IF NOT EXISTS namespace (
    one INTEGER PRIMARY KEY CHECK (one = 1),
    updated_at INTEGER NOT NULL, archived INTEGER NOT NULL, list_max_age INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL, shard TEXT, indexed_revision INTEGER NOT NULL DEFAULT 0, pending_remove TEXT,
    last_op TEXT NOT NULL)`,
];

// The identity table is shared with issues: for a namespace, `key` holds the normalized namespace name.
const identityRow: Decoder<E.Identity> = (u) =>
  map(object({ acc: str, ns: str, display_key: str, create_token: str, creator: str, created_at: int })(u), (r) => ({
    acc: r.acc,
    ns: r.ns,
    id: r.ns,
    display: r.display_key,
    create_token: r.create_token,
    creator: r.creator,
    created_at: r.created_at,
  }));

// Added 2026-12-05. A namespace created before then gets the column on its next load.
const ADD_MAX_AGE = "ALTER TABLE namespace ADD COLUMN list_max_age INTEGER NOT NULL DEFAULT 0";
const hasMaxAge = (sql: SqlStorage): boolean => all(sql, object({ name: str }), "SELECT name FROM pragma_table_info('namespace')").some((c) => c.name === "list_max_age");

const nsRow = object({
  updated_at: int,
  archived: int,
  list_max_age: int,
  revision: int,
  shard: maybe(str),
  indexed_revision: int,
  pending_remove: maybe(str),
  last_op: str,
});

const kind: Kind = {
  cls: "ns",
  ddl: DDL,
  selfName: (i) => andThen(names.acc(i.acc), (a) => map(names.ns(i.ns), (n) => names.nsName(a, n))),
  load: (sql, identity) => {
    (hasMaxAge(sql) ? [] : [ADD_MAX_AGE]).forEach((q) => sql.exec(q));
    return map(one(sql, nsRow, "SELECT * FROM namespace"), (r) => ({
      t: "live",
      identity,
      data: { t: "ns", archived: r.archived === 1, list_max_age: r.list_max_age },
      updated_at: r.updated_at,
      last_op: r.last_op,
      sync: { revision: r.revision, indexed_revision: r.indexed_revision, placement: E.placement(r.shard, r.pending_remove) },
    }));
  },
  save: (sql, l) => {
    const p = l.sync.placement;
    switch (l.data.t) {
      case "ns":
        sql.exec(
          `INSERT OR REPLACE INTO namespace (one, updated_at, archived, list_max_age, revision, shard, indexed_revision, pending_remove, last_op)
           VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ...[l.updated_at, l.data.archived ? 1 : 0, l.data.list_max_age, l.sync.revision, nullable(E.homeOf(p)), l.sync.indexed_revision],
          ...[nullable(E.strayOf(p)), l.last_op],
        );
        break;
      case "issue":
        break;
    }
  },
};

export type CreateNamespace = Readonly<{
  acc: string;
  ns: string;
  display_name: string;
  create_token: string;
  creator: string;
  shards: readonly string[];
}>;
export type PatchNamespace = Readonly<{
  op: string;
  if_revision: Option<number>;
  archived: Option<boolean>;
  list_max_age: Option<number>;
  shards: readonly string[];
}>;

export class NamespaceDO extends EntityDO {
  protected kind(): Kind {
    return kind;
  }
  protected identityOf(): Decoder<E.Identity> {
    return identityRow;
  }
  protected isSelf(name: string): boolean {
    return this.ctx.id.equals(this.ctx.exports.NamespaceDO.idFromName(name));
  }

  create(i: CreateNamespace): Promise<EntityReply> {
    const identity = { acc: i.acc, ns: i.ns, id: i.ns, display: i.display_name, create_token: i.create_token, creator: i.creator };
    return this.request({
      t: "create",
      address_ok: match(kind.selfName(identity), { some: (name) => this.isSelf(name), none: () => false }),
      identity,
      data: { t: "ns", archived: false, list_max_age: 0 },
      shards: i.shards,
    });
  }

  get(): Promise<EntityReply> {
    return this.request({ t: "get" });
  }

  patch(i: PatchNamespace): Promise<EntityReply> {
    return this.request({ t: "patch", op: i.op, if_revision: i.if_revision, change: { t: "ns", archived: i.archived, list_max_age: i.list_max_age }, shards: i.shards });
  }

  // Every method above is idempotent: the runtime may run it again when it cannot tell whether a call arrived.
  static {
    const p = this.prototype;
    retryable(p.create, p.get, p.patch);
  }
}
