// IssueDO: one Durable Object per issue (virtual actor), the system of record for its fields and comments.
// A thin shell over core/entity.ts. Every method is idempotent and marked retryable.
import { retryable } from "cloudflare:durable-objects";
import type { Decoder } from "../core/decode.ts";
import { array, int, jsonOf, maybe, object, oneOf, str } from "../core/decode.ts";
import type * as E from "../core/entity.ts";
import * as names from "../core/names.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, last, map, match, none, nullable } from "../core/option.ts";
import { LIMITS } from "../core/pool.ts";
import type { CommentReply, CommentsReply, EntityReply, Kind } from "./entity.ts";
import { EntityDO, awaitIndexOf } from "./entity.ts";
import { armedIn } from "../core/faults.ts";
import { arming, carrying, placeOf, spaceOf } from "../rpc.ts";
import { one } from "./sql.ts";

const DDL = [
  `CREATE TABLE IF NOT EXISTS issue (
    one INTEGER PRIMARY KEY CHECK (one = 1),
    updated_at INTEGER NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL,
    labels TEXT NOT NULL, assignee TEXT,
    comment_count INTEGER NOT NULL DEFAULT 0, next_comment_seq INTEGER NOT NULL DEFAULT 1,
    revision INTEGER NOT NULL, shard TEXT, indexed_revision INTEGER NOT NULL DEFAULT 0,
    last_op TEXT NOT NULL)`,
  // The body is up to 1 MiB and changes rarely; the issue row is rewritten on every write and again when the
  // index confirms. Kept apart, a comment or a label change does not rewrite the body.
  "CREATE TABLE IF NOT EXISTS body (one INTEGER PRIMARY KEY CHECK (one = 1), body TEXT NOT NULL)",
  `CREATE TABLE IF NOT EXISTS comment (
    seq INTEGER PRIMARY KEY, op TEXT NOT NULL, hash TEXT NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS comment_op ON comment (op)",
];

const identityRow: Decoder<E.Identity> = (u) =>
  map(object({ account: str, namespace: str, key: str, display_key: str, create_token: str, create_hash: str, creator: str, created_at: int })(u), (r) => ({
    account: r.account,
    namespace: r.namespace,
    id: r.key,
    display: r.display_key,
    create_token: r.create_token,
    create_hash: r.create_hash,
    creator: r.creator,
    created_at: r.created_at,
  }));

const issueRow = object({
  updated_at: int,
  title: str,
  body: str,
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

const kind: Kind = {
  cls: "issue",
  object: "IssueDO",
  ddl: DDL,
  selfName: (i) =>
    andThen(names.account(i.account), (a) => andThen(names.namespace(i.namespace), (n) => map(names.key(i.id), (k) => names.issueName(a, n, k)))),
  load: (sql, identity) =>
    map(one({ sql, decoder: issueRow, query: "SELECT issue.*, body.body FROM issue JOIN body ON body.one = issue.one", bindings: [] }), (r) => ({
      t: "live",
      identity,
      data: {
        t: "issue",
        title: r.title,
        body: r.body,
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
        const same = was.t === "live" && was.data.t === "issue" && was.data.body === body;
        (same ? [] : [body]).forEach((b) => sql.exec("INSERT OR REPLACE INTO body (one, body) VALUES (1, ?)", b));
        sql.exec(
          `INSERT OR REPLACE INTO issue (one, updated_at, title, state, labels, assignee, comment_count,
             next_comment_seq, revision, shard, indexed_revision, last_op)
           VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ...[l.updated_at, l.data.title, l.data.state, JSON.stringify(l.data.labels)],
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
  account: string;
  namespace: string;
  key: string;
  display_key: string;
  create_token: string;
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

export class IssueDO extends EntityDO {
  protected kind(): Kind {
    return kind;
  }
  protected identityOf(): Decoder<E.Identity> {
    return identityRow;
  }
  protected isSelf(name: string): boolean {
    return this.ctx.id.equals(spaceOf(this.ctx.exports.IssueDO, placeOf(this.ctx.id)).idFromName(name));
  }

  private comment(seq: number): Option<E.Comment> {
    return this.exists() ? one({ sql: this.sql, decoder: commentRow, query: "SELECT * FROM comment WHERE seq = ?", bindings: [seq] }) : none;
  }

  create(i: CreateIssue): Promise<EntityReply> {
    return this.served({ method: "create", work: () => carrying({ argument: i, work: () => this.creating(i) }) });
  }
  private creating(i: CreateIssue): Promise<EntityReply> {
    const identity = { account: i.account, namespace: i.namespace, id: i.key, display: i.display_key, create_token: i.create_token, create_hash: i.hash, creator: i.creator };
    const refusal = this.gate(this.createdWith(i.create_token, i.hash), i.archived);
    return refusal.t === "some"
      ? Promise.resolve(this.refused(refusal.value))
      : this.request({
      t: "create",
      // The object recomputes its own name from the fields it is asked to store, and refuses a mismatch.
      address_ok: match(kind.selfName(identity), { some: (name) => this.isSelf(name), none: () => false }),
      identity,
      data: { t: "issue", title: i.title, body: i.body, state: "open", labels: i.labels, assignee: i.assignee, comment_count: 0, next_comment_seq: 1 },
      shards: i.shards,
    }, awaitIndexOf(i));
  }

  get(): Promise<EntityReply> {
    return this.served({ method: "get", work: () => this.request({ t: "get" }, true) });
  }

  patch(i: PatchIssue): Promise<EntityReply> {
    return this.served({ method: "patch", work: () => carrying({ argument: i, work: () => this.patching(i) }) });
  }
  private patching(i: PatchIssue): Promise<EntityReply> {
    const seen = this.seen(i.op, i.hash);
    const refusal = this.gate(seen, i.archived);
    return refusal.t === "some"
      ? Promise.resolve(this.refused(refusal.value))
      : this.request({ t: "patch", op: i.op, hash: i.hash, seen: seen === "same", if_revision: i.if_revision, change: i.change, shards: i.shards }, awaitIndexOf(i));
  }

  addComment(i: Readonly<{ op: string; hash: string; author: string; body: string; archived: boolean; await_index: boolean; faults: readonly unknown[] }>): Promise<CommentReply> {
    return this.served({
      method: "addComment",
      work: () => {
        arming(armedIn(i)); // the fault rules armed for the request (rpc.ts)
        const replay = this.exists() ? one({ sql: this.sql, decoder: commentRow, query: "SELECT * FROM comment WHERE op = ?", bindings: [i.op] }) : none;
        return this.commentRequest({ t: "comment_add", op: i.op, hash: i.hash, author: i.author, body: i.body, replay }, { archived: i.archived, await_index: awaitIndexOf(i) });
      },
    });
  }

  editComment(i: Readonly<{ op: string; seq: number; body: string; archived: boolean }>): Promise<CommentReply> {
    return this.served({ method: "editComment", work: () => this.commentRequest({ t: "comment_edit", op: i.op, body: i.body, existing: this.comment(i.seq) }, { archived: i.archived, await_index: true }) });
  }

  removeComment(i: Readonly<{ op: string; seq: number; archived: boolean; await_index: boolean; faults: readonly unknown[] }>): Promise<CommentReply> {
    return this.served({ method: "removeComment", work: () => carrying({ argument: i, work: () => this.commentRequest({ t: "comment_remove", op: i.op, seq: i.seq, existing: this.comment(i.seq) }, { archived: i.archived, await_index: awaitIndexOf(i) }) }) });
  }

  // One page: at most `limit` comments and at most LIMITS.comment_page_bytes of body text, and never fewer
  // than one comment when one follows `after`. The inner LIMIT bounds what is read; the running sum of body
  // bytes then cuts the page (the first row's sum is its own length, so it always passes).
  listComments(i: Readonly<{ after: number; limit: number }>): Promise<CommentsReply> {
    return this.served({ method: "listComments", work: () => this.commentsListed(i) });
  }
  private commentsListed(i: Readonly<{ after: number; limit: number }>): CommentsReply {
    const comments = this.comments(
      commentRow,
      `SELECT seq, op, hash, author, body, created_at, updated_at FROM (
         SELECT *, length(CAST(body AS BLOB)) AS bytes, sum(length(CAST(body AS BLOB))) OVER (ORDER BY seq) AS bytes_through
         FROM (SELECT * FROM comment WHERE seq > ? ORDER BY seq LIMIT ?)
       ) WHERE bytes_through <= ? OR bytes_through = bytes ORDER BY seq`,
      i.after,
      i.limit,
      LIMITS.comment_page_bytes,
    );
    const through = getOr(map(last(comments), (c) => c.seq), i.after);
    return {
      outcome: this.exists() ? "ok" : "not_found",
      comments,
      more: this.comments(commentRow, "SELECT * FROM comment WHERE seq > ? ORDER BY seq LIMIT 1", through).length > 0,
      touched: [this.self()],
    };
  }

  // Every method above is idempotent: the runtime may run it again when it cannot tell whether a call arrived.
  static {
    const p = this.prototype;
    retryable(p.create, p.get, p.patch, p.addComment, p.editComment, p.removeComment, p.listComments, p.audit);
  }
}
