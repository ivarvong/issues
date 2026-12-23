// The account export: one page of the walk in core/export.ts (README "Export", docs/export.md).
//
// A shell over that walk. Everything is read from the objects that own it, never through a cache: the index
// shards say WHICH namespaces and issues there are, and each item is then read from its own object, so an
// item is that object's latest committed revision at the moment the page was built.
//
// Data location: the account's namespaces and their pool are reached at the account's place, and a namespace's
// issues, their comments and their pool at the namespace's place, exactly as every other read reaches them
// (rpc.ts `stubOf`). The place of a namespace is read from the namespace's own record, never from the cursor.
//
// Bounds. A page holds at most `per_page` items and LIMITS.export_page_bytes of them. No read is begun after
// LIMITS.export_page_ms and every read's own bound is cut to what is left of LIMITS.export_ms, so a page is
// answered with what it has by then. A read that is not answered ends the page where it stands: what was
// gathered is given and the cursor points at what was not, so nothing is skipped and nothing is given twice.
import { ONE_CALL, costIn } from "../core/cost.ts";
import type { Comment, Live } from "../core/entity.ts";
import type { Walk } from "../core/export.ts";
import * as X from "../core/export.ts";
import { noFilter } from "../core/merge.ts";
import type { AccountId, Namespace, NamespaceId } from "../core/names.ts";
import * as names from "../core/names.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, head, map, match, none, option, some, when } from "../core/option.ts";
import { LIMITS } from "../core/pool.ts";
import type { Cursor } from "../core/query.ts";
import type { Place } from "../core/token.ts";
import type { Row, Touch, Touched } from "../core/types.ts";
import { attempted, bounded, stubOf } from "../rpc.ts";
import type { Backoff } from "../rpc/policy.ts";
import { line } from "../telemetry.ts";
import { followPool, readPool, readPoolVersion } from "./config.ts";
import { exportedComment, exportedIssue, exportedNamespace } from "./http.ts";

type Ctx = ExecutionContext;

// `soft`: no read is begun after it. `hard`: no read is waited for past it.
type Run = Readonly<{ ctx: Ctx; account_id: AccountId; home: Place; bounds: X.Bounds; soft: number; hard: number }>;
// A namespace's ID and where its issues live, as its own record says. Held for the page, so a page reads it once.
type Located = Readonly<{ namespace: Namespace; id: NamespaceId; place: Place }>;
const locatedOf = (namespace: Namespace, live: Live): Option<Located> => {
  const data = live.data;
  return data.t === "namespace" ? map(names.namespaceId(live.identity.namespace_id), (id) => ({ namespace, id, place: data.place })) : none;
};
type Page = Readonly<{
  items: readonly string[]; // each item as JSON text
  bytes: number; // of those texts, in UTF-8
  walk: Walk; // where the next page goes on
  touched: Touched;
  namespaces: number;
  issues: number;
  comments: number;
  skipped: number; // index rows whose entity said it does not exist
  segments: number;
  located: Option<Located>;
}>;
// Why a page ended: the walk is over, the page is full, its time is up, or a read was not answered.
export type Ended = "done" | "full" | "time" | "unanswered";
export type Exported = Readonly<{ page: Omit<Page, "located">; ended: Ended }>;
type Step = Readonly<{ page: Page; ended: Option<Ended> }>;

const going = (page: Page): Step => ({ page, ended: none });
const ending = (page: Page, ended: Ended): Step => ({ page, ended: some(ended) });
const touching = (page: Page, touched: Touched): Page => ({ ...page, touched: [...page.touched, ...touched] });
const held = (page: Page): X.Held => ({ items: page.items.length, bytes: page.bytes });

// One item onto the page, when it fits. none: the page ends before it.
const encoder = new TextEncoder();
const give = ({ run, page, kind, item }: Readonly<{ run: Run; page: Page; kind: "namespaces" | "issues" | "comments"; item: unknown }>): Option<Page> => {
  const text = JSON.stringify(item);
  const bytes = encoder.encode(text).byteLength;
  return when(X.fits({ held: held(page), bytes, bounds: run.bounds }), () => ({ ...page, items: [...page.items, text], bytes: page.bytes + bytes, [kind]: page[kind] + 1 }));
};

