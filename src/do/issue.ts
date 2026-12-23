// IssueDO: one Durable Object per issue (virtual actor), the system of record for its fields and comments.
// A thin shell over core/entity.ts. Every method is idempotent and marked retryable.
import { retryable } from "cloudflare:durable-objects";
import type { Decoder } from "../core/decode.ts";
import { array, int, jsonOf, maybe, object, oneOf, str } from "../core/decode.ts";
import * as E from "../core/entity.ts";
import * as names from "../core/names.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, is, map, match, none, nullable, orElse, some } from "../core/option.ts";
import { LIMITS } from "../core/pool.ts";
import type { CommentReply, CommentsReply, EntityReply, Kind } from "./entity.ts";
import { EntityDO, awaitIndexOf, requestOf } from "./entity.ts";
import { armedIn } from "../core/faults.ts";
import { arming, carrying, placeOf, spaceOf } from "../rpc.ts";
import { one } from "./sql.ts";

// The whole issue in one row: its identity (the first lines of columns: written at create, never changed) and
// its state. `namespace_id` and `key` are its address. `namespace` is what its namespace was called when it was
// created, for logs and events only: an answer takes the name from the request's own URL. `body` is the body itself while it is short, and NULL once it has moved to the `body` table.
const DDL = `CREATE TABLE IF NOT EXISTS issue (
    one INTEGER PRIMARY KEY CHECK (one = 1),
    account_id TEXT NOT NULL, namespace_id TEXT NOT NULL, key TEXT NOT NULL, display_key TEXT NOT NULL,
    namespace TEXT NOT NULL,
    create_token TEXT NOT NULL, create_hash TEXT NOT NULL, creator TEXT NOT NULL, created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, title TEXT NOT NULL, body TEXT, state TEXT NOT NULL,
    labels TEXT NOT NULL, assignee TEXT,
    comment_count INTEGER NOT NULL, next_comment_seq INTEGER NOT NULL,
    revision INTEGER NOT NULL, shard TEXT, indexed_revision INTEGER NOT NULL,
    last_op TEXT NOT NULL)`;
// The issue row is rewritten on every write and again when the index confirms, so a long body does not live in
// it: past LIMITS.inline_body_characters it has a table of its own, made by the first write that needs it, and
// a comment or a label change does not rewrite it. A short body costs no table.
const BODY_DDL = "CREATE TABLE IF NOT EXISTS body (one INTEGER PRIMARY KEY CHECK (one = 1), body TEXT NOT NULL)";
const apart = (body: string): boolean => body.length > LIMITS.inline_body_characters;

const issueRow = object({
  account_id: str,
  namespace_id: str,
  namespace: str,
  key: str,
  display_key: str,
  create_token: str,
  create_hash: str,
  creator: str,
  created_at: int,
  updated_at: int,
  title: str,
  body: maybe(str),
  state: oneOf(["open", "closed"]),
  labels: jsonOf(array(str)),
  assignee: maybe(str),
  comment_count: int,
  next_comment_seq: int,
  revision: int,
  shard: maybe(str),
  indexed_revision: int,
  last_op: str,
});

const commentRow: Decoder<E.Comment> = object({ seq: int, op: str, hash: str, author: str, body: str, created_at: int, updated_at: int });
const sizedRow: Decoder<E.SizedComment> = (u) => andThen(commentRow(u), (comment) => map(object({ bytes: int })(u), (sized) => ({ comment, bytes: sized.bytes })));

