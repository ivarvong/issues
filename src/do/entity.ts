// The shell shared by IssueDO and NamespaceDO. It loads state, calls core/entity.ts, applies the effects
// and replies. No decision is made here: every branch below is plumbing.
//
//   request -> step() -> store effects in ONE synchronous transaction -> shard calls leave -> reply
//   shard answer or timeout -> step(shard_reply) -> same again
import { DurableObject } from "cloudflare:workers";
import type { Decoder } from "../core/decode.ts";
import * as E from "../core/entity.ts";
import type { Option } from "../core/option.ts";
import { andThen, find, getOr, is, map, match, none, option, orElse, some } from "../core/option.ts";
import { LIMITS } from "../core/pool.ts";
import { ONE_CALL, costIn } from "../core/cost.ts";
import type { Fail, Outcome, Touch, Touched } from "../core/types.ts";
import { array, bool, int, maybe, num, object, record, str } from "../core/decode.ts";
import { ask, bounded, call, placeOf, stubOf } from "../rpc.ts";
import type { Sql } from "../rpc/sqlite.ts";
import type { Attrs } from "../telemetry.ts";
import { annotate, line, mark, transition } from "../telemetry.ts";
import { alarmAt, alarmOff, background, carried, invoked, uncarried } from "./invocation.ts";
import type { Tables } from "./sql.ts";
import { all, one, stored, tablesOf } from "./sql.ts";

// `events`: the event rows this request's write produced while the request was still here to carry them (see
// "the event" below). The gateway sends them to the stream; the object does not.
export type EntityReply = Readonly<{
  outcome: Outcome;
  entity: Option<E.Live>;
  created: boolean;
  indexed: boolean;
  index_lag_ms: Option<number>;
  pool_version: number; // the newest pool version a shard echoed during this request (0: none heard)
  touched: Touched;
  events: readonly EventRow[];
  own_replay: boolean; // `created` is true because this send found its own request's create already made (see "whose write it was")
}>;
// `own_replay`: `replayed` is false because this send found its own request's comment already added.
export type CommentReply = Readonly<{ outcome: Outcome; comment: Option<E.Comment>; replayed: boolean; indexed: boolean; touched: Touched; events: readonly EventRow[]; own_replay: boolean }>;
// `more`: comments follow the last one given. A page can end early (LIMITS.comment_page_bytes), so its length does not say.
export type CommentsReply = Readonly<{ outcome: Outcome; comments: readonly E.Comment[]; more: boolean; touched: Touched }>;

// What differs between an issue and a namespace: its table, its own name, and how its row is stored.
// The entity is ONE row of ONE table (`table`, made by `ddl` in the transaction that creates the entity):
// what never changes (its identity) and what does, together. Every table costs rows to make, and every
// entity is its own object, so an entity that is only ever created pays for one table and no more.
export type Kind = Readonly<{
  cls: "issue" | "namespace";
  object: "IssueDO" | "NamespaceDO"; // the class, as its wide event names it
  table: string;
  ddl: string;
  selfName: (i: Omit<E.Identity, "created_at">) => Option<string>;
  load: (sql: Sql) => Option<E.Live>;
  // `was`: the entity before this write, so a store can skip what did not change.
  save: (sql: Sql, live: E.Live, was: E.Entity) => void;
}>;

export type AuditVerdict = "ok" | "absent" | "orphan" | "behind" | "ahead";
export type AuditReply = Readonly<{ verdict: AuditVerdict; revision: number; indexed_revision: number }>;