// ---- reads, each with its bound cut to what is left of the page's ------------------------------------------
const BACKOFF: Backoff = { base_ms: LIMITS.rpc_entity_backoff_ms, max_ms: LIMITS.rpc_entity_backoff_max_ms, jitter: "full" };
const left = (run: Run, bound_ms: number): number => Math.max(1, Math.min(bound_ms, run.hard - Date.now()));
// An issue or namespace object: sent once more when late or after a retryable error, as every read of one is.
const entityRead = <R>(run: Run, work: () => R | Promise<R>): Promise<Option<R>> =>
  attempted({ site: "entity", work, plan: { total_ms: left(run, LIMITS.rpc_entity_read_ms), hedge: some({ after_ms: LIMITS.rpc_read_hedge_ms }), retry: some(BACKOFF) } });
// A shard: sent once more when late, as a list's read of one is.
const shardRead = <R>(run: Run, work: () => R | Promise<R>): Promise<Option<R>> =>
  attempted({ site: "shard.read", work, plan: { total_ms: left(run, LIMITS.rpc_shard_read_ms), hedge: some({ after_ms: LIMITS.rpc_shard_hedge_ms }), retry: none } });
const shardStub = ({ run, place, shard }: Readonly<{ run: Run; place: Place; shard: string }>) => stubOf({ namespace: run.ctx.exports.IndexShard, place, name: shard, bound_ms: LIMITS.rpc_shard_read_ms });
const shardTouch = (shard: string, answer: Option<Readonly<{ touched: Touched }>>): Touch => ({ cls: "shard", name: shard, via: "direct", cost: getOr(map(answer, (a) => costIn(a.touched[0])), ONE_CALL) });

// Shard number `index` of a pool. `shard` none: the pool has no such shard, which is how a walk learns a pool
// is finished. So that must be true of the pool as it is and not of the copy this isolate happens to hold (a
// pool that never grew has two shards, and an isolate that never heard otherwise believes that): before
// saying there is no such shard, shard 0 is asked for the pool's version, and a newer record is read.
// none: a read was not answered.
type Pooled = Readonly<{ shard: Option<string>; touched: Touched }>;
const shardAt = async ({ run, place, pool, index }: Readonly<{ run: Run; place: Place; pool: string; index: number }>): Promise<Option<Pooled>> => {
  const record = (await readPool({ place, pool, now: Date.now() })).value;
  const known = option(record.listable[index]);
  const first = names.shardName(pool, 0);
  const probe = known.t === "some" ? none : await shardRead(run, () => shardStub({ run, place, shard: first }).summary({ shard: first }));
  const echoed = getOr(map(probe, (answer) => answer.pool_version), 0);
  const newer = echoed > record.version ? andThen(await bounded(readPoolVersion({ ctx: run.ctx, place, pool, version: echoed, now: Date.now() }), left(run, LIMITS.rpc_pool_ms)), (read) => read) : none;
  const probed: Touched = [shardTouch(first, probe), ...getOr(map(newer, (read) => read.touched), [])];
  return known.t === "some"
    ? some({ shard: known, touched: [] })
    : probe.t === "none" || (echoed > record.version && newer.t === "none")
      ? none
      : some({ shard: option(getOr(map(newer, (read) => read.value), record).listable[index]), touched: probed });
};

// Rows of one shard in creation order, after `after`. A shard that echoes a newer pool version than this
// isolate holds is followed behind the answer, as every other read does.
type Rows = Readonly<{ rows: readonly Row[]; touched: Touched }>;
const rowsOf = async ({ run, place, pool, shard, after, limit }: Readonly<{ run: Run; place: Place; pool: string; shard: string; after: Option<Cursor>; limit: number }>): Promise<Option<Rows>> => {
  const answer = await shardRead(run, () => shardStub({ run, place, shard }).top({ shard, q: { order: "created", dir: "asc", filter: noFilter, after, limit } }));
  map(answer, (top) => run.ctx.waitUntil(followPool({ ctx: run.ctx, place, pool, version: top.pool_version, now: Date.now() })));
  return map(answer, (top) => ({ rows: top.rows, touched: [shardTouch(shard, answer)] }));
};

type Got = Readonly<{ t: "unanswered" }> | Readonly<{ t: "absent"; touched: Touched }> | Readonly<{ t: "live"; live: Live; touched: Touched }>;
const gotOf = (answer: Option<Readonly<{ entity: Option<Live>; touched: Touched }>>): Got =>
  match(answer, {
    none: (): Got => ({ t: "unanswered" }),
    some: (reply) => match(reply.entity, { none: (): Got => ({ t: "absent", touched: reply.touched }), some: (live): Got => ({ t: "live", live, touched: reply.touched }) }),
  });