const kind: Kind = {
  cls: "issue",
  object: "IssueDO",
  table: "issue",
  ddl: DDL,
  selfName: (i) =>
    andThen(names.namespaceId(i.namespace_id), (n) => map(names.key(i.id), (k) => names.issueName(n, k))),
  load: (sql) =>
    map(one({ sql, decoder: issueRow, query: "SELECT * FROM issue", bindings: [] }), (r) => ({
      t: "live",
      identity: { account_id: r.account_id, namespace_id: r.namespace_id, namespace: r.namespace, id: r.key, display: r.display_key, create_token: r.create_token, create_hash: r.create_hash, creator: r.creator, created_at: r.created_at },
      data: {
        t: "issue",
        title: r.title,
        // No body in the row: it is in its own table.
        body: getOr(orElse(r.body, () => map(one({ sql, decoder: object({ body: str }), query: "SELECT body FROM body", bindings: [] }), (held) => held.body)), ""),
        state: r.state,
        labels: r.labels,
        assignee: r.assignee,
        comment_count: r.comment_count,
        next_comment_seq: r.next_comment_seq,
      },
      updated_at: r.updated_at,
      last_op: r.last_op,
      sync: { revision: r.revision, indexed_revision: r.indexed_revision, home: r.shard },
    })),
  save: (sql, l, was) => {
    switch (l.data.t) {
      case "issue": {
        const body = l.data.body;
        const before = was.t === "live" && was.data.t === "issue" ? some(was.data.body) : none;
        const wasApart = getOr(map(before, apart), false);
        // A long body that changed is written to its own table (made now, unless the body before was there too);
        // a body that became short again leaves it.
        (apart(body) && !is(before, body) ? [body] : []).forEach((long) => {
          (wasApart ? [] : [BODY_DDL]).forEach((ddl) => sql.exec(ddl));
          sql.exec("INSERT OR REPLACE INTO body (one, body) VALUES (1, ?)", long);
        });
        (wasApart && !apart(body) ? ["DELETE FROM body"] : []).forEach((statement) => sql.exec(statement));
        const i = l.identity;
        sql.exec(
          `INSERT OR REPLACE INTO issue (one, account_id, namespace_id, key, display_key, namespace, create_token, create_hash, creator, created_at,
             updated_at, title, body, state, labels, assignee, comment_count, next_comment_seq, revision, shard, indexed_revision, last_op)
           VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ...[i.account_id, i.namespace_id, i.id, i.display, i.namespace, i.create_token, i.create_hash, i.creator, i.created_at],
          ...[l.updated_at, l.data.title, nullable(apart(body) ? none : some(body)), l.data.state, JSON.stringify(l.data.labels)],
          ...[nullable(l.data.assignee), l.data.comment_count, l.data.next_comment_seq, l.sync.revision],
          ...[nullable(l.sync.home), l.sync.indexed_revision, l.last_op],
        );
        break;
      }
      case "namespace":
        break;
    }
  },
};

export type CreateIssue = Readonly<{
  account_id: string;
  namespace_id: string;
  namespace: string;
  key: string;
  display_key: string;
  create_token: string;
  request_id: string; // the gateway request this send belongs to (entity.ts `requestOf`: absent means none)
  hash: string; // of the request: the same key with another request is refused
  creator: string;
  title: string;
  body: string;
  labels: readonly string[];
  assignee: Option<string>;
  shards: readonly string[];
  archived: boolean; // the namespace takes no new writes; a replay is still answered
  await_index: boolean; // wait for the index put before answering (see `awaitIndexOf`: absent means true)
  faults: readonly unknown[]; // the fault rules armed for the request (rpc.ts `carrying`: absent means none)
}>;
export type PatchIssue = Readonly<{ op: string; hash: string; if_revision: Option<number>; change: E.IssueChange; shards: readonly string[]; archived: boolean; await_index: boolean; faults: readonly unknown[] }>;

// An operator's import (docs/production.md): the issue as another deployment held it, its times and revision
// included. `next_comment_seq`: one past the greatest comment number the export holds.
export type ImportIssue = Readonly<{
  account_id: string;
  namespace_id: string;
  namespace: string;
  key: string;
  display_key: string;
  token: string; // the import's own: the same import sent again is a retry, another one is refused
  hash: string;
  creator: string;
  created_at: number;
  updated_at: number;
  revision: number;
  title: string;
  body: string;
  state: E.IssueState;
  labels: readonly string[];
  assignee: Option<string>;
  comment_count: number;
  next_comment_seq: number;
  shards: readonly string[];
}>;
export type ImportedComment = Readonly<{ seq: number; author: string; body: string; created_at: number; updated_at: number }>;

export class IssueDO extends EntityDO {
  protected kind(): Kind {
    return kind;
  }
  protected isSelf(name: string): boolean {
    return this.ctx.id.equals(spaceOf(this.ctx.exports.IssueDO, placeOf(this.ctx.id)).idFromName(name));
  }

  private comment(seq: number): Option<E.Comment> {
    return this.tables.has("comment") ? one({ sql: this.sql, decoder: commentRow, query: "SELECT * FROM comment WHERE seq = ?", bindings: [seq] }) : none;
  }

  create(i: CreateIssue): Promise<EntityReply> {
    return this.served({ method: "create", work: () => carrying({ argument: i, work: () => this.creating(i) }) });
  }
  private creating(i: CreateIssue): Promise<EntityReply> {
    const identity = { account_id: i.account_id, namespace_id: i.namespace_id, namespace: i.namespace, id: i.key, display: i.display_key, create_token: i.create_token, create_hash: i.hash, creator: i.creator };
    const refusal = this.gate(this.createdWith(i.create_token, i.hash), i.archived);
    return refusal.t === "some"
      ? Promise.resolve(this.refused(refusal.value))
      : this.request({ message: {
      t: "create",
      // The object recomputes its own name from the fields it is asked to store, and refuses a mismatch.
      address_ok: match(kind.selfName(identity), { some: (name) => this.isSelf(name), none: () => false }),
      identity,
      data: { t: "issue", title: i.title, body: i.body, state: "open", labels: i.labels, assignee: i.assignee, comment_count: 0, next_comment_seq: 1 },
      shards: i.shards,
    }, request_id: requestOf(i), await_index: awaitIndexOf(i) });
  }

  get(): Promise<EntityReply> {
    return this.served({ method: "get", work: () => this.request({ message: { t: "get" }, request_id: none, await_index: true }) });
  }

  patch(i: PatchIssue): Promise<EntityReply> {
    return this.served({ method: "patch", work: () => carrying({ argument: i, work: () => this.patching(i) }) });
  }
  private patching(i: PatchIssue): Promise<EntityReply> {
    const seen = this.seen(i.op, i.hash);
    const refusal = this.gate(seen, i.archived);
    return refusal.t === "some"
      ? Promise.resolve(this.refused(refusal.value))
      : this.request({ message: { t: "patch", op: i.op, hash: i.hash, seen: seen === "same", if_revision: i.if_revision, change: i.change, shards: i.shards }, request_id: none, await_index: awaitIndexOf(i) });
  }

  addComment(i: Readonly<{ op: string; request_id: string; hash: string; author: string; body: string; archived: boolean; await_index: boolean; faults: readonly unknown[] }>): Promise<CommentReply> {
    return this.served({
      method: "addComment",
      work: () => {
        arming(armedIn(i)); // the fault rules armed for the request (rpc.ts)
        const replay = this.tables.has("comment") ? one({ sql: this.sql, decoder: commentRow, query: "SELECT * FROM comment WHERE op = ?", bindings: [i.op] }) : none;
        return this.commentRequest({ t: "comment_add", op: i.op, hash: i.hash, author: i.author, body: i.body, replay }, { archived: i.archived, await_index: awaitIndexOf(i), request_id: requestOf(i) });
      },
    });
  }

  editComment(i: Readonly<{ op: string; seq: number; body: string; archived: boolean }>): Promise<CommentReply> {
    return this.served({ method: "editComment", work: () => this.commentRequest({ t: "comment_edit", op: i.op, body: i.body, existing: this.comment(i.seq) }, { archived: i.archived, await_index: true, request_id: none }) });
  }

  removeComment(i: Readonly<{ op: string; seq: number; archived: boolean; await_index: boolean; faults: readonly unknown[] }>): Promise<CommentReply> {
    return this.served({ method: "removeComment", work: () => carrying({ argument: i, work: () => this.commentRequest({ t: "comment_remove", op: i.op, seq: i.seq, existing: this.comment(i.seq) }, { archived: i.archived, await_index: awaitIndexOf(i), request_id: none }) }) });
  }

  importIssue(i: ImportIssue): Promise<EntityReply> {
    return this.served({ method: "importIssue", work: () => this.importing(i) });
  }
  private importing(i: ImportIssue): Promise<EntityReply> {
    const identity = { account_id: i.account_id, namespace_id: i.namespace_id, namespace: i.namespace, id: i.key, display: i.display_key, create_token: i.token, create_hash: i.hash, creator: i.creator, created_at: i.created_at };
    const refusal = this.gate(this.createdWith(i.token, i.hash), false);
    return refusal.t === "some" ? Promise.resolve(this.refused(refusal.value)) : this.request({ message: {
      t: "import",
      address_ok: match(kind.selfName(identity), { some: (name) => this.isSelf(name), none: () => false }),
      identity,
      data: { t: "issue", title: i.title, body: i.body, state: i.state, labels: i.labels, assignee: i.assignee, comment_count: i.comment_count, next_comment_seq: i.next_comment_seq },
      updated_at: i.updated_at,
      revision: i.revision,
      shards: i.shards,
    }, request_id: none, await_index: true });
  }
  // The request that added a comment is not in an export, so an imported comment has an operation id of its own.
  importComments(i: Readonly<{ token: string; comments: readonly ImportedComment[] }>): Promise<EntityReply> {
    const comments = i.comments.map((c): E.Comment => ({ ...c, op: `${i.token}/${c.seq}`, hash: "" }));
    return this.served({ method: "importComments", work: () => this.request({ message: { t: "import_comments", token: i.token, comments }, request_id: none, await_index: true }) });
  }

  // One page: at most `limit` comments and at most LIMITS.comment_page_bytes of body text, and never fewer
  // than one comment when one follows `after`. One statement reads at most one comment more than the page
  // can hold, each with the size of its body; core/entity.ts `commentPage` cuts the page and says whether more
  // follow. (Until 2026-12-06 a windowed query cut the page and a second statement asked whether more follow:
  // 6 rows read in 2 statements for a page of one comment.)
  listComments(i: Readonly<{ after: number; limit: number }>): Promise<CommentsReply> {
    return this.served({ method: "listComments", work: () => this.commentsListed(i) });
  }
  private commentsListed(i: Readonly<{ after: number; limit: number }>): CommentsReply {
    const fetched = this.comments(sizedRow, "SELECT *, length(CAST(body AS BLOB)) AS bytes FROM comment WHERE seq > ? ORDER BY seq LIMIT ?", i.after, i.limit + 1);
    return { outcome: this.exists() ? "ok" : "not_found", ...E.commentPage({ fetched, limit: i.limit, max_bytes: LIMITS.comment_page_bytes }), touched: [this.self()] };
  }

  // Every method above is idempotent: the runtime may run it again when it cannot tell whether a call arrived.
  static {
    const p = this.prototype;
    retryable(p.create, p.get, p.patch, p.addComment, p.editComment, p.removeComment, p.listComments, p.audit, p.importIssue, p.importComments);
  }
}
