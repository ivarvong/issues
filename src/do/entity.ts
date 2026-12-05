// The shell shared by IssueDO and NamespaceDO. It loads state, calls core/entity.ts, applies the effects
// and replies. No decision is made here: every branch below is plumbing.
//
//   request -> step() -> store effects in ONE synchronous transaction -> shard calls leave -> reply
//   shard answer or timeout -> step(shard_reply) -> same again
import { DurableObject } from "cloudflare:workers";
import { int, object } from "../core/decode.ts";
import type { Decoder } from "../core/decode.ts";
import * as E from "../core/entity.ts";
import type { Option } from "../core/option.ts";
import { getOr, map, match, none, option, some } from "../core/option.ts";
import { LIMITS } from "../core/pool.ts";
import type { Loads } from "../core/pool.ts";
import type { Fail, Outcome, Touch, Touched } from "../core/types.ts";
import { bounded, within } from "../rpc.ts";
import { annotate, transition } from "../telemetry.ts";
import { all, hasTable, one } from "./sql.ts";

export type EntityReply = Readonly<{
  outcome: Outcome;
  entity: Option<E.Live>;
  created: boolean;
  indexed: boolean;
  rehomed: boolean;
  index_lag_ms: Option<number>;
  pool_version: number; // the newest pool version a shard echoed during this request (0: none heard)
  loads: Loads; // what the shards said about their load, for the gateway's two-choice placement
  touched: Touched;
}>;
export type CommentReply = Readonly<{ outcome: Outcome; comment: Option<E.Comment>; touched: Touched }>;
export type CommentsReply = Readonly<{ outcome: Outcome; comments: readonly E.Comment[]; touched: Touched }>;

// What differs between an issue and a namespace: its table, its own name, and how its row is stored.
export type Kind = Readonly<{
  cls: "issue" | "ns";
  ddl: readonly string[];
  selfName: (i: Omit<E.Identity, "created_at">) => Option<string>;
  load: (sql: SqlStorage, identity: E.Identity) => Option<E.Live>;
  save: (sql: SqlStorage, live: E.Live) => void;
}>;

const streamRow = object({ revision: int });

const IDENTITY_DDL = `CREATE TABLE IF NOT EXISTS identity (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  acc TEXT NOT NULL, ns TEXT NOT NULL, key TEXT NOT NULL, display_key TEXT NOT NULL,
  create_token TEXT NOT NULL, creator TEXT NOT NULL, created_at INTEGER NOT NULL)`;

export type AuditVerdict = "ok" | "absent" | "orphan" | "behind" | "ahead" | "stray";
export type AuditReply = Readonly<{ verdict: AuditVerdict; revision: number; indexed_revision: number }>;

// `since`: the number of shard calls sent before this request began. A request owns only the calls sent
// after it began; the reply to an earlier request's call, landing while this one waits, is not its touch.
// ---- event stream ------------------------------------------------------------------------------------
// One row per committed revision goes to the Pipelines stream (then Basin, for analytics and reconciliation).
// It is the row the index gets, plus the address: no title, no body. Rows are idempotent by (key, revision):
// a query takes the highest revision per key, so a duplicate or a skipped intermediate revision is harmless.
//
//   caught_up --commit--> behind --send ok--> caught_up
//                         behind --send fails or times out--> behind   (retried on the next touch of the entity)
//
// `streamed` is durable, so a crash between commit and send leaves the entity behind, not silently done.
const STREAM_DDL = "CREATE TABLE IF NOT EXISTS stream (one INTEGER PRIMARY KEY CHECK (one = 1), revision INTEGER NOT NULL)";
type EventRow = Readonly<Record<string, string | number>>;
const eventOf = (cls: string, l: E.Live): EventRow => {
  const r = E.toRow(l);
  return {
    ts: new Date(r.updated_at).toISOString(),
    kind: cls,
    acc: l.identity.acc,
    ns: l.identity.ns,
    key: r.id,
    display_key: r.display_id,
    revision: r.revision,
    state: r.state,
    labels: JSON.stringify(r.labels),
    ...(r.assignee.t === "some" ? { assignee: r.assignee.value } : {}),
    creator: r.creator,
    comment_count: r.comment_count,
    created_at: new Date(r.created_at).toISOString(),
  };
};