const namespaceGot = async (run: Run, namespace: Namespace): Promise<Got> =>
  gotOf(await entityRead(run, () => stubOf({ namespace: run.ctx.exports.NamespaceDO, place: run.home, name: names.namespaceName(run.account_id, namespace), bound_ms: LIMITS.rpc_entity_read_ms }).get()));
const issueStub = ({ run, place, name }: Readonly<{ run: Run; place: Place; name: string }>) => stubOf({ namespace: run.ctx.exports.IssueDO, place, name, bound_ms: LIMITS.rpc_entity_read_ms });

// An index row whose entity says it does not exist. It should not happen (an entity is never deleted), so it
// is said: the row is passed over, and the export holds what the entities say.
const skipped = (page: Page, phase: string): Page => {
  line("export.skipped", { phase, outcome: "absent" });
  return { ...page, skipped: page.skipped + 1 };
};

// Where the namespace being walked lives: what the page already holds, or the namespace's own record.
type Placed = Readonly<{ t: "unanswered" }> | Readonly<{ t: "absent"; page: Page }> | Readonly<{ t: "placed"; page: Page; at: Located }>;
const placed = async (run: Run, page: Page, namespace: Namespace): Promise<Placed> => {
  const known = andThen(page.located, (located) => when(located.namespace === namespace, () => located));
  const got: Got = known.t === "some" ? { t: "absent", touched: [] } : await namespaceGot(run, namespace);
  const read = got.t === "live" ? locatedOf(namespace, got.live) : none;
  return known.t === "some"
    ? { t: "placed", page, at: known.value }
    : got.t === "unanswered"
      ? got
      : match(read, {
          some: (at): Placed => ({ t: "placed", page: { ...touching(page, got.touched), located: read }, at }),
          none: (): Placed => ({ t: "absent", page: touching(page, got.touched) }),
        });
};

// ---- the segments: one step of the walk each ---------------------------------------------------------------

// The next namespace of the account: its item, and into its issues.
const namespacesSegment = async (run: Run, page: Page, walk: Extract<Walk, { t: "namespaces" }>): Promise<Step> => {
  const pool = names.namespacePool(run.account_id);
  const at = await shardAt({ run, place: run.home, pool, index: walk.shard });
  const shard = andThen(at, (pooled) => pooled.shard);
  const read = shard.t === "some" ? await rowsOf({ run, place: run.home, pool, shard: shard.value, after: map(walk.after, (mark): Cursor => [mark.at, mark.namespace]), limit: 1 }) : none;
  const seen = touching(page, [...getOr(map(at, (pooled) => pooled.touched), []), ...getOr(map(read, (rows) => rows.touched), [])]);
  const row = andThen(read, (rows) => head(rows.rows));
  const mark = andThen(row, (found) => map(names.namespace(found.id), (namespace): X.SpaceMark => ({ at: found.created_at, namespace })));
  const got: Got = mark.t === "some" ? await namespaceGot(run, mark.value.namespace) : { t: "unanswered" };
  // A row whose id is no namespace's name cannot be passed over (there is no telling what it is), so
  // the page ends there, and says why.
  (row.t === "some" && mark.t === "none" ? ["namespaces"] : []).forEach((phase) => line("export.unreadable", { phase, outcome: "unreadable" }));
  return at.t === "none" || (shard.t === "some" && read.t === "none") || (row.t === "some" && (mark.t === "none" || got.t === "unanswered"))
    ? ending(seen, "unanswered")
    : shard.t === "none"
      ? ending({ ...seen, walk: { t: "done" } }, "done")
      : mark.t === "none"
        ? going({ ...seen, walk: X.nextShard(walk) })
        : got.t === "live" && got.live.data.t === "namespace"
          ? match(give({ run, page: touching(seen, got.touched), kind: "namespaces", item: exportedNamespace(got.live) }), {
              none: () => ending(seen, "full"),
              some: (given) => going({ ...given, walk: X.intoNamespace({ shard: walk.shard, mark: mark.value }), located: locatedOf(mark.value.namespace, got.live) }),
            })
          : going({ ...skipped(touching(seen, got.t === "absent" ? got.touched : []), "namespaces"), walk: { t: "namespaces", shard: walk.shard, after: some(mark.value) } });
};