// ---- the event ---------------------------------------------------------------------------------------
// One wide row per write goes to the Pipelines stream (then Basin table issues.events). It is made by the entity
// when its shard answers, so it carries both sides of the write: the entity's revision and whether the index
// took it, and what the shard said about itself in the same reply (database size, estimated rows, write rate).
// Nothing else reports shard size or load: it rides here.
//
// A commit that sends no row to a shard (it is already sending one) makes the event at commit, without the
// shard columns.
//
// WHO SENDS IT. The stream takes 0.5 to 1.7 s to take a row, and an object is billed for every millisecond it
// is kept active, which a Worker is not. So the row is handed to the request that is waiting for this write
// (`Watch.events`), rides its reply, and the GATEWAY sends it behind its own answer (rpc.ts `sendEvents`). The
// object sends a row itself only when no request is left to carry it: the write stopped waiting for its index
// or never waited, or the put was sent by the retry timer or by a read.
// Best effort, bounded, never awaited by the request, and not tracked: rows are idempotent by (key, revision),
// the entity is the record, and a lost event loses a data point, not data. No title, no body.
export type EventRow = Readonly<Record<string, string | number | boolean>>;
const scalar: Decoder<string | number | boolean> = (u) => orElse<string | number | boolean>(str(u), () => orElse<number | boolean>(num(u), () => bool(u)));
// The rows on a reply, as the gateway reads them. Version skew: an object running the code from before this
// puts no such field on its reply (it sent the row itself), and that reads as no rows.
export const eventsOf = (reply: unknown): readonly EventRow[] => getOr(andThen(object({ events: maybe(array(record(scalar))) })(reply), (given) => given.events), []);
export type ShardSaid = Readonly<{ shard: string; outcome: string; bytes: number; rows: number; writes_per_s: number }>;
const eventOf = (cls: string, l: E.Live, said: Option<ShardSaid>): EventRow => {
  const r = E.toRow(l);
  return {
    ts: new Date().toISOString(),
    kind: cls,
    account_id: l.identity.account_id,
    namespace_id: l.identity.namespace_id,
    namespace: l.identity.namespace,
    key: r.id,
    display_key: r.display_id,
    revision: r.revision,
    indexed: l.sync.indexed_revision >= r.revision,
    state: r.state,
    labels: JSON.stringify(r.labels),
    ...(r.assignee.t === "some" ? { assignee: r.assignee.value } : {}),
    creator: r.creator,
    comment_count: r.comment_count,
    created_at: new Date(r.created_at).toISOString(),
    updated_at: new Date(r.updated_at).toISOString(),
    ...(l.sync.home.t === "some" ? { shard: l.sync.home.value } : {}),
    ...(said.t === "some"
      ? { shard_outcome: said.value.outcome, shard_bytes: said.value.bytes, shard_rows: said.value.rows, shard_writes_per_s: said.value.writes_per_s }
      : {}),
  };
};

