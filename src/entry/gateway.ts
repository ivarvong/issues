// Gateway: the default entrypoint, never cached. Auth, validation, writes, single-entity reads.
//
// For every issue request: verify the token, normalize the names, read the cached namespace record
// (writes only), read the cached pool record and pick two shards (calls that may send a row), then call
// the one IssueDO by name. Nothing here calls NamespaceDO or AccountConfigDO on an issue path.
import { WorkerEntrypoint } from "cloudflare:workers";
import { memo } from "../cache.ts";
import type { Decoder } from "../core/decode.ts";
import { array, bool, hexOf, int, intOf, json, maybe, object, oneOf, str, tri } from "../core/decode.ts";
import type { IssueChange } from "../core/entity.ts";
import { decodeCursor, encodeCursor, noFilter } from "../core/merge.ts";
import { cursorOf } from "../core/query.ts";
import * as names from "../core/names.ts";
import type { Acc, Key, Ns } from "../core/names.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, head, last, map, match, none, nullable, option, some } from "../core/option.ts";
import * as P from "../core/pool.ts";
import * as T from "../core/token.ts";
import type { Load, Outcome, Touched } from "../core/types.ts";
import type { Revoke } from "../do/account-config.ts";
import type { CommentReply, EntityReply } from "../do/entity.ts";
import { bounded, within } from "../rpc.ts";
import type { Attrs } from "../telemetry.ts";
import { annotate, touchCounts } from "../telemetry.ts";
import type { Authn, Principal } from "./auth.ts";
import { authenticate, sha256Hex, sign } from "./auth.ts";
import { runCanary } from "./canary.ts";
import { followPool, noteNamespace, noteRevocations, purgeConfig, readNamespace, readPool, readPoolVersion } from "./config.ts";
import { commentJson, errorJson, issueJson, namespaceJson } from "./http.ts";
import type { Route } from "./route.ts";
import { need, route } from "./route.ts";

type Ctx = ExecutionContext;
type Headers_ = Readonly<Record<string, string>>;

export type Answer = Readonly<{
  status: number;
  body: Option<string>;
  headers: Headers_;
  outcome: string; // the Outcome value, or the HTTP status for errors with none
  touched: Touched;
  attrs: Attrs;
}>;

type Call = Readonly<{
  ctx: Ctx;
  env: Cloudflare.Env;
  request: Request;
  url: URL;
  now: number;
  acc: Acc;
  tid: string;
  touched: Touched; // what authentication touched
}>;

const LIMIT = { title: 256, body: 1_048_576, labels: 20, label: 64, person: 128, idempotency_key: 128 } as const;
const KID = "k1";

// ---- answers -----------------------------------------------------------------------------------------

const jsonOk = (status: number, body: unknown, headers: Headers_, outcome: string, touched: Touched, attrs: Attrs): Answer => ({
  status,
  body: some(JSON.stringify(body)),
  headers: { "content-type": "application/json", ...headers },
  outcome,
  touched,
  attrs,
});

const refuse = (status: number, code: string, message: string, touched: Touched = []): Answer =>
  jsonOk(status, errorJson(code, message), {}, String(status), touched, {});

const statusOf = (o: Outcome): number => {
  switch (o) {
    case "ok":
      return 200;
    case "not_found":
      return 404;
    case "conflict":
    case "archived":
      return 409;
    case "precondition_failed":
      return 412;
    case "busy":
    case "sealed":
    case "stale_revision":
      return 503;
  }
};

const failed = (o: Outcome, touched: Touched): Answer =>
  jsonOk(statusOf(o), errorJson(o, o.replaceAll("_", " ")), {}, o, touched, {});

const unavailable = (touched: Touched): Answer => refuse(503, "unavailable", "the object did not answer in time", touched);