// An issue's comments from `walk.after` on, as many as the page takes. The walk leaves the issue when it has
// given the last of them.
const commentsSegment = async (run: Run, page: Page, walk: Extract<Walk, { t: "comments" }>): Promise<Step> => {
  const here: Page = { ...page, walk };
  const room = run.bounds.items - page.items.length;
  const late = Date.now() >= run.soft && page.items.length > 0;
  const where: Placed = room <= 0 || late ? { t: "unanswered" } : await placed(run, here, walk.space.namespace);
  const key = X.keyAt(walk.issue);
  const answer =
    where.t === "placed" && key.t === "some"
      ? await entityRead(run, () => issueStub({ run, place: where.at.place, name: names.issueName(where.at.id, key.value) }).listComments({ after: walk.after, limit: Math.min(100, room) }))
      : none;
  const past = X.pastIssue({ space: walk.space, shard: walk.shard, issue: walk.issue });
  return room <= 0
    ? ending(here, "full")
    : late
      ? ending(here, "time")
      : where.t === "unanswered"
        ? ending(here, "unanswered")
        : where.t === "absent"
          ? going({ ...skipped(where.page, "comments"), walk: X.pastNamespace(walk.space) })
          : match(answer, {
              none: () => ending(where.page, "unanswered"),
              some: (reply) => {
                const read = touching(where.page, reply.touched);
                // The longest run of comments, from the first, that the page takes.
                const taken = reply.comments.reduce<Readonly<{ page: Page; open: boolean; given: Option<Comment> }>>(
                  (sum, comment) => {
                    const given = sum.open ? give({ run, page: sum.page, kind: "comments", item: exportedComment({ namespace: walk.space.namespace, key: walk.issue.key, comment }) }) : none;
                    return given.t === "some" ? { page: given.value, open: true, given: some(comment) } : { ...sum, open: false };
                  },
                  { page: read, open: true, given: none },
                );
                const after = getOr(map(taken.given, (comment) => comment.seq), walk.after);
                return reply.outcome !== "ok"
                  ? going({ ...skipped(read, "comments"), walk: past })
                  : taken.open && !reply.more
                    ? going({ ...taken.page, walk: past })
                    : taken.open
                      ? going({ ...taken.page, walk: { ...walk, after } })
                      : ending({ ...taken.page, walk: { ...walk, after } }, "full");
              },
            });
};