// The bounded log of applied patches: key, request hash and time. Kept for LIMITS.op_memory_ms, at most LIMITS.op_log rows.
export type Seen = "new" | "same" | "different";
// The tables an entity may never need, each made by the first write that needs it (sql.ts `Tables`): the patch
// log by the first patch, the comments by the first comment, the removed comments' ops by the first removal.
// `op` has no index on its key. A row written is 1,000 times the price of a row read, and an index entry is a
// row written on every patch; the log is small (it holds the patches of the last LIMITS.op_memory_ms, at most
// LIMITS.op_log of them), so the one lookup a patch makes reads it through instead. `seq` is the rowid, given
// in time order, so the old end is found without a sort.
const OP_DDL = ["CREATE TABLE IF NOT EXISTS op (seq INTEGER PRIMARY KEY, key TEXT NOT NULL, hash TEXT NOT NULL, at INTEGER NOT NULL)"];
// The log is tidied on every OP_TIDY_EVERY-th patch, up to twice that many rows from its old end: so it never
// holds more than LIMITS.op_log + OP_TIDY_EVERY rows, and a patch runs no statement that deletes nothing.
const OP_TIDY_EVERY = 8;
const COMMENT_DDL = [
  `CREATE TABLE IF NOT EXISTS comment (
    seq INTEGER PRIMARY KEY, op TEXT NOT NULL, hash TEXT NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS comment_op ON comment (op)",
];
// Its key is all it holds: with no rowid the table is its own index (2 rows to make and 1 per op, not 3 and 2).
const GONE_DDL = ["CREATE TABLE IF NOT EXISTS gone (op TEXT PRIMARY KEY) WITHOUT ROWID"];

// A request in progress. `since`: the number of shard calls sent before this request began. A request owns
// only the calls sent after it began; the reply to an earlier request's call, landing while this one waits, is
// not its touch. `op`: the operation id of a write (none: a read, which carries no event). Two sends of one
// request (the gateway's hedge) have the same op, and only one of their replies is used: an event is handed to
// both, so whichever answers first carries it, and it is sent once.
type Watch = { readonly since: number; readonly op: Option<string>; readonly touched: Touch[]; pool_version: number; readonly events: EventRow[] };
const opOf = (m: E.Msg): Option<string> => {
  switch (m.t) {
    case "create":
    case "import":
      return some(m.identity.create_token);
    case "import_comments":
    case "import_finish":
      return some(m.token);
    case "patch":
    case "comment_add":
    case "comment_remove":
    case "comment_edit":
      return some(m.op);
    case "get":
    case "alarm":
    case "shard_reply":
      return none;
  }
};

// `await_index` on an issue write: whether the write waits for its row to be acknowledged before it answers.
// The gateway decides (the index_await_put flag, core/flags.ts) and passes it down; nothing is decided here.
// Version skew: a gateway running older code sends no such field, and that means wait, as before.
export const awaitIndexOf = (i: unknown): boolean => getOr(andThen(object({ await_index: maybe(bool) })(i), (given) => given.await_index), true);

// ---- whose write it was (issue #32) ------------------------------------------------------------------------
// The gateway may send one request's write more than once: a hedge when the first send is late, a retry when
// it failed with a retryable error (rpc.ts `attempted`). A later send can find the write already made by an
// earlier one, and, answered as a replay, would tell a client that sent ONE request "200, this already
// existed" when its request created the thing. So every send of one gateway request carries that request's
// own id (`request_id`, random, made by the gateway), the object remembers which request made each create and
// each comment, and a replay carrying the same id is answered as the write it is: `created`, not `replayed`.
// A client's own retry is another gateway request with another id, and is still a replay.
//
// The memory is this object's, IN MEMORY ONLY: nothing is stored, so a write costs the rows it did before. An
// object that lost its memory between two sends of one request (evicted, restarted by a deploy) answers the
// later one as a replay, 200: the rare case falls back to what every case did before, and the write itself
// is exactly as safe either way.
// Version skew: a gateway from before the field sends none, and none never matches; an object from before it
// ignores the field. Either way the answer is the one from before, so the field needs no deploy order.
export const requestOf = (i: unknown): Option<string> => andThen(andThen(object({ request_id: maybe(str) })(i), (given) => given.request_id), (id) => (id === "" ? none : some(id)));
// A reply as the gateway reads it: an object from before the field says nothing, and that is false.
export const ownReplayOf = (reply: unknown): boolean => getOr(andThen(object({ own_replay: maybe(bool) })(reply), (given) => given.own_replay), false);
// How many writes' requests an object remembers: far more than are in flight at once (a request is over in
// rpc_entity_ms), and small. The oldest is forgotten first.
const OWN_MEMORY = 64;

export abstract class EntityDO extends DurableObject {
  protected abstract kind(): Kind;
  protected abstract isSelf(name: string): boolean;

  private state: Option<E.State> = none;
  private changed = Promise.withResolvers<boolean>();
  private readonly watches = new Set<Watch>();
  private sent = 0;
  // The gateway request that made each recent write, by the write's operation id ("whose write it was").
  private readonly makers = new Map<string, string>();
  // Every statement of this object runs through this port, which brings its storage up to date first and counts it (sql.ts `stored`).
  protected readonly sql: Sql = stored(this.ctx.storage).sql;
  protected readonly tables: Tables = tablesOf(this.sql);

  // Every public method is one invocation: counted, and reported as one wide event (invocation.ts).
  protected served<R extends Readonly<{ outcome: string; touched: Touched }>>({ method, work }: Readonly<{ method: string; work: () => R | Promise<R> }>): Promise<R> {
    return invoked({ ctx: this.ctx, object: this.kind().object, method, work, outcome: (reply) => reply.outcome, identity: () => this.whose(), carry: carried });
  }
  // Whose work an invocation was, once the entity exists. An object's name is made of IDs, so its event also
  // says what the namespace is called; the account's name is on the gateway's event, beside the same ID.
  private whose(): Attrs {
    const entity = getOr(map(this.state, (state) => state.entity), E.absent);
    return entity.t === "live" ? { account_id: entity.identity.account_id, namespace_id: entity.identity.namespace_id, namespace: entity.identity.namespace } : {};
  }

  private current(): E.State {
    const sql = this.sql;
    return match(this.state, {
      some: (s) => s,
      none: () => {
        // A read of a missing name writes nothing: no table is created until a create succeeds.
        const live = this.tables.has(this.kind().table) ? this.kind().load(sql) : none;
        const s = E.recover(getOr<E.Entity>(live, E.absent));
        // A wake: this call found the object without its state in memory and read it from SQL. On the span
        // (`entity.woke`) and as a line, so a slow call can be told from a call that had to wake its object.
        mark({ "entity.woke": true, "entity.wake_found": live.t === "some" });
        line("entity.wake", { cls: this.kind().cls, method: "load", outcome: live.t === "some" ? "live" : "absent" });
        this.state = some(s);
        return s;
      },
    });
  }

  // A table this effect needs and this object does not know it has: made here, inside the effect's transaction.
  // The names it returns are remembered once that transaction has committed.
  private make({ name, ddl }: Readonly<{ name: string; ddl: readonly string[] }>): readonly string[] {
    const missing = this.tables.unknown(name);
    (missing ? ddl : []).forEach((statement) => this.sql.exec(statement));
    return missing ? [name] : [];
  }

  // Apply one effect. What it returns: the tables it made.
  private persist(e: E.Effect): readonly string[] {
    const sql = this.sql;
    switch (e.t) {
      case "store_identity":
        // The entity's one table, in the transaction that creates the entity. Its row, identity included, is
        // the `store` that follows in the same step.
        return this.make({ name: this.kind().table, ddl: [this.kind().ddl] });
      case "store":
        this.kind().save(sql, e.live, this.current().entity);
        return [];
      case "store_comment": {
        const made = this.make({ name: "comment", ddl: COMMENT_DDL });
        const c = e.comment;
        sql.exec(
          "INSERT OR REPLACE INTO comment (seq, op, hash, author, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          ...[c.seq, c.op, c.hash, c.author, c.body, c.created_at, c.updated_at],
        );
        return made;
      }
      case "delete_comment": {
        const made = this.make({ name: "gone", ddl: GONE_DDL });
        // Remember the op, so a retry of the add that made this comment does not add it again.
        sql.exec("INSERT OR IGNORE INTO gone (op) SELECT op FROM comment WHERE seq = ?", e.seq);
        sql.exec("DELETE FROM comment WHERE seq = ?", e.seq);
        return made;
      }
      case "store_op": {
        const made = this.make({ name: "op", ddl: OP_DDL });
        // Always a new row, with the next seq: a key whose earlier row has expired but is not yet tidied away
        // is recorded again (or a retry of this write would be applied twice), and `seen` ignores the old row.
        const now = Date.now();
        const logged = one({ sql, decoder: object({ seq: int }), query: "INSERT INTO op (key, hash, at) VALUES (?, ?, ?) RETURNING seq", bindings: [e.op, e.hash, now] });
        // From the old end: rows that have expired, and rows older than the newest op_log.
        (logged.t === "some" && logged.value.seq % OP_TIDY_EVERY === 0 ? [logged.value.seq] : []).forEach((seq) =>
          sql.exec("DELETE FROM op WHERE seq IN (SELECT seq FROM op ORDER BY seq LIMIT ?) AND (at < ? OR seq <= ?)", 2 * OP_TIDY_EVERY, now - LIMITS.op_memory_ms, seq - LIMITS.op_log),
        );
        return made;
      }
      case "call_shard":
      case "retry_at":
      case "retry_cancel":
        return [];
    }
  }

  // Has this entity already applied a write with this op id? A replay is reported: it means a client or the
  // runtime retried, which is worth seeing.
  protected seen(op: string, hash: string): Seen {
    const sql = this.sql;
    const held = this.tables.has("op") ? one({ sql, decoder: object({ hash: str }), query: "SELECT hash FROM op WHERE key = ? AND at >= ?", bindings: [op, Date.now() - LIMITS.op_memory_ms] }) : none;
    // The key this entity was created with names that create. A patch carrying it is a different request.
    const entity = this.current().entity;
    const creates = entity.t === "live" && entity.identity.create_token === op;
    const seen: Seen = creates ? "different" : held.t === "none" ? "new" : held.value.hash === hash ? "same" : "different";
    (seen === "new" ? [] : [seen]).forEach((s) => annotate("idempotency.replay", { method: "patch", outcome: s === "same" ? "replayed" : "key_reused" }));
    return seen;
  }

  // The retry timer fired: something this entity sent to its shard was never confirmed.
  override alarm(): Promise<void> {
    return invoked({
      ctx: this.ctx,
      object: this.kind().object,
      method: "alarm",
      work: (): string => {
        const entity = this.current().entity;
        const behind = entity.t === "live" && entity.sync.indexed_revision < entity.sync.revision;
        const outcome = behind ? "retrying" : "nothing_to_do";
        annotate("index.retry", { method: "alarm", outcome });
        this.dispatch({ t: "alarm" });
        return outcome;
      },
      outcome: (outcome) => outcome,
      identity: () => this.whose(),
      carry: uncarried,
    }).then(() => void 0);
  }

  // One transition: decide, commit, then let the calls leave.
  private dispatch(m: E.Msg): E.Reply {
    const was = this.current();
    const before = was.entity;
    const step = E.step(was, m, { now: Date.now() });
    this.tables.made(this.ctx.storage.transactionSync(() => step.effects.flatMap((e) => this.persist(e))));
    this.state = some(step.state);
    step.effects.forEach((e) => {
      switch (e.t) {
        case "call_shard":
          return background({ ctx: this.ctx, work: this.callShard(e) });
        case "retry_at":
          return alarmAt({ ctx: this.ctx, at: e.at });
        case "retry_cancel":
          return alarmOff(this.ctx);
        case "store_identity":
        case "store":
        case "store_op":
        case "store_comment":
        case "delete_comment":
          return none;
      }
    });
    const after = step.state.entity;
    const committed = after.t === "live" && after.sync.revision > (before.t === "live" ? before.sync.revision : 0);
    const calling = step.effects.some((e) => e.t === "call_shard");
    (after.t === "live" && committed && !calling ? [after] : []).forEach((live) => this.emit({ live, said: none, owns: (watch) => watch.op.t === "some" && is(opOf(m), watch.op.value) }));
    transition({ cls: this.kind().cls, message: m.t, outcome: step.reply.t === "fail" ? step.reply.outcome : "ok", effects: step.effects.map((e) => e.t), entity: step.state.entity, jurisdiction: placeOf(this.ctx.id).jurisdiction });
    return step.reply;
  }

  // `owns`: the requests this event belongs to. It is handed to the first of them that is a write, and to every
  // request with the same operation id (the same request, sent twice). With none left, the object sends it.
  private emit({ live, said, owns }: Readonly<{ live: E.Live; said: Option<ShardSaid>; owns: (watch: Watch) => boolean }>): void {
    const row = eventOf(this.kind().cls, live, said);
    const waiting = [...this.watches];
    const op = andThen(find(waiting, (watch) => watch.op.t === "some" && owns(watch)), (watch) => watch.op);
    const carriers = match(op, { some: (id) => waiting.filter((watch) => is(watch.op, id)), none: () => [] });
    carriers.forEach((watch) => void watch.events.push(row));
    (carriers.length === 0 ? [row] : []).forEach((unsent) =>
      background({ ctx: this.ctx, work: ask("stream.send", () => this.env.EVENTS.send([unsent]), LIMITS.rpc_stream_ms).then((sent) => annotate("stream.send", { method: "send", outcome: sent.t === "answered" ? "ok" : sent.t, revision: live.sync.revision })) }),
    );
  }

  private async callShard(e: Extract<E.Effect, { t: "call_shard" }>): Promise<void> {
    this.sent += 1;
    const seq = this.sent;
    // The stub is made for this one send. A put that is sent again (the retry alarm) comes back through here and gets its own.
    const answer = await call("shard.put", () => stubOf({ namespace: this.ctx.exports.IndexShard, place: placeOf(this.ctx.id), name: e.shard, bound_ms: LIMITS.rpc_shard_write_ms }).put({ shard: e.shard, row: e.row }), LIMITS.rpc_shard_write_ms);
    const result: E.ShardResult = match(answer, { some: (a) => a.outcome, none: () => "error" });
    [...this.watches].filter((w) => seq > w.since).forEach((w) => {
      // What the put cost, as the shard said on its own entry (nothing said, or no answer: one call).
      w.touched.push({ cls: "shard", name: e.shard, via: "direct", cost: getOr(map(answer, (a) => costIn(a.touched[0])), ONE_CALL) });
      w.pool_version = Math.max(w.pool_version, getOr(map(answer, (a) => a.pool_version), 0));
    });
    // Trouble is always reported: a put the shard did not acknowledge leaves this entity behind in lists.
    (result === "ok" || result === "stale_revision" ? [] : [result]).forEach((outcome) =>
      annotate("index.behind", { method: "put", outcome: answer.t === "none" ? "timeout" : outcome, revision: e.row.revision }),
    );
    this.dispatch({ t: "shard_reply", shard: e.shard, revision: e.row.revision, result });
    const entity = this.current().entity;
    const said: ShardSaid = match(answer, {
      some: (a) => ({ shard: e.shard, outcome: a.outcome, bytes: a.load.bytes, rows: a.rows, writes_per_s: a.load.writes_per_s }),
      none: () => ({ shard: e.shard, outcome: "error", bytes: 0, rows: 0, writes_per_s: 0 }),
    });
    (entity.t === "live" ? [entity] : []).forEach((live) => this.emit({ live, said: some(said), owns: (watch) => seq > watch.since }));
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
  //   orphan  this shard is not the entity's home
  //   behind  the shard holds less than the entity was told it holds
  //   ahead   the shard holds a revision the entity never committed
  audit(i: Readonly<{ shard: string; revision: number }>): Promise<AuditReply> {
    return invoked({ ctx: this.ctx, object: this.kind().object, method: "audit", work: () => this.audited(i), outcome: (reply) => reply.verdict, identity: () => this.whose(), carry: uncarried });
  }
  private audited(i: Readonly<{ shard: string; revision: number }>): AuditReply {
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
          : "orphan";
    return {
      verdict,
      revision: entity.t === "live" ? entity.sync.revision : 0,
      indexed_revision: entity.t === "live" ? entity.sync.indexed_revision : 0,
    };
  }

  // This write (`op`) was made just now by this request.
  private made({ op, request_id }: Readonly<{ op: string; request_id: Option<string> }>): void {
    map(request_id, (id) => {
      this.makers.set(op, id);
      [...this.makers.keys()].slice(0, Math.max(0, this.makers.size - OWN_MEMORY)).forEach((old) => this.makers.delete(old));
    });
  }
  // This send found the write (`op`) already made, by an earlier send of its own request. Reported: it is the
  // count of answers that would have been a 200 for a client that sent one request.
  private own({ op, request_id }: Readonly<{ op: string; request_id: Option<string> }>): boolean {
    const own = request_id.t === "some" && is(option(this.makers.get(op)), request_id.value);
    (own ? [own] : []).forEach((seen) => mark({ "write.own_replay": seen }));
    return own;
  }

  protected self(): Touch {
    return { cls: this.kind().cls, name: getOr(option(this.ctx.id.name), ""), via: "direct", cost: ONE_CALL };
  }

  // `await_index` false: the write answers at once, as if the awaited put had not answered in time. The put
  // has still left, and is confirmed or retried exactly as when it is waited for.
  // `request_id`: the gateway request a create belongs to (none: not a create, or an older gateway).
  protected async request({ message: m, await_index, request_id }: Readonly<{ message: E.Msg; await_index: boolean; request_id: Option<string> }>): Promise<EntityReply> {
    const watch: Watch = { since: this.sent, op: opOf(m), touched: [this.self()], pool_version: 0, events: [] };
    this.watches.add(watch);
    const started = Date.now();
    const reply = this.dispatch(m);
    // Before anything is awaited: the next send of the same request may be the very next thing this object runs.
    const creating = m.t === "create" && reply.t === "entity" ? some({ op: m.identity.create_token, request_id }) : none;
    const own_replay = creating.t === "some" && reply.t === "entity" && !reply.created && this.own(creating.value);
    (creating.t === "some" && reply.t === "entity" && reply.created ? [creating.value] : []).forEach((maker) => this.made(maker));
    const wait = reply.t === "entity" ? reply.wait : none;
    const indexed = await match(wait, {
      some: (revision) => this.indexedWithin(revision, started + (!await_index ? 0 : m.t === "create" ? LIMITS.awaited_create_ms : LIMITS.awaited_put_ms)),
      none: () => Promise.resolve(reply.t === "entity" && this.indexedNow(reply.live.sync.revision)),
    });
    this.watches.delete(watch);
    const fresh = this.current().entity;
    const base = { pool_version: watch.pool_version, touched: watch.touched, events: watch.events };
    const failed = (outcome: Fail): EntityReply => ({ ...base, outcome, entity: none, created: false, indexed: false, index_lag_ms: none, own_replay: false });
    switch (reply.t) {
      case "entity":
        return {
          ...base,
          outcome: "ok",
          // The reply's own revision, with sync progress as of now.
          entity: some(fresh.t === "live" ? { ...reply.live, sync: { ...fresh.sync, revision: reply.live.sync.revision } } : reply.live),
          created: reply.created || own_replay,
          own_replay,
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

  // A write refused before it reaches the machine (an archived namespace).
  protected refused(outcome: Fail): EntityReply {
    return { outcome, entity: none, created: false, indexed: false, index_lag_ms: none, pool_version: 0, touched: [this.self()], events: [], own_replay: false };
  }

  // What stops a write before it reaches the machine. A key seen with another request is refused; a new
  // write to an archived namespace is refused; a replay goes through and is answered.
  protected gate(seen: Seen, archived: boolean): Option<Fail> {
    return seen === "different" ? some("key_reused") : seen === "new" && archived ? some("archived") : none;
  }

  // This entity exists and was created with this token: a create carrying it is a replay.
  protected createdWith(token: string, hash: string): Seen {
    const entity = this.current().entity;
    return entity.t === "live" && entity.identity.create_token === token ? (entity.identity.create_hash === hash ? "same" : "different") : "new";
  }

  // The op of a comment that was added and later removed. A retry of that add must not add it again.
  protected removedOp(op: string): boolean {
    return this.tables.has("gone") && this.sql.exec("SELECT 1 FROM gone WHERE op = ?", op).toArray().length > 0;
  }

  // `archived`: the namespace takes no new writes. A replay is still answered: it changes nothing.
  // `request_id`: the gateway request an add belongs to (none: not an add, or an older gateway).
  protected async commentRequest(m: E.Msg, { archived, await_index, request_id }: Readonly<{ archived: boolean; await_index: boolean; request_id: Option<string> }>): Promise<CommentReply> {
    const started = Date.now();
    // An add whose op already has a comment is a replay: the comment is returned, nothing is added.
    // A remove of a comment that was already removed is a replay too: answered as removed, nothing changes.
    const replayed = (m.t === "comment_add" && m.replay.t === "some") || (m.t === "comment_remove" && E.removedBefore(this.current(), m));
    const reused = m.t === "comment_add" && m.replay.t === "some" && m.replay.value.hash !== m.hash;
    const gone = m.t === "comment_add" && !replayed && this.removedOp(m.op);
    (replayed || gone ? [m.t] : []).forEach((method) => annotate("idempotency.replay", { method, outcome: gone ? "removed" : reused ? "key_reused" : "replayed" }));
    // The comment's put is not in the reply's `touched` (the ledger's contract); the watch is here to carry its event.
    const watch: Watch = { since: this.sent, op: opOf(m), touched: [], pool_version: 0, events: [] };
    this.watches.add(watch);
    // An add that finds its comment there, put there by an earlier send of the same request, is that add.
    const own_replay = m.t === "comment_add" && replayed && !reused && this.own({ op: m.op, request_id });
    const base = { replayed: replayed && !own_replay, own_replay, touched: [this.self()], events: watch.events };
    const refusal: Option<Fail> = reused ? some("key_reused") : gone ? some("conflict") : archived && !replayed ? some("archived") : none;
    const reply: E.Reply = refusal.t === "some" ? { t: "fail", outcome: refusal.value } : this.dispatch(m);
    const added = reply.t === "comment" && m.t === "comment_add" && !replayed;
    (added ? [{ op: m.op, request_id }] : []).forEach((maker) => this.made(maker));
    // Adding or removing a comment changes the issue's row: wait for the index like any listed write.
    const entity = this.current().entity;
    const revision = entity.t === "live" ? entity.sync.revision : 0;
    const listed = added || (reply.t === "comment" && own_replay) || reply.t === "removed";
    const indexed = listed ? await this.indexedWithin(revision, started + (await_index ? LIMITS.awaited_put_ms : 0)) : this.indexedNow(revision);
    this.watches.delete(watch);
    switch (reply.t) {
      case "comment":
        return { ...base, indexed, outcome: "ok", comment: some(reply.comment) };
      case "removed":
        return { ...base, indexed, outcome: "ok", comment: none };
      case "fail":
        return { ...base, indexed: false, outcome: reply.outcome, comment: none };
      case "none":
      case "entity":
        return { ...base, indexed: false, outcome: "conflict", comment: none };
    }
  }

  protected exists(): boolean {
    return this.current().entity.t === "live";
  }

  protected comments<T>(d: Decoder<T>, query: string, ...bindings: readonly SqlStorageValue[]): readonly T[] {
    return this.tables.has("comment") ? all({ sql: this.sql, decoder: d, query, bindings }) : [];
  }
}