// The same fact as an Analytics Engine point, for the fast path (seconds, sampled at volume, no acknowledgement,
// so nothing tracks it: Basin is the complete record, this is the quick one). Column order is the schema:
//   index1  acc/ns (the sampling key)
//   blobs   kind, acc, ns, key, state, transition, creator
//   doubles revision, comment_count, labels
const pointOf = (cls: string, transitionName: string, l: E.Live) => {
  const r = E.toRow(l);
  return {
    indexes: [`${l.identity.acc}/${l.identity.ns}`.slice(0, 96)],
    blobs: [cls, l.identity.acc, l.identity.ns, r.id, r.state, transitionName, r.creator],
    doubles: [r.revision, r.comment_count, r.labels.length],
  };
};

type Watch = { since: number; touched: Touch[]; rehomed: boolean; loads: Loads; pool_version: number };

export abstract class EntityDO extends DurableObject {
  protected abstract kind(): Kind;
  protected abstract identityOf(): Decoder<E.Identity>;
  protected abstract isSelf(name: string): boolean;

  private state: Option<E.State> = none;
  private changed = Promise.withResolvers<boolean>();
  private readonly watches = new Set<Watch>();
  private sent = 0;
  private streamed: Option<number> = none;
  private streaming = false;

  private current(): E.State {
    const sql = this.ctx.storage.sql;
    return match(this.state, {
      some: (s) => s,
      none: () => {
        // A read of a missing name writes nothing: no table is created until a create succeeds.
        const identity = hasTable(sql, "identity") ? one(sql, this.identityOf(), "SELECT * FROM identity") : none;
        const live = match(identity, { some: (i) => this.kind().load(sql, i), none: () => none });
        const s = E.recover(getOr<E.Entity>(live, E.absent));
        this.state = some(s);
        return s;
      },
    });
  }

  private persist(e: E.Effect): void {
    const sql = this.ctx.storage.sql;
    switch (e.t) {
      case "store_identity": {
        [IDENTITY_DDL, ...this.kind().ddl].forEach((ddl) => sql.exec(ddl));
        const i = e.identity;
        sql.exec(
          "INSERT INTO identity (one, acc, ns, key, display_key, create_token, creator, created_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?)",
          ...[i.acc, i.ns, i.id, i.display, i.create_token, i.creator, i.created_at],
        );
        break;
      }
      case "store":
        this.kind().save(sql, e.live);
        break;
      case "store_comment": {
        const c = e.comment;
        sql.exec(
          "INSERT OR REPLACE INTO comment (seq, op, author, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          ...[c.seq, c.op, c.author, c.body, c.created_at, c.updated_at],
        );
        break;
      }
      case "delete_comment":
        sql.exec("DELETE FROM comment WHERE seq = ?", e.seq);
        break;
      case "call_shard":
        break;
    }
  }

  // One transition: decide, commit, then let the calls leave.
  private dispatch(m: E.Msg): E.Reply {
    const was = this.current();
    const before = was.entity;
    const step = E.step(was, m, { now: Date.now() });
    this.ctx.storage.transactionSync(() => step.effects.forEach((e) => this.persist(e)));
    this.state = some(step.state);
    step.effects.forEach((e) => (e.t === "call_shard" ? this.ctx.waitUntil(this.callShard(e)) : none));
    this.ctx.waitUntil(this.publish());
    const after = step.state.entity;
    const committed = after.t === "live" && after.sync.revision > (before.t === "live" ? before.sync.revision : 0) ? some(after) : none;
    map(committed, (live) => this.env.METRICS.writeDataPoint(pointOf(this.kind().cls, m.t, live)));
    transition(this.kind().cls, m.t, step.reply.t === "fail" ? step.reply.outcome : "ok", step.effects.map((e) => e.t), step.state.entity);
    return step.reply;
  }