// The next issues of the namespace being walked: read LIMITS.export_batch at a time, each from its own object,
// then given in the shard's order, each followed by its comments.
type Fetched = Readonly<{ row: Row; got: Got }>;
const issuesGiven = async ({ run, page, walk, fetched, exhausted }: Readonly<{ run: Run; page: Page; walk: Extract<Walk, { t: "issues" }>; fetched: readonly Fetched[]; exhausted: boolean }>): Promise<Step> => {
  const next = head(fetched);
  return next.t === "none"
    ? going(exhausted ? { ...page, walk: X.nextShard(walk) } : page)
    : (async (): Promise<Step> => {
        const { row, got } = next.value;
        const mark: X.IssueMark = { at: row.created_at, key: row.display_id };
        const after = X.pastIssue({ space: walk.space, shard: walk.shard, issue: mark });
        const rest = (from: Page): Promise<Step> => issuesGiven({ run, page: from, walk, fetched: fetched.slice(1), exhausted });
        const given = got.t === "live" && got.live.data.t === "issue" ? give({ run, page: touching(page, got.touched), kind: "issues", item: exportedIssue({ live: got.live, namespace: walk.space.namespace }) }) : none;
        const commented = got.t === "live" && got.live.data.t === "issue" && got.live.data.comment_count > 0;
        // Its comments, from the first: the walk is inside the issue until they are all given.
        const within = given.t === "some" && commented ? some(await commentsSegment(run, given.value, X.intoComments({ walk, issue: mark, after: 0 }))) : none;
        return got.t === "unanswered"
          ? ending(page, "unanswered")
          : got.t === "absent" || got.live.data.t !== "issue"
            ? rest({ ...skipped(touching(page, got.touched), "issues"), walk: after })
            : given.t === "none"
              ? ending(page, "full")
              : match(within, {
                  none: () => rest({ ...given.value, walk: after }),
                  // Still inside the issue (it has more comments than one read gave), or out of the namespace:
                  // the walk goes on from there, and the issues read after this one are read again later.
                  some: (step) => (step.ended.t === "some" || step.page.walk.t !== "issues" ? Promise.resolve(step) : rest(step.page)),
                });
      })();
};
const issuesSegment = async (run: Run, page: Page, walk: Extract<Walk, { t: "issues" }>): Promise<Step> => {
  const namespace = walk.space.namespace;
  const where = await placed(run, page, namespace);
  const at = where.t === "placed" ? await shardAt({ run, place: where.at.place, pool: names.issuePool(where.at.id), index: walk.shard }) : none;
  const shard = andThen(at, (pooled) => pooled.shard);
  const limit = Math.max(1, Math.min(LIMITS.export_batch, run.bounds.items - page.items.length));
  const after = andThen(walk.after, (mark) => map(X.keyAt(mark), (key): Cursor => [mark.at, key]));
  const read = where.t === "placed" && shard.t === "some" ? await rowsOf({ run, place: where.at.place, pool: names.issuePool(where.at.id), shard: shard.value, after, limit }) : none;
  const fetched: readonly Fetched[] =
    where.t === "placed" && read.t === "some"
      ? await Promise.all(
          read.value.rows.map(async (row): Promise<Fetched> => ({
            row,
            got: await match(names.key(row.id), {
              some: async (key): Promise<Got> => gotOf(await entityRead(run, () => issueStub({ run, place: where.at.place, name: names.issueName(where.at.id, key) }).get())),
              none: (): Promise<Got> => Promise.resolve({ t: "unanswered" }),
            }),
          })),
        )
      : [];
  const seen = (from: Page): Page => touching(from, [...getOr(map(at, (pooled) => pooled.touched), []), ...getOr(map(read, (rows) => rows.touched), [])]);
  (fetched.some(({ row }) => names.key(row.id).t === "none") ? ["issues"] : []).forEach((phase) => line("export.unreadable", { phase, outcome: "unreadable" }));
  return where.t === "unanswered"
    ? ending(page, "unanswered")
    : where.t === "absent"
      ? going({ ...skipped(where.page, "issues"), walk: X.pastNamespace(walk.space) })
      : at.t === "none" || (shard.t === "some" && read.t === "none")
        ? ending(seen(where.page), "unanswered")
        : shard.t === "none"
          ? going({ ...seen(where.page), walk: X.pastNamespace(walk.space) })
          : issuesGiven({ run, page: seen(where.page), walk, fetched, exhausted: fetched.length < limit });
};

const segment = (run: Run, page: Page): Promise<Step> => {
  const walk = page.walk;
  switch (walk.t) {
    case "namespaces":
      return namespacesSegment(run, page, walk);
    case "issues":
      return issuesSegment(run, page, walk);
    case "comments":
      return commentsSegment(run, page, walk);
    case "done":
      return Promise.resolve(ending(page, "done"));
  }
};

// Segments until the walk is over, the page is full, its time is up or a read is not answered. One segment
// always runs: a page is never empty only because the clock said so.
const advance = async (run: Run, page: Page): Promise<Exported> => {
  const ended: Option<Ended> = page.walk.t === "done" ? some("done") : X.full({ held: held(page), bounds: run.bounds }) ? some("full") : page.segments > 0 && Date.now() >= run.soft ? some("time") : none;
  const step = ended.t === "some" ? ending(page, ended.value) : await segment(run, page);
  return match(step.ended, {
    some: (why): Promise<Exported> => Promise.resolve({ page: step.page, ended: why }),
    none: () => advance(run, { ...step.page, segments: step.page.segments + 1 }),
  });
};

export type Asked = Readonly<{ ctx: Ctx; account_id: AccountId; home: Place; walk: Walk; per_page: number; now: number }>;
export const exportPage = ({ ctx, account_id, home, walk, per_page, now }: Asked): Promise<Exported> =>
  advance(
    { ctx, account_id, home, bounds: { items: per_page, bytes: LIMITS.export_page_bytes }, soft: now + LIMITS.export_page_ms, hard: now + LIMITS.export_ms },
    { items: [], bytes: 0, walk, touched: [], namespaces: 0, issues: 0, comments: 0, skipped: 0, segments: 0, located: none },
  );
