// NamespaceDO: one Durable Object per namespace. Same entity machine and index sync as IssueDO;
// its row lives in the account's namespace pool.
import { retryable } from "cloudflare:durable-objects";
import type { Decoder } from "../core/decode.ts";
import { int, maybe, object, str } from "../core/decode.ts";
import type * as E from "../core/entity.ts";
import type { Place } from "../core/token.ts";
import { jurisdictionOf, locationOf } from "../core/token.ts";
import * as names from "../core/names.ts";
import type { Option } from "../core/option.ts";
import { andThen, map, match, nullable } from "../core/option.ts";
import type { EntityReply, Kind } from "./entity.ts";
import { EntityDO } from "./entity.ts";
import { placeOf, spaceOf } from "../rpc.ts";
import { one } from "./sql.ts";

const DDL = [
  `CREATE TABLE IF NOT EXISTS namespace (
    one INTEGER PRIMARY KEY CHECK (one = 1),
    updated_at INTEGER NOT NULL, archived INTEGER NOT NULL,
    jurisdiction TEXT NOT NULL, location_hint TEXT NOT NULL,
    revision INTEGER NOT NULL, shard TEXT, indexed_revision INTEGER NOT NULL DEFAULT 0,
    last_op TEXT NOT NULL)`,
];

// The identity table is shared with issues: for a namespace, `key` holds the normalized namespace name.
const identityRow: Decoder<E.Identity> = (u) =>
  map(object({ account: str, namespace: str, display_key: str, create_token: str, create_hash: str, creator: str, created_at: int })(u), (r) => ({
    account: r.account,
    namespace: r.namespace,
    id: r.namespace,
    display: r.display_key,
    create_token: r.create_token,
    create_hash: r.create_hash,
    creator: r.creator,
    created_at: r.created_at,
  }));

const namespaceRow = object({
  updated_at: int,
  archived: int,
  jurisdiction: jurisdictionOf,
  location_hint: locationOf,
  revision: int,
  shard: maybe(str),
  indexed_revision: int,
  last_op: str,
});

const kind: Kind = {
  cls: "namespace",
  object: "NamespaceDO",
  ddl: DDL,
  selfName: (i) => andThen(names.account(i.account), (a) => map(names.namespace(i.namespace), (n) => names.namespaceName(a, n))),
  load: (sql, identity) =>
    map(one({ sql, decoder: namespaceRow, query: "SELECT * FROM namespace", bindings: [] }), (r) => ({
      t: "live",
      identity,
      data: { t: "namespace", archived: r.archived === 1, place: { jurisdiction: r.jurisdiction, location_hint: r.location_hint } },
      updated_at: r.updated_at,
      last_op: r.last_op,
      sync: { revision: r.revision, indexed_revision: r.indexed_revision, home: r.shard },
    })),
  save: (sql, l) => {
    switch (l.data.t) {
      case "namespace":
        sql.exec(
          `INSERT OR REPLACE INTO namespace (one, updated_at, archived, jurisdiction, location_hint, revision, shard, indexed_revision, last_op)
           VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ...[l.updated_at, l.data.archived ? 1 : 0, l.data.place.jurisdiction, l.data.place.location_hint, l.sync.revision, nullable(l.sync.home), l.sync.indexed_revision, l.last_op],
        );
        break;
      case "issue":
        break;
    }
  },
};

export type CreateNamespace = Readonly<{
  account: string;
  namespace: string;
  display_name: string;
  create_token: string;
  hash: string;
  creator: string;
  place: Place; // where this namespace's issues and shards will live
  shards: readonly string[];
}>;
export type PatchNamespace = Readonly<{
  op: string;
  hash: string;
  if_revision: Option<number>;
  archived: Option<boolean>;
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
    return this.ctx.id.equals(spaceOf(this.ctx.exports.NamespaceDO, placeOf(this.ctx.id)).idFromName(name));
  }

  create(i: CreateNamespace): Promise<EntityReply> {
    return this.served({ method: "create", work: () => this.creating(i) });
  }
  private creating(i: CreateNamespace): Promise<EntityReply> {
    const identity = { account: i.account, namespace: i.namespace, id: i.namespace, display: i.display_name, create_token: i.create_token, create_hash: i.hash, creator: i.creator };
    const refusal = this.gate(this.createdWith(i.create_token, i.hash), false);
    return refusal.t === "some" ? Promise.resolve(this.refused(refusal.value)) : this.request({
      t: "create",
      address_ok: match(kind.selfName(identity), { some: (name) => this.isSelf(name), none: () => false }),
      identity,
      data: { t: "namespace", archived: false, place: i.place },
      shards: i.shards,
    }, true);
  }

  get(): Promise<EntityReply> {
    return this.served({ method: "get", work: () => this.request({ t: "get" }, true) });
  }

  patch(i: PatchNamespace): Promise<EntityReply> {
    return this.served({ method: "patch", work: () => this.patching(i) });
  }
  private patching(i: PatchNamespace): Promise<EntityReply> {
    const seen = this.seen(i.op, i.hash);
    return seen === "different"
      ? Promise.resolve(this.refused("key_reused"))
      : this.request({ t: "patch", op: i.op, hash: i.hash, seen: seen === "same", if_revision: i.if_revision, change: { t: "namespace", archived: i.archived }, shards: i.shards }, true);
  }

  // Every method above is idempotent: the runtime may run it again when it cannot tell whether a call arrived.
  static {
    const p = this.prototype;
    retryable(p.create, p.get, p.patch);
  }
}