  private streamedRevision(): number {
    const sql = this.ctx.storage.sql;
    const held = match(this.streamed, {
      some: (n) => n,
      none: () => (hasTable(sql, "stream") ? getOr(map(one(sql, streamRow, "SELECT revision FROM stream"), (r) => r.revision), 0) : 0),
    });
    this.streamed = some(held);
    return held;
  }

  // Send the current revision if the stream is behind and no send is in flight. One send at a time per entity.
  private async publish(): Promise<void> {
    const entity = this.current().entity;
    const owed = entity.t === "live" && !this.streaming && entity.sync.revision > this.streamedRevision() ? some(entity) : none;
    await match(owed, { some: (live) => this.send(live), none: () => Promise.resolve() });
  }

  private async send(live: E.Live): Promise<void> {
    this.streaming = true;
    const revision = live.sync.revision;
    const sent = await bounded(
      this.env.EVENTS.send([eventOf(this.kind().cls, live)]).then(
        () => true,
        () => false,
      ),
      LIMITS.rpc_stream_ms,
    );
    this.streaming = false;
    const ok = getOr(sent, false);
    const sql = this.ctx.storage.sql;
    const reached = Math.max(revision, this.streamedRevision());
    (ok ? [reached] : []).forEach((r) =>
      this.ctx.storage.transactionSync(() => {
        sql.exec(STREAM_DDL);
        sql.exec("INSERT OR REPLACE INTO stream (one, revision) VALUES (1, ?)", r);
      }),
    );
    this.streamed = ok ? some(reached) : this.streamed;
    annotate("stream.send", { method: "send", outcome: ok ? "ok" : sent.t === "none" ? "timeout" : "error", revision });
    // A revision committed while this send was in flight is sent next. A failure waits for the next touch.
    await (ok ? this.publish() : Promise.resolve());
  }

  private async callShard(e: Extract<E.Effect, { t: "call_shard" }>): Promise<void> {
    this.sent += 1;
    const seq = this.sent;
    const stub = this.ctx.exports.IndexShard.getByName(e.shard, within(LIMITS.rpc_shard_write_ms));
    const answer =
      e.op === "put"
        ? await bounded(stub.put({ shard: e.shard, row: e.row }), LIMITS.rpc_shard_write_ms)
        : await bounded(stub.remove({ shard: e.shard, id: e.id, revision: e.revision }), LIMITS.rpc_shard_write_ms);
    const result: E.ShardResult = match(answer, { some: (a) => a.outcome, none: () => "error" });
    [...this.watches].filter((w) => seq > w.since).forEach((w) => {
      // Re-home (spec: "on busy, sealed, an error or a timeout, re-home"): this request already tried another
      // shard. That includes a first placement whose first candidate refused, where no home existed yet.
      const elsewhere = w.touched.some((t) => t.cls === "shard" && t.name !== e.shard);
      w.touched.push({ cls: "shard", name: e.shard, via: "direct" });
      w.rehomed = w.rehomed || (e.op === "put" && (e.role === "rehome" || elsewhere));
      w.pool_version = Math.max(w.pool_version, getOr(map(answer, (a) => a.pool_version), 0));
      w.loads = match(answer, { some: (a) => ({ ...w.loads, [e.shard]: a.load }), none: () => w.loads });
    });
    this.dispatch({ t: "shard_reply", op: e.op, shard: e.shard, revision: e.op === "put" ? e.row.revision : e.revision, result });
    const waiting = this.changed;
    this.changed = Promise.withResolvers<boolean>();
    waiting.resolve(true);
  }

  private indexedNow(revision: number): boolean {
    const entity = this.current().entity;
    return entity.t === "live" && E.isIndexed(entity, revision);
  }

