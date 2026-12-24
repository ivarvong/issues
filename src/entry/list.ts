// ListEntry: the cached fan-out (scatter-gather) for one canonical list request. The path IS the cache
// key: the gateway builds it, there is no query string and no Authorization header.
//
//   /list?pool=…[&namespace]&sort=…&direction=…[&state][&labels][&assignee][&creator][&since]&per_page=…[&after]&max_age=…&jurisdiction=…&location_hint=…
//
// A shell over the machine in core/merge.ts: each round performs the machine's reads in parallel, each
// with its own bound, and feeds the answers back. One failed shard fails the request (never a partial
// list); stale-if-error then serves the last good page.
import { WorkerEntrypoint } from "cloudflare:workers";
import { intOf, oneOf } from "../core/decode.ts";
import * as M from "../core/merge.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, map, match, none, option, some } from "../core/option.ts";
import { LIMITS } from "../core/pool.ts";
import { ONE_CALL, costIn } from "../core/cost.ts";
import type { Touch, Touched } from "../core/types.ts";
import type { Place } from "../core/token.ts";
import { attempted, bounded, origin, placeFrom, stubOf } from "../rpc.ts";
import { cachePolicy } from "../settings.ts";
import { annotate } from "../telemetry.ts";
import { readPool, readPoolVersion } from "./config.ts";
import { issueRowJson, namespaceRowJson } from "./http.ts";

type Ctx = ExecutionContext;
type Answered = Readonly<{ msg: M.ListMsg; touched: Touched }>;

type Target = Readonly<{ ctx: Ctx; place: Place; pool: string }>;

// One shard's read: sent once more when it is late (a read changes nothing), and the first answer wins.
const read = <R>(work: () => R | Promise<R>): Promise<Option<R>> => attempted({ site: "shard.read", work, plan: { total_ms: LIMITS.rpc_shard_read_ms, hedge: some({ after_ms: LIMITS.rpc_shard_hedge_ms }), retry: none } });

const perform = async ({ ctx, place, pool, effect: e }: Target & Readonly<{ effect: M.ListEffect }>): Promise<Answered> => {
  const shard = (name: string) => stubOf({ namespace: ctx.exports.IndexShard, place, name, bound_ms: LIMITS.rpc_shard_read_ms });
  // What the read cost, as the shard said on its own entry (nothing said, or no answer: one call).
  const touch = (name: string, answer: Option<Readonly<{ touched: Touched }>>): Touched => [{ cls: "shard", name, via: "direct", cost: getOr(map(answer, (a) => costIn(a.touched[0])), ONE_CALL) }];
  switch (e.t) {
    case "top": {
      const a = await read(() => shard(e.shard).top({ shard: e.shard, q: e.q }));
      return { msg: { t: "read", shard: e.shard, result: a }, touched: touch(e.shard, a) };
    }
    case "fetch_pool": {
      const r = await readPoolVersion({ ctx, place, pool, version: e.version, now: Date.now() });
      return { msg: { t: "pool", record: map(r, (x) => x.value) }, touched: getOr(map(r, (x) => x.touched), []) };
    }
  }
};

type Ran = Readonly<{ reply: M.ListReply; stats: M.Stats; touched: Touched }>;

const run = async ({ ctx, place, pool, step: st, touched }: Target & Readonly<{ step: M.ListStep; touched: Touched }>): Promise<Ran> => {
  const answers = st.reply.t === "pending" ? await Promise.all(st.effects.map((effect) => perform({ ctx, place, pool, effect }))) : [];
  // Feed every answer through the machine; the first decisive reply stands.
  const next = answers.reduce<M.ListStep>(
    (sum, a) => {
      const s = M.listStep(sum.state, a.msg);
      return { state: s.state, effects: [...sum.effects, ...s.effects], reply: sum.reply.t === "pending" ? s.reply : sum.reply };
    },
    { state: st.state, effects: [], reply: st.reply },
  );
  const all: Touched = [...touched, ...answers.flatMap((a) => a.touched)];
  return next.reply.t === "pending" && answers.length > 0 ? run({ ctx, place, pool, step: next, touched: all }) : { reply: next.reply, stats: next.state.stats, touched: all };
};

// The gateway's list URL (see `listing` there): named parameters, unset ones absent. Strict: a name this
// code does not know means the gateway is on another version, and guessing would serve the wrong list.
// `namespace`: a list of issues, and what their namespace is called. Absent: a list of an account's namespaces.
const NAMES = ["pool", "namespace", "sort", "direction", "state", "labels", "assignee", "creator", "since", "per_page", "after", "max_age", "jurisdiction", "location_hint"];
const parse = (p: URLSearchParams): Option<Readonly<{ pool: string; namespace: Option<string>; q: M.ListQ; max_age: number }>> => {
  const at = (name: string): Option<string> => option(p.get(name));
  const pool = at("pool");
  const order = andThen(at("sort"), oneOf(["created", "updated"]));
  const dir = andThen(at("direction"), oneOf(["asc", "desc"]));
  const per_page = andThen(at("per_page"), intOf);
  const max_age = andThen(at("max_age"), intOf);
  const since = map(at("since"), intOf);
  const after = map(at("after"), M.decodeCursor);
  const valid =
    [...p.keys()].every((name) => NAMES.includes(name) && p.getAll(name).length === 1) &&
    pool.t === "some" &&
    max_age.t === "some" &&
    order.t === "some" &&
    dir.t === "some" &&
    per_page.t === "some" &&
    per_page.value >= 1 &&
    per_page.value <= 100 &&
    getOr(map(since, (s) => s.t === "some"), true) &&
    getOr(map(after, (c) => c.t === "some"), true);
  return valid
    ? some({
        pool: pool.value,
        namespace: at("namespace"),
        max_age: Math.min(LIMITS.list_max_age_degraded_s, Math.max(0, max_age.value)),
        q: {
          order: order.value,
          dir: dir.value,
          filter: { state: at("state"), label: at("labels"), assignee: at("assignee"), creator: at("creator"), since: andThen(since, (s) => s) },
          after: andThen(after, (c) => c),
          per_page: per_page.value,
        },
      })
    : none;
};