const header = (c: Call, name: string): Option<string> => option(c.request.headers.get(name));
const param = (c: Call, name: string): Option<string> => option(c.url.searchParams.get(name));
const randomHex = (bytes: number): string => hexOf(crypto.getRandomValues(new Uint8Array(bytes)));
const quoted = (revision: number): string => `"${revision}"`;
// The edge may weaken an ETag (W/"1") when it compresses a response. Validators compare weakly.
const strong = (etag: string): string => etag.replace(/^W\//, "");
const sameTag = (c: Call, etag: string): boolean => etag !== "" && strong(getOr(header(c, "if-none-match"), "")) === strong(etag);

// Every write returns a random 128-bit read token: sent on the next list, it gives that list its own
// cache key and its own fan-out (read-your-writes).
const readToken = (): Headers_ => ({ "x-read-token": randomHex(16) });

// ---- placement (power of two choices) ----------------------------------------------------------------------

// The most recent load each shard reported, held in isolate memory. Unknown shards count as load 0.
const loads = memo<Load>(4_096);

type Placed = Readonly<{ shards: readonly string[]; attrs: Attrs; touched: Touched }>;
const place = async (c: Call, pool: string): Promise<Placed> => {
  const record = await readPool(c.ctx, pool, c.now);
  const known = Object.fromEntries(
    record.value.writable.flatMap((s): readonly (readonly [string, Load])[] => match(loads.get(s, c.now), { some: (l) => [[s, l.value]], none: () => [] })),
  );
  return {
    shards: P.choose(record.value.writable, known, Math.random(), Math.random()),
    attrs: { "pool.k": record.value.listable.length, "pool.version": record.value.version },
    touched: record.touched,
  };
};
const noteLoads = (reply: EntityReply, now: number): void => Object.entries(reply.loads).forEach(([shard, load]) => loads.set(shard, load, now));

// ---- entities ----------------------------------------------------------------------------------------

const issueStub = (c: Call, ns: Ns, key: Key) =>
  c.ctx.exports.IssueDO.getByName(names.issueName(c.acc, ns, key), within(P.LIMITS.rpc_entity_ms));
const nsStub = (c: Call, ns: Ns) => c.ctx.exports.NamespaceDO.getByName(names.nsName(c.acc, ns), within(P.LIMITS.rpc_entity_ms));

// The echo taught this isolate a newer pool record. If the write that carried it was refused by the shards of
// the old record (an issue left unindexed), offer the entity the new record's shards, off the request path.
const followAndRepair = async (c: Call, pool: string, r: EntityReply): Promise<void> => {
  const learned = await followPool(c.ctx, pool, r.pool_version, c.now);
  const target =
    learned && !r.indexed
      ? andThen(r.entity, (live) =>
          live.data.t === "issue" ? andThen(names.ns(live.identity.ns), (ns) => map(names.key(live.identity.id), (key) => ({ ns, key }))) : none,
        )
      : none;
  const placed = target.t === "some" ? some(await place(c, pool)) : none;
  await (target.t === "some" && placed.t === "some"
    ? bounded(issueStub(c, target.value.ns, target.value.key).ensureIndexed({ shards: placed.value.shards }), P.LIMITS.rpc_entity_ms)
    : Promise.resolve(none));
};

type Shown = Readonly<{ created_status: number; write: boolean; touched: Touched; attrs: Attrs }>;

const showEntity = (c: Call, answer: Option<EntityReply>, shown: Shown): Answer =>
  match(answer, {
    none: () => unavailable(shown.touched),
    some: (r) => {
      const touched = [...shown.touched, ...r.touched];
      noteLoads(r, c.now);
      // Version echo: a shard that answered knows the pool's version. Learn a newer one, off the request path.
      map(andThen(head(Object.keys(r.loads)), names.parseShard), (ref) => c.ctx.waitUntil(followAndRepair(c, ref.pool, r)));
      return match(r.entity, {
        none: () => failed(r.outcome, touched),
        some: (live) => {
          const etag = quoted(live.sync.revision);
          const unchanged = !shown.write && sameTag(c, etag);
          const attrs: Attrs = shown.write
            ? { ...shown.attrs, indexed: r.indexed, rehome: r.rehomed, ...match(r.index_lag_ms, { some: (ms) => ({ index_lag_ms: ms }), none: () => ({}) }) }
            : shown.attrs;
          return unchanged
            ? { status: 304, body: none, headers: { etag }, outcome: "ok", touched, attrs }
            : jsonOk(
                r.created ? shown.created_status : 200,
                live.data.t === "issue" ? issueJson(live) : namespaceJson(live),
                { etag, ...(shown.write ? { "x-indexed": String(r.indexed), ...readToken() } : {}) },
                "ok",
                touched,
                attrs,
              );
        },
      });
    },
  });

const showComment = (answer: Option<CommentReply>, status: number, touched: Touched): Answer =>
  match(answer, {
    none: () => unavailable(touched),
    some: (r) =>
      r.outcome === "ok"
        ? match(r.comment, {
            some: (comment) => jsonOk(status, commentJson(comment), readToken(), "ok", [...touched, ...r.touched], {}),
            none: (): Answer => ({ status: 204, body: none, headers: readToken(), outcome: "ok", touched: [...touched, ...r.touched], attrs: {} }),
          })
        : failed(r.outcome, [...touched, ...r.touched]),
  });

// ---- request bodies ----------------------------------------------------------------------------------------

const bodyOf = async <T>(c: Call, d: Decoder<T>): Promise<Option<T>> => {
  const text = await bounded(c.request.text(), P.LIMITS.rpc_entity_ms);
  return andThen(andThen(text, json), d);
};

const fits = (o: Option<string>, max: number): boolean => getOr(map(o, (s) => s.length <= max), true);
const labelsFit = (o: Option<readonly string[]>): boolean =>
  getOr(map(o, (ls) => ls.length <= LIMIT.labels && ls.every((l) => l.length >= 1 && l.length <= LIMIT.label)), true);

const createBody = object({ title: str, body: maybe(str), labels: maybe(array(str)), assignee: maybe(str), creator: maybe(str) });
const patchBody = object({
  title: maybe(str),
  body: maybe(str),
  state: maybe(oneOf(["open", "closed"])),
  labels: maybe(array(str)),
  assignee: tri(str),
});
const commentBody = object({ body: str, author: maybe(str) });

// A request id makes a retried write a replay: the client's Idempotency-Key, or a fresh one.
const opOf = (c: Call): string => getOr(header(c, "idempotency-key"), crypto.randomUUID());

// POST creates under a generated v4 UUID. It is derived from the Idempotency-Key, so a retried POST
// addresses the same issue instead of creating a second one.
const derivedUuid = async (seed: string): Promise<string> => {
  const h = await sha256Hex(seed);
  const variant = "89ab".charAt(Number.parseInt(h.slice(16, 17), 16) % 4);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

// Issue writes need the namespace to exist and not be archived, as far as the cached record knows
// (stated bound: archiving stops issue writes within about 60 seconds).
type Gate = Readonly<{ t: "open"; touched: Touched }> | Readonly<{ t: "shut"; answer: Answer }>;
const gate = async (c: Call, ns: Ns): Promise<Gate> => {
  const record = await readNamespace(c.ctx, c.acc, ns, c.now);
  switch (record.value.status) {
    case "active":
      return { t: "open", touched: record.touched };
    case "missing":
      return { t: "shut", answer: failed("not_found", record.touched) };
    case "archived":
      return { t: "shut", answer: failed("archived", record.touched) };
    case "unknown":
      return { t: "shut", answer: unavailable(record.touched) };
  }
};

// ---- issues ------------------------------------------------------------------------------------------

const createIssue = async (c: Call, ns: Ns, given: Option<Readonly<{ key: Key; display_key: string }>>): Promise<Answer> => {
  const idem = header(c, "idempotency-key");
  const body = await bodyOf(c, createBody);
  const valid =
    idem.t === "some" &&
    idem.value.length >= 1 &&
    idem.value.length <= LIMIT.idempotency_key &&
    body.t === "some" &&
    body.value.title.length >= 1 &&
    body.value.title.length <= LIMIT.title &&
    fits(body.value.body, LIMIT.body) &&
    labelsFit(body.value.labels) &&
    fits(body.value.assignee, LIMIT.person) &&
    fits(body.value.creator, LIMIT.person);
  const gated: Gate = valid ? await gate(c, ns) : { t: "shut", answer: refuse(400, "invalid_request", "a create needs an Idempotency-Key header and a valid body") };
  const generated = given.t === "none" && idem.t === "some" ? await derivedUuid(`${c.acc}/${ns}/${idem.value}`) : "";
  const target = given.t === "some" ? given : map(names.key(generated), (key) => ({ key, display_key: generated }));
  return gated.t === "shut" || idem.t === "none" || body.t === "none" || target.t === "none"
    ? gated.t === "shut"
      ? gated.answer
      : refuse(400, "invalid_request", "invalid create")
    : (async () => {
        const placed = await place(c, names.issuePool(c.acc, ns));
        const answer = await bounded(
          issueStub(c, ns, target.value.key).create({
            acc: c.acc,
            ns,
            key: target.value.key,
            display_key: target.value.display_key,
            create_token: idem.value,
            creator: getOr(body.value.creator, c.tid),
            title: body.value.title,
            body: getOr(body.value.body, ""),
            labels: getOr(body.value.labels, []),
            assignee: body.value.assignee,
            shards: placed.shards,
          }),
          P.LIMITS.rpc_entity_ms,
        );
        return showEntity(c, answer, { created_status: 201, write: true, touched: [...gated.touched, ...placed.touched], attrs: placed.attrs });
      })();
};

// If-Match carries the quoted revision the client last saw.
const ifMatch = (c: Call): Option<Option<number>> =>
  match(header(c, "if-match"), {
    none: () => some(none),
    some: (h) => map(intOf(strong(h).replaceAll('"', "")), (n) => some(n)),
  });

const patchIssue = async (c: Call, ns: Ns, key: Key): Promise<Answer> => {
  const body = await bodyOf(c, patchBody);
  const if_revision = ifMatch(c);
  const valid =
    body.t === "some" &&
    if_revision.t === "some" &&
    fits(body.value.title, LIMIT.title) &&
    getOr(map(body.value.title, (t) => t.length >= 1), true) &&
    fits(body.value.body, LIMIT.body) &&
    labelsFit(body.value.labels) &&
    getOr(map(body.value.assignee, (a) => fits(a, LIMIT.person)), true);
  const gated: Gate = valid ? await gate(c, ns) : { t: "shut", answer: refuse(400, "invalid_request", "invalid patch body or If-Match") };
  return gated.t === "shut" || body.t === "none" || if_revision.t === "none"
    ? gated.t === "shut"
      ? gated.answer
      : refuse(400, "invalid_request", "invalid patch")
    : (async () => {
        const change: IssueChange = { t: "issue", ...body.value };
        // A body-only patch sends no row, so it reads no pool record.
        const listed = [change.title, change.state, change.labels, change.assignee].some((f) => f.t === "some");
        const placed: Awaited<ReturnType<typeof place>> = listed ? await place(c, names.issuePool(c.acc, ns)) : { shards: [], attrs: {}, touched: [] };
        const answer = await bounded(
          issueStub(c, ns, key).patch({ op: opOf(c), if_revision: if_revision.value, change, shards: placed.shards }),
          P.LIMITS.rpc_entity_ms,
        );
        return showEntity(c, answer, { created_status: 200, write: true, touched: [...gated.touched, ...placed.touched], attrs: placed.attrs });
      })();
};

const addComment = async (c: Call, ns: Ns, key: Key): Promise<Answer> => {
  const body = await bodyOf(c, commentBody);
  const valid = body.t === "some" && body.value.body.length <= LIMIT.body && fits(body.value.author, LIMIT.person);
  const gated: Gate = valid ? await gate(c, ns) : { t: "shut", answer: refuse(400, "invalid_request", "invalid comment") };
  return gated.t === "shut" || body.t === "none"
    ? gated.t === "shut"
      ? gated.answer
      : refuse(400, "invalid_request", "invalid comment")
    : showComment(
        await bounded(
          Promise.resolve(issueStub(c, ns, key).addComment({ op: opOf(c), author: getOr(body.value.author, c.tid), body: body.value.body })),
          P.LIMITS.rpc_entity_ms,
        ),
        201,
        gated.touched,
      );
};

const editComment = async (c: Call, ns: Ns, key: Key, seq: number): Promise<Answer> => {
  const body = await bodyOf(c, object({ body: str }));
  return body.t === "some" && body.value.body.length <= LIMIT.body
    ? showComment(
        await bounded(Promise.resolve(issueStub(c, ns, key).editComment({ op: opOf(c), seq, body: body.value.body })), P.LIMITS.rpc_entity_ms),
        200,
        [],
      )
    : refuse(400, "invalid_request", "invalid comment");
};

const listComments = async (c: Call, ns: Ns, key: Key): Promise<Answer> => {
  const after = getOr(andThen(param(c, "after"), intOf), 0);
  const limit = Math.min(100, Math.max(1, getOr(andThen(param(c, "per_page"), intOf), 30)));
  const answer = await bounded(Promise.resolve(issueStub(c, ns, key).listComments({ after, limit })), P.LIMITS.rpc_entity_ms);
  return match(answer, {
    none: () => unavailable([]),
    some: (r) => (r.outcome === "ok" ? jsonOk(200, { items: r.comments.map(commentJson) }, {}, "ok", r.touched, {}) : failed(r.outcome, r.touched)),
  });
};

// ---- lists -------------------------------------------------------------------------------------------

const seg = (o: Option<string>): string => encodeURIComponent(getOr(o, "-"));

// The canonical list path. It is the whole cache key, so every parameter has exactly one spelling.
const listPath = (c: Call, pool: string, default_state: Option<string>, max_age: number): Option<string> => {
  const state = getOr(param(c, "state"), getOr(default_state, "all"));
  const order = oneOf(["created", "updated"])(getOr(param(c, "sort"), "created"));
  const dir = oneOf(["asc", "desc"])(getOr(param(c, "direction"), "desc"));
  const per_page = intOf(getOr(param(c, "per_page"), "30"));
  const since = map(param(c, "since"), (s) => Date.parse(s));
  const after = param(c, "after");
  const token = andThen(header(c, "x-read-token"), (t) => (/^[0-9a-f]{1,64}$/.test(t) ? some(t) : none));
  const valid =
    order.t === "some" &&
    dir.t === "some" &&
    per_page.t === "some" &&
    per_page.value >= 0 &&
    per_page.value <= 100 &&
    getOr(map(since, (ms) => Number.isFinite(ms)), true) &&
    getOr(map(after, (a) => decodeCursor(a).t === "some"), true);
  return valid
    ? some(
        [
          "/list",
          encodeURIComponent(pool),
          order.value,
          dir.value,
          seg(state === "all" ? none : some(state)),
          seg(param(c, "labels")),
          seg(param(c, "assignee")),
          seg(param(c, "creator")),
          seg(map(since, String)),
          String(per_page.value),
          seg(after),
          seg(token),
          String(max_age),
        ].join("/"),
      )
    : none;
};

const CACHED = ["HIT", "STALE", "UPDATING"];
const touchedOf: Decoder<Touched> = array(object({ cls: oneOf(["issue", "ns", "shard", "config"]), name: str, via: oneOf(["direct", "cache_miss"]) }));

// How long a list may be served from cache is the namespace's own setting (0 unless it asked for more), read
// from the same cached record the write gate uses. When that record cannot be read, the list is still served
// but at list_max_age_degraded_s (60 s), not 0:
//   - a failed config read says part of the system is unhealthy, and at 0 every list request revalidates,
//     which is a fan-out to every shard. Stretching the lifetime sheds that load exactly when it hurts;
//   - the gateway cannot know what the namespace chose, and the two mistakes are not equal: too long costs
//     staleness inside a stated bound, too short adds load to a system that is already failing;
//   - a client that needs its own write still gets it: a list sent with X-Read-Token has its own cache entry.
// Lists of namespaces have no namespace record to read and use 0.
const list = async (c: Call, pool: string, default_state: Option<string>, of: Option<Ns>): Promise<Answer> => {
  const view = of.t === "some" ? some(await readNamespace(c.ctx, c.acc, of.value, c.now)) : none;
  const max_age = getOr(map(view, (v) => v.value.list_max_age), 0);
  const path = listPath(c, pool, default_state, max_age);
  // Called through ctx.exports with no Authorization header, so Workers Cache can serve and coalesce it.
  const res = path.t === "some" ? await bounded(c.ctx.exports.ListEntry.fetch(new Request(`https://list.internal${path.value}`)), P.LIMITS.list_ms) : none;
  const text = res.t === "some" ? await bounded(res.value.text(), P.LIMITS.list_ms) : none;
  return path.t === "none"
    ? refuse(400, "invalid_request", "invalid list parameter")
    : res.t === "none" || text.t === "none"
      ? refuse(503, "list_unavailable", "the list could not be completed")
      : (() => {
          const h = (name: string): string => getOr(option(res.value.headers.get(name)), "");
          const cache = h("cf-cache-status");
          const touched = CACHED.includes(cache) ? [] : getOr(andThen(json(h("x-touched")), touchedOf), []);
          const stats = getOr(andThen(json(h("x-list")), object({ k: int, pool_version: int })), { k: 0, pool_version: 0 });
          const attrs: Attrs = {
            "cache.status": cache === "" ? "NONE" : cache,
            "pool.k": stats.k,
            "pool.version": stats.pool_version,
            "list.max_age": max_age,
            "list.degraded": getOr(map(view, (v) => v.value.status === "unknown"), false),
          };
          const next = new URL(c.url);
          next.searchParams.set("after", h("x-next"));
          const etag = h("etag");
          return res.value.status !== 200
            ? { ...refuse(503, "list_unavailable", "the list could not be completed", touched), attrs }
            : sameTag(c, etag)
              ? { status: 304, body: none, headers: { etag }, outcome: "ok", touched, attrs }
              : {
                  status: 200,
                  body: some(text.value),
                  headers: {
                    "content-type": "application/json",
                    etag,
                    ...(h("x-next") === "" ? {} : { link: `<${next.toString()}>; rel="next"` }),
                  },
                  outcome: "ok",
                  touched,
                  attrs,
                };
        })();
};

// ---- namespaces --------------------------------------------------------------------------------------

const createNamespace = async (c: Call, ns: Ns, display_name: string): Promise<Answer> => {
  const idem = header(c, "idempotency-key");
  return idem.t === "some" && idem.value.length >= 1 && idem.value.length <= LIMIT.idempotency_key
    ? (async () => {
        const placed = await place(c, names.nsPool(c.acc));
        const answer = await bounded(
          nsStub(c, ns).create({ acc: c.acc, ns, display_name, create_token: idem.value, creator: c.tid, shards: placed.shards }),
          P.LIMITS.rpc_entity_ms,
        );
        // The gateway that created it knows it exists; other isolates learn within the not-found TTL.
        map(answer, (r) => (r.outcome === "ok" ? noteNamespace(c.acc, ns, { status: "active", list_max_age: 0 }, c.now) : none));
        c.ctx.waitUntil(purgeConfig(c.ctx, `ns:${names.nsName(c.acc, ns)}`));
        return showEntity(c, answer, { created_status: 201, write: true, touched: placed.touched, attrs: placed.attrs });
      })()
    : refuse(400, "invalid_request", "a create needs an Idempotency-Key header");
};

const patchNamespace = async (c: Call, ns: Ns): Promise<Answer> => {
  const body = await bodyOf(c, object({ archived: maybe(bool), list_max_age_seconds: maybe(int) }));
  const if_revision = ifMatch(c);
  const age_ok = getOr(map(andThen(body, (b) => b.list_max_age_seconds), (s) => s >= 0 && s <= P.LIMITS.list_max_age_cap_s), true);
  return body.t === "some" && if_revision.t === "some" && age_ok
    ? (async () => {
        const placed = await place(c, names.nsPool(c.acc));
        const answer = await bounded(
          nsStub(c, ns).patch({
            op: opOf(c),
            if_revision: if_revision.value,
            archived: body.value.archived,
            list_max_age: body.value.list_max_age_seconds,
            shards: placed.shards,
          }),
          P.LIMITS.rpc_entity_ms,
        );
        map(
          andThen(answer, (r) => r.entity),
          (live) =>
            live.data.t === "ns"
              ? noteNamespace(c.acc, ns, { status: live.data.archived ? "archived" : "active", list_max_age: live.data.list_max_age }, c.now)
              : none,
        );
        c.ctx.waitUntil(purgeConfig(c.ctx, `ns:${names.nsName(c.acc, ns)}`));
        return showEntity(c, answer, { created_status: 200, write: true, touched: placed.touched, attrs: placed.attrs });
      })()
    : refuse(400, "invalid_request", "invalid patch body or If-Match");
};

// ---- tokens ------------------------------------------------------------------------------------------

const mintBody = object({ acc: maybe(str), scope: str, act: array(oneOf(T.ACTIONS)), ttl_seconds: int });

// Minting writes nothing and touches nothing.
const mintToken = async (env: Cloudflare.Env, request: Request, principal: Principal, now: number): Promise<Answer> => {
  const text = await bounded(request.text(), P.LIMITS.rpc_entity_ms);
  const body = andThen(andThen(text, json), mintBody);
  const minter: T.Minter = principal.t === "magic" ? { t: "magic" } : { t: "token", claims: principal.claims };
  const minted = map(body, (b) => T.mint(minter, b, { now_s: Math.floor(now / 1000), tid: crypto.randomUUID() }));
  const token = minted.t === "some" && minted.value.t === "ok" ? await sign(env, KID, minted.value.value) : none;
  return minted.t === "none"
    ? refuse(400, "invalid_request", "invalid mint body")
    : minted.value.t === "err"
      ? minted.value.error === "invalid"
        ? refuse(400, "invalid_request", "invalid scope, actions, account or lifetime")
        : insufficient("a token cannot mint more than it holds")
      : token.t === "none"
        ? refuse(503, "unavailable", "signing key unavailable")
        : jsonOk(
            201,
            { token: token.value, tid: minted.value.value.tid, acc: minted.value.value.acc, scope: minted.value.value.scope, act: minted.value.value.act, exp: minted.value.value.exp },
            { "cache-control": "no-store" }, // a response that carries a credential is never stored
            "ok",
            [],
            { "minted.tid": minted.value.value.tid, "minted.acc": minted.value.value.acc, "minted.scope": minted.value.value.scope },
          );
};

const revokeBody = object({ tid: maybe(str), exp: maybe(int), before: maybe(int) });

const revokeToken = async (c: Call): Promise<Answer> => {
  const body = await bodyOf(c, revokeBody);
  const config = c.ctx.exports.AccountConfigDO.getByName(names.accountName(c.acc), within(P.LIMITS.rpc_config_ms));
  const revoke = andThen(body, (b): Option<Revoke> =>
    b.tid.t === "some" && b.exp.t === "some"
      ? some({ t: "token", tid: b.tid.value, exp: b.exp.value })
      : b.before.t === "some"
        ? some({ t: "before", before: b.before.value })
        : none,
  );
  const answer = revoke.t === "some" ? await bounded(Promise.resolve(config.revoke(revoke.value)), P.LIMITS.rpc_config_ms) : none;
  return revoke.t === "none"
    ? refuse(400, "invalid_request", "give {tid, exp} or {before}")
    : match(answer, {
        none: () => unavailable([]),
        some: (r) => {
          noteRevocations(c.acc, { revoked_before: r.revoked_before, revoked: r.revoked }, c.now);
          c.ctx.waitUntil(purgeConfig(c.ctx, `revocations:${c.acc}`)); // best effort: the TTL is the guarantee
          return jsonOk(200, { revoked_before: r.revoked_before, revoked: r.revoked.length }, {}, "ok", r.touched, {});
        },
      });
};

// ---- dispatch ----------------------------------------------------------------------------------------

const serve = async (c: Call, r: Exclude<Route, { t: "token_mint" | "invalid_name" | "unknown" }>): Promise<Answer> => {
  const read: Shown = { created_status: 200, write: false, touched: [], attrs: {} };
  switch (r.t) {
    case "token_revoke":
      return revokeToken(c);
    case "ns_list":
      return list(c, names.nsPool(c.acc), none, none);
    case "ns_create":
      return createNamespace(c, r.ns, r.display_name);
    case "ns_get":
      return showEntity(c, await bounded(nsStub(c, r.ns).get(), P.LIMITS.rpc_entity_ms), read);
    case "ns_patch":
      return patchNamespace(c, r.ns);
    case "ns_audit":
      return audit(c, r.ns);
    case "issue_list":
      return list(c, names.issuePool(c.acc, r.ns), some("open"), some(r.ns));
    case "issue_post":
      return createIssue(c, r.ns, none);
    case "issue_put":
      return createIssue(c, r.ns, some({ key: r.key, display_key: r.display_key }));
    case "issue_get":
      return showEntity(c, await bounded(issueStub(c, r.ns, r.key).get(), P.LIMITS.rpc_entity_ms), read);
    case "issue_patch":
      return patchIssue(c, r.ns, r.key);
    case "comment_list":
      return listComments(c, r.ns, r.key);
    case "comment_add":
      return addComment(c, r.ns, r.key);
    case "comment_edit":
      return editComment(c, r.ns, r.key, r.seq);
    case "comment_remove":
      return showComment(
        await bounded(Promise.resolve(issueStub(c, r.ns, r.key).removeComment({ op: opOf(c), seq: r.seq })), P.LIMITS.rpc_entity_ms),
        204,
        [],
      );
  }
};

const withAuth = (a: Answer, touched: Touched): Answer => ({ ...a, touched: [...touched, ...a.touched] });

type Handled = Readonly<{ answer: Answer; attrs: Attrs }>;

// ---- audit ------------------------------------------------------------------------------------------
// Walks one shard of a namespace's issue pool, one page per call, and asks each row's entity whether it
// agrees with the row. On demand and admin-only, so it is off the touch ledger. The caller pages:
//   GET /v1/namespaces/{ns}/audit?shard=0&after=<cursor>&limit=100   (see bin/audit.ts)
const AUDIT_PAGE = 100;

const audit = async (c: Call, ns: Ns): Promise<Answer> => {
  const q = (name: string): Option<string> => option(c.url.searchParams.get(name));
  const index = getOr(andThen(q("shard"), intOf), 0);
  const limit = Math.min(AUDIT_PAGE, Math.max(1, getOr(andThen(q("limit"), intOf), AUDIT_PAGE)));
  const after = andThen(q("after"), decodeCursor);
  const pool = names.issuePool(c.acc, ns);
  // Shard 0 always exists and echoes the pool's version: follow it, so the walk covers shards added by growth.
  const first = await readPool(c.ctx, pool, c.now);
  const probe = await bounded(
    Promise.resolve(c.ctx.exports.IndexShard.getByName(names.shardName(pool, 0), within(P.LIMITS.rpc_shard_read_ms)).summary({ shard: names.shardName(pool, 0) })),
    P.LIMITS.rpc_shard_read_ms,
  );
  const echoed = getOr(map(probe, (p) => p.pool_version), 0);
  const newer = echoed > first.value.version ? await readPoolVersion(c.ctx, pool, echoed, c.now) : none;
  const shards = getOr(map(newer, (n) => n.value), first.value).listable;
  const shard = getOr(option(shards[index]), "");
  const top =
    shard === ""
      ? none
      : await bounded(
          c.ctx.exports.IndexShard.getByName(shard, within(P.LIMITS.rpc_shard_read_ms)).top({
            shard,
            q: { order: "created", dir: "asc", filter: noFilter, after, limit },
          }),
          P.LIMITS.rpc_shard_read_ms,
        );
  const rows = getOr(map(top, (t) => t.rows), []);
  const verdicts = await Promise.all(
    rows.map(async (row) => {
      // A row id that is not a valid key cannot name an entity: it reads as unreachable.
      const answer = await match(names.key(row.id), {
        some: (k) =>
          bounded(
            Promise.resolve(c.ctx.exports.IssueDO.getByName(names.issueName(c.acc, ns, k), within(P.LIMITS.rpc_entity_ms)).audit({ shard, revision: row.revision })),
            P.LIMITS.rpc_entity_ms,
          ),
        none: () => Promise.resolve(none),
      });
      return {
        key: row.id,
        row_revision: row.revision,
        verdict: getOr<string>(map(answer, (a) => a.verdict), "unreachable"),
        revision: getOr(map(answer, (a) => a.revision), 0),
        indexed_revision: getOr(map(answer, (a) => a.indexed_revision), 0),
      };
    }),
  );
  const count = (v: string): number => verdicts.filter((x) => x.verdict === v).length;
  const more = rows.length === limit;
  const body = {
    pool,
    shard: index,
    shards: shards.length,
    checked: verdicts.length,
    ok: count("ok"),
    stray: count("stray"),
    unreachable: count("unreachable"),
    // Everything that is not ok or a known stray is listed, unreachable entities included.
    mismatches: verdicts.filter((x) => x.verdict !== "ok" && x.verdict !== "stray"),
    // Where to continue: the same shard after the last row, or the next shard, or nowhere.
    next_shard: more ? index : index + 1,
    next_after: more ? getOr(map(last(rows), (row) => encodeCursor(cursorOf(row, "created"))), "") : "",
    done: !more && index + 1 >= shards.length,
  };
  return top.t === "none"
      ? refuse(shard === "" ? 400 : 503, shard === "" ? "invalid_request" : "shard_unavailable", "the shard could not be read")
      : { status: 200, body: some(JSON.stringify(body)), headers: { "content-type": "application/json" }, outcome: "ok", touched: [], attrs: {} };
};

// RFC 6750 section 3: a refused request says how to authenticate. 401 names the Bearer scheme (with
// error="invalid_token" when a credential was sent and not accepted); 403 says error="insufficient_scope".
const REALM = 'Bearer realm="issues"';
const challenge = (a: Answer, value: string): Answer => ({ ...a, headers: { ...a.headers, "www-authenticate": value } });
const insufficient = (message: string): Answer => challenge(refuse(403, "forbidden", message), `${REALM}, error="insufficient_scope"`);

type Known = Exclude<Route, { t: "invalid_name" | "unknown" }>;

const authorized = async (ctx: Ctx, env: Cloudflare.Env, request: Request, r: Known, ok: Extract<Authn, { t: "ok" }>, now: number): Promise<Handled> => {
  const n = need(r);
  const base: Attrs = { op: n.op };
  const principal = ok.principal;
  switch (principal.t) {
    case "magic":
      // A magic token mints. It has no account, so it does nothing else.
      return r.t === "token_mint"
        ? { answer: await mintToken(env, request, principal, now), attrs: base }
        : { answer: insufficient("a magic token only mints tokens"), attrs: base };
    case "token": {
      const attrs: Attrs = { ...base, acc: principal.acc, "token.tid": principal.claims.tid, ...(n.resource.t === "account" ? {} : { ns: n.resource.ns }) };
      const c: Call = { ctx, env, request, url: new URL(request.url), now, acc: principal.acc, tid: principal.claims.tid, touched: ok.touched };
      return !T.allows(principal.claims, n.action, names.resourcePath(n.resource))
        ? { answer: insufficient("the token does not allow this"), attrs }
        : r.t === "token_mint"
          ? { answer: await mintToken(env, request, principal, now), attrs }
          : { answer: withAuth(await serve(c, r), c.touched), attrs };
    }
  }
};

const authenticated = async (ctx: Ctx, env: Cloudflare.Env, request: Request, r: Known, now: number): Promise<Handled> => {
  const authn = await authenticate(ctx, env, option(request.headers.get("authorization")), now);
  switch (authn.t) {
    case "denied":
      return {
        answer:
          authn.status === 401
            ? challenge(
                refuse(401, authn.code, "send a valid token as Authorization: Bearer <token>", authn.touched),
                request.headers.has("authorization") ? `${REALM}, error="invalid_token"` : REALM,
              )
            : refuse(authn.status, authn.code, "the token could not be checked", authn.touched),
        attrs: { op: need(r).op },
      };
    case "ok":
      return authorized(ctx, env, request, r, authn, now);
  }
};

export const handle = (ctx: Ctx, env: Cloudflare.Env, request: Request): Promise<Handled> => {
  const r = route(request.method, new URL(request.url).pathname);
  return r.t === "unknown"
    ? Promise.resolve({ answer: refuse(404, "not_found", "no such endpoint"), attrs: { op: "none" } })
    : r.t === "invalid_name"
      ? Promise.resolve({ answer: refuse(400, "invalid_name", "names use A-Z a-z 0-9 . _ - only"), attrs: { op: "none" } })
      : authenticated(ctx, env, request, r, Date.now());
};

export default class Gateway extends WorkerEntrypoint {
  override async fetch(request: Request): Promise<Response> {
    const { answer, attrs } = await handle(this.ctx, this.env, request);
    annotate("gateway", { ...attrs, ...answer.attrs, outcome: answer.outcome, status: answer.status, ...touchCounts(answer.touched) });
    return new Response(nullable(answer.body), {
      status: answer.status,
      headers: { ...answer.headers, ...(this.env.MODE === "test" ? { "x-touched": JSON.stringify(answer.touched) } : {}) },
    });
  }

  override async scheduled(): Promise<void> {
    await runCanary(this.ctx, this.env, handle);
  }
}