  // The awaited put: wait until `revision` is acknowledged by a shard, or the bound passes.
  private async indexedWithin(revision: number, deadline: number): Promise<boolean> {
    const left = deadline - Date.now();
    const wait = !this.indexedNow(revision) && left > 0;
    const again = wait ? await bounded(this.changed.promise, left) : none;
    return again.t === "some" ? this.indexedWithin(revision, deadline) : this.indexedNow(revision);
  }

  // Audit: is the row a shard holds for this entity one the entity agrees with? Read-only.
  //   absent  the shard holds a row for an entity that does not exist
  //   orphan  the entity does not count this shard as home or stray
  //   behind  the shard holds less than the entity was told it holds
  //   ahead   the shard holds a revision the entity never committed
  //   stray   a known leftover the entity still owes a removal for (not a mismatch)
  audit(i: Readonly<{ shard: string; revision: number }>): AuditReply {
    const entity = this.current().entity;
    const verdict: AuditVerdict =
      entity.t !== "live"
        ? "absent"
        : E.isHome(entity, i.shard)
          ? i.revision > entity.sync.revision
            ? "ahead"
            : i.revision < entity.sync.indexed_revision
              ? "behind"
              : "ok"
          : getOr(map(E.strayOf(entity.sync.placement), (stray) => stray === i.shard), false)
            ? "stray"
            : "orphan";
    return {
      verdict,
      revision: entity.t === "live" ? entity.sync.revision : 0,
      indexed_revision: entity.t === "live" ? entity.sync.indexed_revision : 0,
    };
  }

  protected self(): Touch {
    return { cls: this.kind().cls, name: getOr(option(this.ctx.id.name), ""), via: "direct" };
  }

  protected async request(m: E.Msg): Promise<EntityReply> {
    const watch: Watch = { since: this.sent, touched: [this.self()], rehomed: false, loads: {}, pool_version: 0 };
    this.watches.add(watch);
    const started = Date.now();
    const reply = this.dispatch(m);
    const wait = reply.t === "entity" ? reply.wait : none;
    const indexed = await match(wait, {
      some: (revision) => this.indexedWithin(revision, started + LIMITS.awaited_put_ms),
      none: () => Promise.resolve(reply.t === "entity" && this.indexedNow(reply.live.sync.revision)),
    });
    this.watches.delete(watch);
    const fresh = this.current().entity;
    const base = { rehomed: watch.rehomed, loads: watch.loads, pool_version: watch.pool_version, touched: watch.touched };
    const failed = (outcome: Fail): EntityReply => ({ ...base, outcome, entity: none, created: false, indexed: false, index_lag_ms: none });
    switch (reply.t) {
      case "entity":
        return {
          ...base,
          outcome: "ok",
          // The reply's own revision, with sync progress as of now.
          entity: some(fresh.t === "live" ? { ...reply.live, sync: { ...fresh.sync, revision: reply.live.sync.revision } } : reply.live),
          created: reply.created,
          indexed,
          index_lag_ms: indexed && wait.t === "some" ? some(Date.now() - started) : none,
        };
      case "fail":
        return failed(reply.outcome);
      case "none":
      case "comment":
      case "removed":
        return failed("conflict");
    }
  }

  protected commentRequest(m: E.Msg): CommentReply {
    const reply = this.dispatch(m);
    const touched = [this.self()];
    switch (reply.t) {
      case "comment":
        return { outcome: "ok", comment: some(reply.comment), touched };
      case "removed":
        return { outcome: "ok", comment: none, touched };
      case "fail":
        return { outcome: reply.outcome, comment: none, touched };
      case "none":
      case "entity":
        return { outcome: "conflict", comment: none, touched };
    }
  }

  protected exists(): boolean {
    return this.current().entity.t === "live";
  }

  protected comments(d: Decoder<E.Comment>, query: string, ...bindings: readonly SqlStorageValue[]): readonly E.Comment[] {
    return this.exists() ? all(this.ctx.storage.sql, d, query, ...bindings) : [];
  }
}