// Stated bound (README, "Seeing your own write"): a write the index holds is in every list sent
// rpc_list_run_ms + 2 * `age` or more after it, and the README promises no less than that (LIMITS.list_ms).
// rpc_list_run_ms: a request can share the answer of a run that began before the write, and a run is cut off
// there. `age`: the answer is then stored for `age`, and served for as
// long again while it revalidates. On top of that, stale-if-error: while this entrypoint fails, the last
// good page is served for up to 60 s past `age`.
// `age` is 0 while a pool is narrow and WIDE_AGE_S once it is wide (k > 8), where every fan-out is expensive, and
// never less than the gateway asks for in the path (more than 0 only when it could not read the namespace's
// state). At 0 the entry is always revalidated: one fan-out shared by everyone asking at that moment.
// WIDE_AGE_S is what keeps one promise true at every size: 3 + 2 * 3 is 9 seconds, inside the 10 of list_ms.
const WIDE_AGE_S = 3;
const cacheControl = (k: number, max_age: number): string => {
  const age = Math.max(max_age, k <= LIMITS.cache_switch_k ? 0 : WIDE_AGE_S);
  return age === 0 ? cachePolicy("CACHE_LIST") : `max-age=${age}, stale-while-revalidate=${age}, stale-if-error=${Math.max(60, age)}`;
};

const noStore = (status: number, code: string, touched: Touched): Response =>
  new Response(JSON.stringify({ error: { code, message: code } }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-touched": JSON.stringify(touched) },
  });

export class ListEntry extends WorkerEntrypoint {
  override fetch(request: Request): Promise<Response> {
    return origin({ entrypoint: "ListEntry", read: "list", place: placeFrom(new URL(request.url)), work: () => this.serve(request) });
  }

  private async serve(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const place = placeFrom(url);
    const parsed = parse(url.searchParams);
    const max_age = getOr(map(parsed, (v) => v.max_age), 0);
    const now = Date.now();
    const ran: Option<Readonly<{ pool: string; namespace: Option<string>; ran: Option<Ran>; config: Touched }>> =
      parsed.t === "some"
        ? await (async () => {
            const record = await readPool({ place, pool: parsed.value.pool, now });
            const work = run({ ctx: this.ctx, place, pool: parsed.value.pool, step: M.listStart(parsed.value.q, record.value), touched: [] });
            return some({ pool: parsed.value.pool, namespace: parsed.value.namespace, ran: await bounded(work, LIMITS.rpc_list_run_ms), config: record.touched });
          })()
        : none;
    return match(ran, {
      // Only the gateway builds these paths, so a path this code cannot read means the gateway is on another
      // version (the two overlap for a few seconds after a deploy) or the two have a bug. Either must be visible.
      none: () => {
        annotate("list.bad_path", { outcome: "bad_path", names: [...url.searchParams.keys()].join(",") });
        return noStore(400, "bad_list_path", []);
      },
      some: ({ pool, namespace: listed, ran: r, config }) =>
        match(r, {
          none: () => noStore(503, "list_timeout", config),
          some: (done) => {
            const touched: readonly Touch[] = [...config, ...done.touched];
            const reply = done.reply;
            annotate("list", {
              "pool.k": reply.t === "page" ? reply.page.k : 0,
              "shards.read": done.stats.shards_read,
              "rows.fetched": done.stats.rows_fetched,
              "rows.returned": reply.t === "page" ? reply.page.rows.length : 0,
              refills: done.stats.refills,
              "pool.refetched": done.stats.refetched,
              outcome: reply.t,
            });
            return reply.t === "page"
              ? new Response(
                  JSON.stringify({
                    items: reply.page.rows.map((row) => match(listed, { some: (namespace) => issueRowJson(namespace, row), none: () => namespaceRowJson(row) })),
                  }),
                  {
                    headers: {
                      "content-type": "application/json",
                      "cache-control": cacheControl(reply.page.k, max_age),
                      etag: reply.page.etag,
                      "cache-tag": pool,
                      "x-touched": JSON.stringify(touched),
                      "x-next": getOr(map(reply.page.next, M.encodeCursor), ""),
                      "x-list": JSON.stringify({ k: reply.page.k, pool_version: reply.page.pool_version, ...done.stats, rows_returned: reply.page.rows.length }),
                    },
                  },
                )
              : noStore(503, "list_incomplete", touched);
          },
        }),
    });
  }
}
