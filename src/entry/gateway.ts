// Gateway: the default entrypoint, never cached. Auth, validation, writes, single-entity reads.
//
// For every issue request: verify the token, normalize the names, read the cached namespace record
// (writes only), read the cached pool record and pick two shards (calls that may send a row), then call
// the one IssueDO by name. Nothing here calls NamespaceDO or AccountDO on an issue path.
import { WorkerEntrypoint } from "cloudflare:workers";
import { touchedOf } from "../core/cost.ts";
import { anything, array, bool, canonical, int, intOf, intText, json, object, oneOf, shallow, soundText, str, utf8 } from "../core/decode.ts";
import type { IssueChange, Live } from "../core/entity.ts";
import { START, decodeWalk, encodeWalk } from "../core/export.ts";
import * as C from "../core/faults.ts";
import * as F from "../core/flags.ts";
import { decodeCursor, encodeCursor, noFilter } from "../core/merge.ts";
import { cursorOf } from "../core/query.ts";
import * as names from "../core/names.ts";
import type { AccountId, Key, Namespace, NamespaceId } from "../core/names.ts";
import type { Option } from "../core/option.ts";
import { andThen, find, getOr, last, map, match, none, nullable, option, some } from "../core/option.ts";
import * as P from "../core/pool.ts";
import * as T from "../core/token.ts";
import type { Outcome, Result, Touched } from "../core/types.ts";
import { err, ok } from "../core/types.ts";
import type { Refusal } from "./check.ts";
import { LIMIT, RULE, bodyOk, commentOk, isIsoTime, labelsOk, person, sized, titleOk } from "./rules.ts";
import { clearable, fields, optional, orNull, params, required } from "./check.ts";
import type { Revoke } from "../do/account.ts";
import type { CommentReply, EntityReply } from "../do/entity.ts";
import { eventsOf, ownReplayOf } from "../do/entity.ts";
import { arming, attempted, bounded, buildId, cachedFetch, call, carried, named, sendEvents, stubOf } from "../rpc.ts";
import type { Backoff } from "../rpc/policy.ts";
import { faultInjection, importing, shipDrill } from "../settings.ts";
import type { Attrs } from "../telemetry.ts";
import { annotate, armedHere, costAttrs, mark, noted, scoped, summed, touchCounts } from "../telemetry.ts";
import type { Admitted, FlagRecords, Principal } from "./auth.ts";
import { arrive, isOwn, sha256Hex, sign } from "./auth.ts";
import { runAlerts } from "./alerts.ts";
import { firing, runCanary } from "./canary.ts";
import { exportPage } from "./export.ts";
import type { Step } from "./import.ts";
import { stepOf } from "./import.ts";
import type { LoadedRuleset } from "./config.ts";
import { FLAGS_TAG, followPool, forget, heldFaults, loadRuleset, locateNamespace, namespaceTag, noteNamespace, noteOverrides, noteRevocations, noteRuleset, overridesTag, readNamespace, readPool, readPoolVersion, revocationsTag } from "./config.ts";
import type { Write } from "./flags.ts";
import { faultsChange, flagsChange, killFaults, readRuleset, writeRuleset } from "./flags.ts";
import { commentJson, errorJson, iso, issueJson, namespaceJson, tokenRowJson, tokenSelfJson } from "./http.ts";
import type { Route } from "./route.ts";
import { need, route } from "./route.ts";
import { writeRequest } from "../requests.ts";
import type { Allowance } from "../core/rate.ts";
import { RATE } from "../core/rate.ts";
import { checkLimit, limitAttrs } from "./limit.ts";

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
  account_id: AccountId;
  home: T.Place; // the account's place, from the token: its namespaces, their list and its revocations live here
  where: T.Place; // the place of what this request addresses: `home`, or for issues the namespace's place
  token_id: string;
  // The id of this request's write: its Idempotency-Key, or one made up once. The same for every attempt.
  op: string;
  // This request's own id, made up here (never taken from the client) and given back in X-Request-Id. Every send
  // of its write carries it, and a client's retry (another request, with the same Idempotency-Key) has another:
  // it is how an object tells its own second send from a replay (do/entity.ts "whose write it was").
  request_id: string;
  touched: Touched; // what authentication touched
  sent: Sent; // the request's body, read once before the handler runs (see `admitted`)
  // Every feature flag, decided once for this request (see `flagged`). Always resolves, within
  // LIMITS.rpc_flags_ms: awaited where a flag is used, so it never holds up a request that uses none.
  flags: Promise<Flagged>;
}>;
// The decisions are plain data and are what is passed down; nothing below the gateway evaluates a flag.
// `attrs` and `touched`: what the wide event says about them, and what reading the records touched.
type Flagged = Readonly<{ decisions: F.Decisions; attrs: Attrs; touched: Touched }>;

const KID = "k1";

// ---- answers -----------------------------------------------------------------------------------------

const jsonOk = ({ status, body, headers, outcome, touched, attrs }: Readonly<{ status: number; body: unknown; headers: Headers_; outcome: string; touched: Touched; attrs: Attrs }>): Answer => ({
  status,
  body: some(JSON.stringify(body)),
  headers: { "content-type": "application/json", ...headers },
  outcome,
  touched,
  attrs,
});

// A refusal says why on the span too: the code and the fixed message (never request content), so a 400 in
// telemetry can be told apart from another 400 without the response body.
// A 503 says when to come back: every 503 here is a time bound that passed, and the same request (with the
// same Idempotency-Key, for a write) is the way to learn what happened.
const RETRY: Headers_ = { "retry-after": "1" };
const refuse = ({ status, code, message, touched }: Readonly<{ status: number; code: string; message: string; touched: Touched }>): Answer =>
  jsonOk({ status, body: errorJson(code, message), headers: status === 503 ? RETRY : {}, outcome: String(status), touched, attrs: { "error.code": code, "error.message": message } });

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
    case "key_reused":
      return 422;
    case "stale_revision":
      return 503;
  }
};

// A refusal by the service's state, not by the request's shape. `noun` is what the request addressed.
type Noun = "namespace" | "issue" | "comment";
const explain = (o: Outcome, noun: Noun): string => {
  switch (o) {
    case "not_found":
      return noun === "namespace" ? "no such namespace" : noun === "issue" ? "no such issue in this namespace" : "no such comment on this issue, or no such issue";
    case "conflict":
      return noun === "comment"
        ? "this Idempotency-Key added a comment that has since been removed; nothing was added"
        : `this ${noun} already exists and was created with a different Idempotency-Key: GET it`;
    case "archived":
      return "the namespace is archived: it takes no writes until it is un-archived";
    case "precondition_failed":
      return `If-Match is not the current revision of this ${noun}: read it again, then retry`;
    case "key_reused":
      return "this Idempotency-Key was already used here with a different request body: use a new key for a new write";
    case "ok":
    case "stale_revision":
      return o.replaceAll("_", " ");
  }
};
const failed = (o: Outcome, touched: Touched, noun: Noun): Answer => jsonOk({ status: statusOf(o), body: errorJson(o, explain(o, noun)), headers: statusOf(o) === 503 ? RETRY : {}, outcome: o, touched, attrs: {} });

// Every 503 a client can meet is one answer: the same code, the same words and the same advice, whatever inside
// did not answer. What that was is ours to know: `error.reason`, on the request's event only.
type Unanswered = "entity" | "namespace_record" | "revocations" | "list" | "export" | "tokens" | "mint_record" | "signing_key" | "account" | "shard" | "index" | "flags";
const UNAVAILABLE = "part of the service did not answer in time: send the same request again, with the same Idempotency-Key if it had one";
const unavailable = (reason: Unanswered, touched: Touched): Answer => {
  const refused = refuse({ status: 503, code: "unavailable", message: UNAVAILABLE, touched });
  return { ...refused, attrs: { ...refused.attrs, "error.reason": reason } };
};

const header = (c: Call, name: string): Option<string> => option(c.request.headers.get(name));
const quoted = (revision: number): string => `"${revision}"`;
// The edge may weaken an ETag (W/"1") when it compresses a response. Validators compare weakly.
const strong = (etag: string): string => etag.replace(/^W\//, "");
const sameTag = (c: Call, etag: string): boolean => {
  const sent = getOr(header(c, "if-none-match"), "").trim();
  return etag !== "" && (sent === "*" || strong(sent) === strong(etag));
};

// ---- placement ---------------------------------------------------------------------------------------

// One writable shard of the pool, at random: the home a new entity will keep for life.
type Placed = Readonly<{ shards: readonly string[]; attrs: Attrs; touched: Touched }>;
const place = async (c: Call, pool: string): Promise<Placed> => {
  const record = await readPool({ place: c.where, pool, now: c.now });
  return {
    shards: match(P.choose(record.value.writable, Math.random()), { some: (s) => [s], none: () => [] }),
    attrs: { "pool.k": record.value.listable.length, "pool.version": record.value.version },
    touched: record.touched,
  };
};

// ---- entities ----------------------------------------------------------------------------------------

// The namespace a request is in: what it is called, as the URL said, and its ID, from its cached record.
type Space = Readonly<{ id: NamespaceId; name: Namespace }>;
const issueStub = (c: Call, space: Space, key: Key) =>
  stubOf({ namespace: c.ctx.exports.IssueDO, place: c.where, name: names.issueName(space.id, key), bound_ms: P.LIMITS.rpc_entity_ms });
const namespaceStub = (c: Call, namespace: Namespace) => stubOf({ namespace: c.ctx.exports.NamespaceDO, place: c.home, name: names.namespaceName(c.account_id, namespace), bound_ms: P.LIMITS.rpc_entity_ms });

// Every call to an issue or namespace object is at most three sends (rpc.ts `attempted`, rpc/sends.ts): the
// first; one more when it is late, and the first answer wins; and one more, after a backoff, when a send fails
// with an error the platform marks retryable. Never after an overloaded or any other error. Each `work` below
// makes its own stub, so every send is on a new one.
// A write: within rpc_entity_ms in all, the second send after rpc_hedge_ms. Every send carries the same
// operation id (`Call.op`, or the create's Idempotency-Key), so the object does the work once: that is what
// makes sending a write again safe, and it holds for every write sent through here (create and patch of an
// issue or a namespace, a comment's add, edit and remove: docs/internals.md "Sends to an issue or namespace
// object" says how each is idempotent). A create and a comment add also carry `Call.request_id`, so the send
// that answers says 201 whichever one it is.
// The answer that is used carries the event rows of the write, and they are sent from here, behind the answer.
const BACKOFF: Backoff = { base_ms: P.LIMITS.rpc_entity_backoff_ms, max_ms: P.LIMITS.rpc_entity_backoff_max_ms, jitter: "full" };
const writeEntity = async <R>(work: () => R | Promise<R>): Promise<Option<R>> => {
  const answer = await attempted({ site: "entity", work, plan: { total_ms: P.LIMITS.rpc_entity_ms, hedge: some({ after_ms: P.LIMITS.rpc_hedge_ms }), retry: some(BACKOFF) } });
  sendEvents(getOr(map(answer, eventsOf), []));
  // The answer came from a later send that found this request's own write already made (issue #32): counted.
  (getOr(map(answer, ownReplayOf), false) ? [true] : []).forEach((own) => mark({ "write.own_replay": own }));
  return answer;
};
// A read waits for no index and is normally answered in a few milliseconds: a shorter bound, an earlier second send.
// `hedge` false (the hedge_entity_reads flag, for an issue): never sent early, and still sent again after a retryable error.
const readIssue = <R>(hedge: boolean, work: () => R | Promise<R>): Promise<Option<R>> =>
  attempted({ site: "entity", work, plan: { total_ms: P.LIMITS.rpc_entity_read_ms, hedge: hedge ? some({ after_ms: P.LIMITS.rpc_read_hedge_ms }) : none, retry: some(BACKOFF) } });
const readEntity = <R>(work: () => R | Promise<R>): Promise<Option<R>> => readIssue(true, work);

// `namespace`: what the issue's namespace is called, as the request named it ("" for a namespace, which knows its own name).
type Shown = Readonly<{ noun: Noun; namespace: string; created_status: number; write: "read" | "write"; touched: Touched; attrs: Attrs }>;

const showEntity = (c: Call, answer: Option<EntityReply>, shown: Shown): Answer =>
  match(answer, {
    none: () => unavailable("entity", shown.touched),
    some: (r) => {
      const touched = [...shown.touched, ...r.touched];
      // Version echo: a shard that answered knows the pool's version. Learn a newer one, off the request path.
      map(andThen(andThen(r.entity, (live) => live.sync.home), names.parseShard), (ref) => c.ctx.waitUntil(followPool({ ctx: c.ctx, place: c.where, pool: ref.pool, version: r.pool_version, now: c.now })));
      return match(r.entity, {
        none: () => failed(r.outcome, touched, shown.noun),
        some: (live) => {
          const etag = quoted(live.sync.revision);
          const unchanged = shown.write === "read" && sameTag(c, etag);
          const attrs: Attrs = shown.write !== "read"
            ? { ...shown.attrs, indexed: r.indexed, ...match(r.index_lag_ms, { some: (ms) => ({ index_lag_ms: ms }), none: () => ({}) }) }
            : shown.attrs;
          return unchanged
            ? { status: 304, body: none, headers: { etag }, outcome: "ok", touched, attrs }
            : jsonOk({
                status: r.created ? shown.created_status : 200,
                body: live.data.t === "issue" ? issueJson({ live, namespace: shown.namespace }) : namespaceJson(live),
                headers: { etag },
                outcome: "ok",
                touched,
                attrs,
              });
        },
      });
    },
  });

// `listed`: the write changes the issue's row (an add or a remove), so its event says whether the index had it.
const showComment = ({ answer, status, touched, listed }: Readonly<{ answer: Option<CommentReply>; status: number; touched: Touched; listed: boolean }>): Answer =>
  match(answer, {
    none: () => unavailable("entity", touched),
    some: (r) =>
      r.outcome === "ok"
        ? ((attrs: Attrs): Answer =>
            match(r.comment, {
              some: (comment) => jsonOk({ status, body: commentJson(comment), headers: {}, outcome: "ok", touched: [...touched, ...r.touched], attrs }),
              none: (): Answer => ({ status: 204, body: none, headers: {}, outcome: "ok", touched: [...touched, ...r.touched], attrs }),
            }))(listed ? { indexed: r.indexed } : {})
        : failed(r.outcome, [...touched, ...r.touched], "comment"),
  });

// ---- request bodies ----------------------------------------------------------------------------------------

// The body as JSON, and a short hash of its bytes: a retry is the same key with the same bytes.
type Sent = Readonly<{ json: Option<unknown>; hash: string; empty: boolean }>;
// What became of reading the body. `too_large`: it passed LIMITS.body_bytes, declared or while being read.
// `unread`: the service gave up on it (the upload was too slow, or it broke off).
type Received = Readonly<{ t: "read"; sent: Sent }> | Readonly<{ t: "too_large" }> | Readonly<{ t: "unread" }>;
// The body's bytes, read piece by piece and given up on past the cap: a body is never held whole before its
// size is known. A declared Content-Length above the cap is refused without reading anything.
const declared = (request: Request): number => getOr(andThen(option(request.headers.get("content-length")), intOf), 0);
const gather = async (reader: ReadableStreamDefaultReader<Uint8Array>, held: readonly Uint8Array[], size: number): Promise<Result<ArrayBuffer, "too_large">> => {
  const next = await reader.read();
  return next.done
    ? ok(await new Blob([...held]).arrayBuffer())
    : size + next.value.byteLength > P.LIMITS.body_bytes
      ? reader.cancel().then(() => err("too_large" as const))
      : gather(reader, [...held, next.value], size + next.value.byteLength);
};
const capped = (request: Request): Promise<Result<ArrayBuffer, "too_large">> =>
  declared(request) > P.LIMITS.body_bytes
    ? Promise.resolve(err("too_large" as const))
    : match(option(request.body), { none: () => Promise.resolve(ok(new ArrayBuffer(0))), some: (body: ReadableStream<Uint8Array>) => gather(body.getReader(), [], 0) });
// The body as sent: strict UTF-8, strict JSON, sound text. Anything else reads as no JSON at all, and the
// request is refused. `hash` identifies the request for Idempotency-Key replays: it is taken over the
// canonical form of the decoded JSON, so key order and spacing do not make a retry look like a new request.
// No bytes at all (the body was not read): no JSON, and not empty either.
const sentOf = async (bytes: Option<ArrayBuffer>): Promise<Sent> => {
  const text = andThen(bytes, utf8);
  const parsed = andThen(andThen(text, json), (u) => (shallow(u) && soundText(u) ? some(u) : none));
  return { json: parsed, hash: (await sha256Hex(getOr(map(parsed, canonical), getOr(text, "")))).slice(0, 16), empty: getOr(map(bytes, (b) => b.byteLength === 0), false) };
};
const receive = async (request: Request): Promise<Received> => {
  const got = await bounded(capped(request), P.LIMITS.body_ms);
  return got.t === "none" ? { t: "unread" } : got.value.t === "err" ? { t: "too_large" } : { t: "read", sent: await sentOf(some(got.value.value)) };
};
const readBody = (c: Call): Sent => c.sent;
// An endpoint that takes no body refuses one: nothing sent is dropped unread.
const noBody = (request: Request, sent: Sent): Result<true, Refusal> =>
  declared(request) <= 0 && sent.empty
    ? ok(true)
    : err({ reason: "unexpected body", message: "this endpoint takes no body" });

// ---- the request contract (see entry/check.ts) ---------------------------------------------------------
// Every body and query string is declared here. Nothing outside these declarations is read, and anything
// outside them is refused by name.

const invalid = (r: Refusal, touched: Touched = []): Answer =>
  jsonOk({ status: 400, body: errorJson("invalid_request", r.message), headers: {}, outcome: "400", touched, attrs: { "error.code": "invalid_request", "error.message": r.reason } });

const both = <A, B>(a: Result<A, Refusal>, b: Result<B, Refusal>): Result<readonly [A, B], Refusal> =>
  a.t === "err" ? a : b.t === "err" ? b : ok([a.value, b.value] as const);

const createSpec = fields({
  title: required(str, RULE.title, titleOk),
  body: optional(str, RULE.body, bodyOk),
  labels: optional(array(str), RULE.labels, labelsOk),
  assignee: orNull(str, `${RULE.person}, or null`, person),
  creator: optional(str, RULE.person, person),
});
const patchSpec = fields({
  title: optional(str, RULE.title, titleOk),
  body: optional(str, RULE.body, bodyOk),
  state: optional(oneOf(["open", "closed"]), RULE.state),
  labels: optional(array(str), RULE.labels, labelsOk),
  assignee: clearable(str, `${RULE.person}, or null to clear it`, person),
});
const commentSpec = fields({
  body: required(str, RULE.comment, commentOk),
  author: optional(str, RULE.person, person),
});
const commentEditSpec = fields({ body: required(str, RULE.comment, commentOk) });
const namespacePatchSpec = fields({
  archived: optional(bool, "must be true or false"),
});
const MAX_TTL_S = 90 * 86_400;
const mintSpec = fields({
  account_id: optional(str, "must be an account ID"),
  scope: required(str, 'must be "*", "{namespace}" or "{namespace}/{key}", in lower case'),
  actions: required(array(oneOf(T.ACTIONS)), `must be a non-empty list drawn from ${T.ACTIONS.join(", ")}, each at most once`, (a) => a.length > 0 && new Set(a).size === a.length),
  ttl_seconds: required(int, "must be a whole number of seconds from 1 to 7,776,000 (90 days)", (n) => n >= 1 && n <= MAX_TTL_S),
  jurisdiction: optional(oneOf(T.JURISDICTIONS), `must be one of ${T.JURISDICTIONS.join(", ")}`),
  location_hint: optional(oneOf(T.LOCATIONS), `must be one of ${T.LOCATIONS.join(", ")}`),
});
const revokeSpec = fields({
  token_id: optional(str, "must be a token id: a UUID as returned when the token was minted", (t) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)),
  // A timestamp, never a number: seconds and milliseconds cannot be told apart, and a wrong guess revokes the
  // wrong tokens. Not the future: a time ahead of now would also revoke tokens not yet minted.
  before: optional(str, "must be an ISO 8601 timestamp such as 2026-12-05T18:00:00.000Z, no later than now", (t) => isIsoTime(t) && Date.parse(t) >= 0 && Date.parse(t) <= Date.now() + 60_000),
});
const commentQuery = params({
  after: optional(intText, "must be a whole number, 0 or more", (n) => n >= 0),
  per_page: optional(intText, "must be a whole number from 1 to 100", (n) => n >= 1 && n <= 100),
});
const listCommon = (states: readonly string[]) => ({
  state: optional(oneOf(states), `must be one of ${states.join(", ")}`),
  creator: optional(str, RULE.person, person),
  since: optional(str, "must be an ISO 8601 timestamp such as 2026-12-05T18:00:00Z", isIsoTime),
  sort: optional(oneOf(["created", "updated"]), 'must be "created" or "updated"'),
  direction: optional(oneOf(["asc", "desc"]), 'must be "asc" or "desc"'),
  per_page: optional(intText, "must be a whole number from 1 to 100", (n) => n >= 1 && n <= 100),
  after: optional(str, "must be the cursor from a Link header", (a) => a.length <= 512),
});
const issueListQuery = params({
  ...listCommon(["open", "closed", "all"]),
  labels: optional(str, `must be one label of 1 to ${LIMIT.label} characters`, sized(1, LIMIT.label)),
  assignee: optional(str, RULE.person, person),
});
// Namespaces have no labels and no assignee, so their list does not take those parameters.
const namespaceListQuery = params(listCommon(["active", "archived", "all"]));
const listQuery = (kind: "issues" | "namespaces", query: URLSearchParams) => {
  const namespace = namespaceListQuery(query);
  return kind === "issues" ? issueListQuery(query) : namespace.t === "ok" ? ok({ ...namespace.value, labels: none, assignee: none }) : namespace;
};
const noQuery = params({});

// The Idempotency-Key header: required on creates, optional elsewhere, 1 to 128 characters when present.
const idemKey = (request: Request, needed: boolean): Result<Option<string>, Refusal> => {
  const h = option(request.headers.get("idempotency-key"));
  const fitsKey = getOr(map(h, (k) => k.length >= 1 && k.length <= LIMIT.idempotency_key), true);
  return h.t === "none" && needed
    ? err({ reason: "Idempotency-Key missing", message: "a create needs an Idempotency-Key header (1 to 128 characters)" })
    : fitsKey
      ? ok(h)
      : err({ reason: "Idempotency-Key length", message: "the Idempotency-Key header must be 1 to 128 characters" });
};

// A request id makes a retried write a replay: the client's Idempotency-Key, or a fresh one.
const opOf = (c: Call): string => c.op;

// POST creates under a generated v4 UUID. It is derived from the Idempotency-Key, so a retried POST
// addresses the same issue instead of creating a second one.
const derivedUuid = async (seed: string): Promise<string> => {
  const h = await sha256Hex(seed);
  const variant = "89ab".charAt(Number.parseInt(h.slice(16, 17), 16) % 4);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

// The key of an issue created by POST: a function of the account, the namespace as the URL names it and the
// Idempotency-Key, so that a flag aimed at the issue can be decided before the namespace's record is read.
const generatedKey = (account_id: AccountId, namespace: Namespace, idempotency_key: string): Promise<string> => derivedUuid(`${account_id}/${namespace}/${idempotency_key}`);

// Issue writes need the namespace to exist and not be archived, as far as the cached record knows
// (stated bound: archiving stops issue writes within about 30 seconds).
// Open: the write goes to the issue, which is told whether the namespace is archived. The issue refuses a
// new write there, and still answers the replay of one that already happened.
type Gate = Readonly<{ t: "open"; archived: boolean; touched: Touched }> | Readonly<{ t: "shut"; answer: Answer }>;
const gate = async (c: Call, namespace: Namespace): Promise<Gate> => {
  const record = await readNamespace({ ctx: c.ctx, place: c.home, account_id: c.account_id, namespace, now: c.now });
  // What this request believed about the namespace, where the belief came from and how old it was.
  // Without it, a write accepted after an archive cannot be told from a write accepted before it.
  annotate("gate", { "gate.namespace": record.value.status, "gate.source": record.source, "gate.age_ms": record.age_ms });
  switch (record.value.status) {
    case "active":
      return { t: "open", archived: false, touched: record.touched };
    case "missing":
      return { t: "shut", answer: failed("not_found", record.touched, "namespace") };
    case "archived":
      return { t: "open", archived: true, touched: record.touched };
    case "unknown":
      return { t: "shut", answer: unavailable("namespace_record", record.touched) };
  }
};

// ---- issues ------------------------------------------------------------------------------------------

const createIssue = async (c: Call, space: Space, given: Option<Readonly<{ key: Key; display_key: string }>>): Promise<Answer> => {
  const sent = readBody(c);
  const input = both(both(noQuery(c.url.searchParams), idemKey(c.request, true)), createSpec(sent.json));
  const gated: Gate = input.t === "ok" ? await gate(c, space.name) : { t: "shut", answer: invalid(input.error) };
  const idem = input.t === "ok" ? input.value[0][1] : none;
  const body = input.t === "ok" ? some(input.value[1]) : none;
  const generated = given.t === "none" && idem.t === "some" ? await generatedKey(c.account_id, space.name, idem.value) : "";
  const target = given.t === "some" ? given : map(names.key(generated), (key) => ({ key, display_key: generated }));
  return gated.t === "shut" || idem.t === "none" || body.t === "none" || target.t === "none"
    ? gated.t === "shut"
      ? gated.answer
      : refuse({ status: 400, code: "invalid_request", message: "invalid create", touched: [] })
    : (async () => {
        const placed = await place(c, names.issuePool(space.id));
        const flags = (await c.flags).decisions;
        const answer = await writeEntity(() =>
          issueStub(c, space, target.value.key).create({
            account_id: c.account_id,
            namespace_id: space.id,
            namespace: space.name,
            key: target.value.key,
            display_key: target.value.display_key,
            create_token: idem.value,
            request_id: c.request_id,
            hash: sent.hash,
            creator: getOr(body.value.creator, c.token_id),
            title: body.value.title,
            body: getOr(body.value.body, ""),
            labels: getOr(body.value.labels, []),
            assignee: body.value.assignee,
            shards: placed.shards,
            archived: gated.archived,
            await_index: flags.index_await_put,
            faults: carried(),
          }),
        );
        return showEntity(c, answer, { noun: "issue", namespace: space.name, created_status: 201, write: "write", touched: [...gated.touched, ...placed.touched], attrs: placed.attrs });
      })();
};

// If-Match carries the revision the client last saw: "3", W/"3" or 3. `*` means "whatever it is now".
const ifMatch = (c: Call): Result<Option<number>, Refusal> => {
  const h = getOr(map(header(c, "if-match"), (x) => x.trim()), "*");
  const digits = strong(h).replaceAll('"', "").trim();
  const revision = /^[0-9]+$/.test(digits) ? intOf(digits) : none;
  return h === "*"
    ? ok(none)
    : revision.t === "some"
      ? ok(revision)
      : err({ reason: "If-Match is not a revision", message: 'the If-Match header must be a revision such as "3", or *' });
};

const patchIssue = async (c: Call, space: Space, key: Key): Promise<Answer> => {
  const sent = readBody(c);
  const read = both(both(noQuery(c.url.searchParams), idemKey(c.request, false)), both(patchSpec(sent.json), ifMatch(c)));
  const empty = read.t === "ok" && Object.values(read.value[1][0]).every((f) => f.t === "none");
  const input: typeof read = empty
    ? err({ reason: "no fields", message: "give at least one field to change: title, body, state, labels, assignee" })
    : read;
  const gated: Gate = input.t === "ok" ? await gate(c, space.name) : { t: "shut", answer: invalid(input.error) };
  return gated.t === "shut"
    ? gated.answer
    : input.t === "err"
      ? invalid(input.error)
      : (async () => {
        const [body, if_revision] = input.value[1];
        const change: IssueChange = { t: "issue", ...body };
        const placed = await place(c, names.issuePool(space.id));
        const flags = (await c.flags).decisions;
        const answer = await writeEntity(() => issueStub(c, space, key).patch({ op: opOf(c), hash: sent.hash, if_revision, change, shards: placed.shards, archived: gated.archived, await_index: flags.index_await_put, faults: carried() }));
        return showEntity(c, answer, { noun: "issue", namespace: space.name, created_status: 200, write: "write", touched: [...gated.touched, ...placed.touched], attrs: placed.attrs });
      })();
};

// Comment writes follow the namespace's gate like every other issue write: none in an archived namespace.
const addComment = async (c: Call, space: Space, key: Key): Promise<Answer> => {
  const sent = readBody(c);
  const input = both(both(noQuery(c.url.searchParams), idemKey(c.request, false)), commentSpec(sent.json));
  const gated: Gate = input.t === "ok" ? await gate(c, space.name) : { t: "shut", answer: invalid(input.error) };
  return gated.t === "shut"
    ? gated.answer
    : input.t === "err"
      ? invalid(input.error)
      : (async () => {
        const body = input.value[1];
        const flags = (await c.flags).decisions;
        const answer = await writeEntity(() => Promise.resolve(issueStub(c, space, key).addComment({ op: opOf(c), request_id: c.request_id, hash: sent.hash, author: getOr(body.author, c.token_id), body: body.body, archived: gated.archived, await_index: flags.index_await_put, faults: carried() })));
        // A replay returns the comment that already exists: 200, not 201. (This request's own second send is not one.)
        const replayed = getOr(map(answer, (a) => a.replayed), false);
        return showComment({ answer, status: replayed ? 200 : 201, touched: gated.touched, listed: !replayed });
      })();
};

const editComment = async ({ call: c, space, key, seq }: Readonly<{ call: Call; space: Space; key: Key; seq: number }>): Promise<Answer> => {
  const sent = readBody(c);
  const input = both(both(noQuery(c.url.searchParams), idemKey(c.request, false)), commentEditSpec(sent.json));
  const gated: Gate = input.t === "ok" ? await gate(c, space.name) : { t: "shut", answer: invalid(input.error) };
  return gated.t === "shut"
    ? gated.answer
    : input.t === "err"
      ? invalid(input.error)
      : showComment({
          answer: await writeEntity(() => Promise.resolve(issueStub(c, space, key).editComment({ op: opOf(c), seq, body: input.value[1].body, archived: gated.archived }))),
          status: 200,
          touched: gated.touched,
          listed: false,
        });
};

const removeComment = async ({ call: c, space, key, seq }: Readonly<{ call: Call; space: Space; key: Key; seq: number }>): Promise<Answer> => {
  const input = both(both(noQuery(c.url.searchParams), idemKey(c.request, false)), noBody(c.request, c.sent));
  const gated: Gate = input.t === "ok" ? await gate(c, space.name) : { t: "shut", answer: invalid(input.error) };
  const await_index = gated.t === "open" && (await c.flags).decisions.index_await_put;
  return gated.t === "shut"
    ? gated.answer
    : showComment({ answer: await writeEntity(() => Promise.resolve(issueStub(c, space, key).removeComment({ op: opOf(c), seq, archived: gated.archived, await_index, faults: carried() }))), status: 204, touched: gated.touched, listed: true });
};

// Comments page by sequence number. The issue cuts the page (by count, and by bytes of body text: see
// LIMITS.comment_page_bytes) and says whether more follow, so `Link: rel="next"` appears exactly when there
// is a next page.
const listComments = async (c: Call, space: Space, key: Key): Promise<Answer> => {
  const q = commentQuery(c.url.searchParams);
  return q.t === "err"
    ? invalid(q.error)
    : (async () => {
        const limit = getOr(q.value.per_page, 30);
        const flags = (await c.flags).decisions;
        const answer = await readIssue(flags.hedge_entity_reads, () => Promise.resolve(issueStub(c, space, key).listComments({ after: getOr(q.value.after, 0), limit })));
        return match(answer, {
          none: () => unavailable("entity", []),
          some: (r) => {
            const next = new URL(c.url);
            next.searchParams.set("after", String(getOr(map(last(r.comments), (x) => x.seq), 0)));
            const link: Headers_ = r.more ? { link: `<${next.toString()}>; rel="next"` } : {};
            return r.outcome === "ok" ? jsonOk({ status: 200, body: { items: r.comments.map(commentJson) }, headers: link, outcome: "ok", touched: r.touched, attrs: {} }) : failed(r.outcome, r.touched, "issue");
          },
        });
      })();
};

// ---- lists -------------------------------------------------------------------------------------------

// The canonical list URL. It is the whole cache key, so every parameter has exactly one spelling.
// `filter` names the query without its page (pool, order, filters): a cursor is valid only for the filter that
// produced it. `page` names the exact request: the ETag carries it, so an ETag from one query never matches another.
type Listing = Readonly<{ path: string; filter: string; page: string }>;
const listing = async ({ call: c, pool, kind, default_state, max_age, of }: Readonly<{ call: Call; pool: string; kind: "issues" | "namespaces"; default_state: string; max_age: number; of: Option<Namespace> }>): Promise<Result<Listing, Refusal>> => {
  const q = listQuery(kind, c.url.searchParams);
  return q.t === "err"
    ? q
    : (async (): Promise<Result<Listing, Refusal>> => {
        const v = q.value;
        const state = getOr(v.state, default_state);
        const order = getOr(v.sort, "created");
        const dir = getOr(v.direction, "desc");
        const since = map(v.since, (t) => String(Date.parse(t)));
        const asked: readonly (readonly [string, Option<string>])[] = [
          ["pool", some(pool)],
          // What the issues' namespace is called: every item says it, and the pool's name is only its ID.
          ["namespace", of],
          ["sort", some(order)],
          ["direction", some(dir)],
          ["state", state === "all" ? none : some(state)],
          ["labels", v.labels],
          ["assignee", v.assignee],
          ["creator", v.creator],
          ["since", since],
        ];
        const filter = (await sha256Hex(named(asked))).slice(0, 8);
        // A cursor is `<filter>.<position>`: refused when it came from another query.
        const cursor = map(v.after, (a) => a.split("."));
        const position = andThen(cursor, (p) => (p.length === 2 && p[0] === filter ? option(p[1]) : none));
        const per_page = String(getOr(v.per_page, 30));
        const paged: typeof asked = [...asked, ["per_page", some(per_page)], ["after", position]];
        const page = (await sha256Hex(named(paged))).slice(0, 8);
        return v.after.t === "some" && getOr(map(position, (x) => decodeCursor(x).t === "none"), true)
          ? err({ reason: "cursor from another query", message: "`after` must be the cursor from the Link header of this same query" })
          : ok({ path: `/list?${named([...paged, ["max_age", some(String(max_age))], ["jurisdiction", some(c.where.jurisdiction)], ["location_hint", some(c.where.location_hint)]])}`, filter, page });
      })();
};

const CACHED = ["HIT", "STALE", "UPDATING"];

// How long a list may be served from cache is the service's own rule, applied by the list route (see
// `cacheControl` in entry/list.ts): the gateway asks for 0 more. The exception is a namespace whose state
// cannot be read (the cached record the write gate uses is unreachable and nothing recent is held). Its list
// is still served, but the gateway asks for list_max_age_degraded_s (60 s):
//   - a failed config read says part of the system is unhealthy, and at 0 every list request revalidates,
//     which is a fan-out to every shard. Stretching the lifetime sheds that load exactly when it hurts;
//   - the two mistakes are not equal: too long costs staleness inside a stated bound, too short adds load
//     to a system that is already failing;
//   - a client that needs its own write still gets it: a GET of the issue is never served from this cache.
// Lists of namespaces have no namespace record to read and ask for 0.
const list = async ({ call: c, pool, kind, default_state, of }: Readonly<{ call: Call; pool: string; kind: "issues" | "namespaces"; default_state: string; of: Option<Namespace> }>): Promise<Answer> => {
  const view = of.t === "some" ? some(await readNamespace({ ctx: c.ctx, place: c.home, account_id: c.account_id, namespace: of.value, now: c.now })) : none;
  const degraded = getOr(map(view, (v) => v.value.status === "unknown"), false);
  const max_age = degraded ? P.LIMITS.list_max_age_degraded_s : 0;
  const missing = getOr(map(view, (v) => v.value.status === "missing"), false);
  const made = await listing({ call: c, pool, kind, default_state, max_age, of });
  // Called through ctx.exports with no Authorization header, so Workers Cache can serve and coalesce it.
  const res = made.t === "ok" && !missing ? await cachedFetch({ site: "list", read: "list", place: c.where, work: () => c.ctx.exports.ListEntry.fetch(new Request(`https://list.internal${made.value.path}`)), bound_ms: P.LIMITS.rpc_list_ms }) : none;
  return made.t === "err"
    ? invalid(made.error)
    : missing
      ? failed("not_found", getOr(map(view, (v) => v.touched), []), "namespace")
      : res.t === "none"
        ? unavailable("list", [])
        : (() => {
            const h = (name: string): string => getOr(option(res.value.response.headers.get(name)), "");
            const cache = h("cf-cache-status");
            const touched = CACHED.includes(cache) ? [] : getOr(andThen(json(h("x-touched")), touchedOf), []);
            const stats = getOr(andThen(json(h("x-list")), object({ k: int, pool_version: int })), { k: 0, pool_version: 0 });
            const attrs: Attrs = {
              "cache.status": cache === "" ? "NONE" : cache,
              "pool.k": stats.k,
              "pool.version": stats.pool_version,
              "list.max_age": max_age,
              "list.degraded": degraded,
            };
            const next = new URL(c.url);
            next.searchParams.set("after", `${made.value.filter}.${h("x-next")}`);
            // The index's state, then the exact query: equal ETags mean equal bodies.
            const etag = `"${strong(h("etag")).replaceAll('"', "")}.${made.value.page}"`;
            return res.value.response.status !== 200
              ? ((refused: Answer): Answer => ({ ...refused, attrs: { ...refused.attrs, ...attrs } }))(unavailable("list", touched))
              : sameTag(c, etag)
                ? { status: 304, body: none, headers: { etag }, outcome: "ok", touched, attrs }
                : {
                    status: 200,
                    body: some(res.value.text),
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

// ---- export ------------------------------------------------------------------------------------------
// Everything the account owns, a page at a time (entry/export.ts walks it; README "Export"). Pages are the
// same `{ items }` with `Link: rel="next"` as every list, so a client pages it with the code it has. The walk
// reads the objects themselves and is never cached. A page may hold fewer items than `per_page`, or none: the
// export is over when a page carries no Link.
const exportQuery = params({
  per_page: optional(intText, "must be a whole number from 1 to 100", (n) => n >= 1 && n <= 100),
  after: optional(str, "must be the cursor from the Link header of the page before", (a) => a.length <= 1024 && decodeWalk(a).t === "some"),
});
const exportAccount = async (c: Call): Promise<Answer> => {
  const q = exportQuery(c.url.searchParams);
  return q.t === "err"
    ? invalid(q.error)
    : (async (): Promise<Answer> => {
        const { page, ended } = await exportPage({ ctx: c.ctx, account_id: c.account_id, home: c.home, walk: getOr(andThen(q.value.after, decodeWalk), START), per_page: getOr(q.value.per_page, 100), now: Date.now() });
        // What the page held and why it ended: on the request's wide event, beside what it touched and cost.
        const attrs: Attrs = { "export.items": page.items.length, "export.bytes": page.bytes, "export.namespaces": page.namespaces, "export.issues": page.issues, "export.comments": page.comments, "export.skipped": page.skipped, "export.segments": page.segments, "export.ended": ended, "export.phase": page.walk.t };
        const next = new URL(c.url);
        next.searchParams.set("after", encodeWalk(page.walk));
        const unread = unavailable("export", page.touched);
        // A read that was not answered ends the page where it stands. With nothing gathered that is a 503;
        // with something, the page is given and its cursor points at what was not read.
        return ended === "unanswered" && page.items.length === 0
          ? { ...unread, attrs: { ...unread.attrs, ...attrs } }
          : { status: 200, body: some(`{"items":[${page.items.join(",")}]}`), headers: { "content-type": "application/json", ...(page.walk.t === "done" ? {} : { link: `<${next.toString()}>; rel="next"` }) }, outcome: "ok", touched: page.touched, attrs };
      })();
};

// ---- namespaces --------------------------------------------------------------------------------------

const namespaceCreateSpec = fields({
  jurisdiction: optional(oneOf(T.JURISDICTIONS), `must be one of ${T.JURISDICTIONS.join(", ")}`),
  location_hint: optional(oneOf(T.LOCATIONS), `must be one of ${T.LOCATIONS.join(", ")}`),
});
// A write to a namespace answered with the namespace as it is now: this isolate's copy of its record.
type At = Readonly<{ home: T.Place; account_id: AccountId; now: number }>;
const noteWritten = (at: At, namespace: Namespace, live: Live): void =>
  (live.data.t === "namespace" ? [live.data] : []).forEach((data) =>
    noteNamespace({ place: at.home, account_id: at.account_id, namespace, view: { status: data.archived ? "archived" : "active", namespace_id: names.namespaceId(live.identity.namespace_id), place: data.place, revision: live.sync.revision }, now: at.now }),
  );
// A create may carry a body saying where the namespace's issues will live. No body: where the account lives.
const createNamespace = async (c: Call, namespace: Namespace, display_name: string): Promise<Answer> => {
  const sent = readBody(c);
  const spec = sent.empty ? namespaceCreateSpec(some({})) : namespaceCreateSpec(sent.json);
  const input = both(both(noQuery(c.url.searchParams), spec), idemKey(c.request, true));
  const idem = input.t === "ok" ? input.value[1] : none;
  const chosen: T.Place = input.t === "ok" ? { jurisdiction: getOr(input.value[0][1].jurisdiction, c.home.jurisdiction), location_hint: getOr(input.value[0][1].location_hint, c.home.location_hint) } : c.home;
  return input.t === "err" || idem.t === "none"
    ? invalid(input.t === "err" ? input.error : { reason: "Idempotency-Key missing", message: "a create needs an Idempotency-Key header (1 to 128 characters)" })
    : (async () => {
        const placed = await place(c, names.namespacePool(c.account_id));
        const answer = await writeEntity(() => namespaceStub(c, namespace).create({ account_id: c.account_id, namespace, display_name, create_token: idem.value, request_id: c.request_id, hash: sent.hash, creator: c.token_id, place: chosen, shards: placed.shards }));
        // The gateway that created it knows it exists; other isolates learn within the not-found TTL.
        // A replayed create answers with the namespace as it is now, which may be archived: note what it says.
        map(
          andThen(answer, (r) => r.entity),
          (live) => noteWritten(c, namespace, live),
        );
        // No purge here: purges are scarce (5 a minute, see config.ts) and a cached "missing" lasts 5 s at most (and 5 s more in an isolate's memo).
        return showEntity(c, answer, { noun: "namespace", namespace: "", created_status: 201, write: "write", touched: placed.touched, attrs: placed.attrs });
      })();
};

const patchNamespace = async (c: Call, namespace: Namespace): Promise<Answer> => {
  const sent = readBody(c);
  const read = both(both(noQuery(c.url.searchParams), idemKey(c.request, false)), both(namespacePatchSpec(sent.json), ifMatch(c)));
  const empty = read.t === "ok" && Object.values(read.value[1][0]).every((f) => f.t === "none");
  const input: typeof read = empty ? err({ reason: "no fields", message: "give the field to change: archived" }) : read;
  return input.t === "err"
    ? invalid(input.error)
    : (async () => {
        const [body, if_revision] = input.value[1];
        const placed = await place(c, names.namespacePool(c.account_id));
        const answer = await writeEntity(() => namespaceStub(c, namespace).patch({ op: opOf(c), hash: sent.hash, if_revision, archived: body.archived, shards: placed.shards }));
        map(
          andThen(answer, (r) => r.entity),
          (live) => noteWritten(c, namespace, live),
        );
        await (answer.t === "some" ? forget(c.ctx, namespaceTag(c.account_id, namespace)) : Promise.resolve());
        return showEntity(c, answer, { noun: "namespace", namespace: "", created_status: 200, write: "write", touched: placed.touched, attrs: placed.attrs });
      })();
};

// ---- tokens ------------------------------------------------------------------------------------------

// A token says where its account lives, when that was set.
const placeJson = (c: T.Place): Readonly<Record<string, string>> => ({
  ...(c.jurisdiction === "" ? {} : { jurisdiction: c.jurisdiction }),
  ...(c.location_hint === "" ? {} : { location_hint: c.location_hint }),
});

// The account's own object: what it is called, its revocations, and the record of its mints.
const accountStub = ({ ctx, home, account_id }: Readonly<{ ctx: Ctx; home: T.Place; account_id: AccountId }>) =>
  stubOf({ namespace: ctx.exports.AccountDO, place: home, name: names.accountName(account_id), bound_ms: P.LIMITS.rpc_config_source_ms });

// Authority is judged here, on the decoded request: a token may mint within its own scope, whatever that scope
// is. Every mint, an operator's included, is recorded in the account's object (README "Listing tokens").
//
// The order is draft, sign, record, answer. A token can be used from the moment its holder has it, and the
// holder has it only from this answer, so the answer waits for the record:
//   - signing fails (no key): 503, and nothing was written.
//   - the record fails, or is not answered within its bound: 503, and the signed token is dropped unseen. The
//     row may have landed all the same (a write that finished after the bound): then the list shows a token
//     nobody holds, which grants nothing and leaves the list when it expires. The other way round, a token
//     handed out and not listed, cannot happen: there is no answer without the record.
//   - the client sends the request again: a new token, with a new id. The runtime's own retries of the record
//     carry the same id and issue time, and the object ignores the row it already holds.
// Signing comes first because it is the one step that can fail here without a call: it costs nothing to sign a
// token that is then dropped, and a failure then writes nothing.
const mintToken = async ({ ctx, env, request, principal, now, sent }: Readonly<{ ctx: Ctx; env: Cloudflare.Env; request: Request; principal: Principal; now: number; sent: Sent }>): Promise<Answer> => {
  const body = both(noQuery(new URL(request.url).searchParams), mintSpec(sent.json));
  const minter: T.Minter = principal.t === "magic" ? { t: "magic" } : { t: "token", claims: principal.claims };
  const lacking = body.t === "ok" && principal.t === "magic" && body.value[1].account_id.t === "none";
  const minted =
    body.t === "ok" && !lacking
      ? some(T.mint(minter, { ...body.value[1], actions: body.value[1].actions }, { now, token_id: crypto.randomUUID() }))
      : none;
  const token = minted.t === "some" && minted.value.t === "ok" ? await sign(env, KID, minted.value.value) : none;
  const drafted = token.t === "some" && minted.t === "some" && minted.value.t === "ok" ? some(minted.value.value) : none;
  const recorded = await match(
    andThen(drafted, (claims) => map(names.accountId(claims.account_id), (account_id) => ({ claims, account_id }))),
    {
      none: () => Promise.resolve(none),
      some: ({ claims, account_id }) =>
        call("config.source", () => accountStub({ ctx, home: { jurisdiction: claims.jurisdiction, location_hint: claims.location_hint }, account_id }).recordMint({ minted: T.mintedOf(claims) }), P.LIMITS.rpc_config_source_ms),
    },
  );
  return body.t === "err"
    ? invalid(body.error)
    : minted.t === "none"
      ? invalid({ reason: "account required", message: "`account_id` is required with an operator token: the ID of the account to mint for" })
      : minted.value.t === "err"
        ? minted.value.error === "invalid_account"
          ? invalid({ reason: "account malformed", message: "`account_id` must be an account ID, as returned when the account was created" })
          : minted.value.error === "invalid_scope"
            ? invalid({ reason: "scope malformed", message: '`scope` must be "*", "{namespace}" or "{namespace}/{key}", in lower case' })
            : minted.value.error === "too_deep"
              ? insufficient(`a token can be at most ${T.MAX_DEPTH} generations from an operator-minted one: mint from a token closer to the operator`)
              : insufficient("a token cannot mint more than it holds: it needs the mint action, and the new token must stay in its account, jurisdiction, location hint and scope, use only its actions, and expire no later")
        : token.t === "none"
          ? unavailable("signing_key", [])
          : recorded.t === "none"
            ? unavailable("mint_record", [])
            : recorded.value.outcome !== "ok"
              ? refuse({ status: 404, code: "not_found", message: "no such account: create it first, and mint with the jurisdiction it was created in", touched: recorded.value.touched })
            : jsonOk({
                status: 201,
                body: { token: token.value, token_id: minted.value.value.token_id, account_id: minted.value.value.account_id, ...placeJson(minted.value.value), scope: minted.value.value.scope, actions: minted.value.value.actions, issued_at: iso(minted.value.value.issued_at), expires_at: iso(minted.value.value.expires_at) },
                headers: { "cache-control": "no-store" }, // a response that carries a credential is never stored
                outcome: "ok",
                touched: recorded.value.touched,
                attrs: { "minted.id": minted.value.value.token_id, "minted.account_id": minted.value.value.account_id, "minted.scope": minted.value.value.scope },
              });
};

// GET /v1/tokens/self: the presented token's claims. Every valid token may ask, whatever its actions: by the
// time this runs the token has passed the same checks as on any other endpoint (MAC, expiry, revocation).
const showSelf = ({ url, claims, account }: Readonly<{ url: URL; claims: T.Claims; account: string }>): Answer => {
  const bare = noQuery(url.searchParams);
  return bare.t === "err" ? invalid(bare.error) : jsonOk({ status: 200, body: tokenSelfJson({ claims, account }), headers: {}, outcome: "ok", touched: [], attrs: {} });
};

// GET /v1/tokens: the account's record of its mints, a page at a time, in mint order. Each token's `revoked` is
// judged from the revocation record read in the same call, as a presented token would be judged.
const tokensQuery = params({
  per_page: optional(intText, `must be a whole number from 1 to ${P.LIMITS.token_page}`, (n) => n >= 1 && n <= P.LIMITS.token_page),
  after: optional(str, "must be the `after` of the previous page's Link header", (a) => T.decodeTokenCursor(a).t === "some"),
});
const listTokens = async (c: Call): Promise<Answer> => {
  const q = tokensQuery(c.url.searchParams);
  const answer = q.t === "ok" ? await call("config.source", () => accountStub({ ctx: c.ctx, home: c.home, account_id: c.account_id }).listTokens({ after: andThen(q.value.after, T.decodeTokenCursor), limit: getOr(q.value.per_page, 30) }), P.LIMITS.rpc_config_source_ms) : none;
  return q.t === "err"
    ? invalid(q.error)
    : match(answer, {
        none: () => unavailable("tokens", []),
        some: (r) => {
          const next = r.more ? map(last(r.tokens), (t) => {
            const url = new URL(c.url);
            url.searchParams.set("after", T.encodeTokenCursor(t));
            return url.toString();
          }) : none;
          const items = r.tokens.map((minted) => tokenRowJson({ minted, revocation: T.revocationOf({ minted, revoked_before: r.revoked_before, revoked: r.revoked }) }));
          return jsonOk({
            status: 200,
            body: { items },
            headers: getOr(map(next, (url): Headers_ => ({ link: `<${url}>; rel="next"` })), {}),
            outcome: "ok",
            touched: r.touched,
            attrs: { "tokens.listed": items.length },
          });
        },
      });
};

const revokeToken = async (c: Call): Promise<Answer> => {
  const sent = readBody(c);
  const body = both(noQuery(c.url.searchParams), revokeSpec(sent.json));
  // Exactly one form: {token_id} for one token and every token minted from it, or {before} for every token
  // whose root was issued earlier. The caller does not say when the token expires: a wrong answer would end
  // the revocation early. It is held for the longest a token can live.
  const revoke: Option<Revoke> =
    body.t === "err"
      ? none
      : ((b): Option<Revoke> =>
          b.token_id.t === "some" && b.before.t === "none"
            ? some({ t: "token", token_id: b.token_id.value.toLowerCase(), expires_at: Math.floor(c.now / 1000) + MAX_TTL_S }) // a UUID in any case is the same token
            : b.before.t === "some" && b.token_id.t === "none"
              ? some({ t: "before", before: Math.min(Date.parse(b.before.value), c.now) }) // a fast client clock revokes up to now, never ahead
              : none)(body.value[1]);
  const answer = revoke.t === "some" ? await call("config.source", () => accountStub({ ctx: c.ctx, home: c.home, account_id: c.account_id }).revoke(revoke.value), P.LIMITS.rpc_config_source_ms) : none;
  await (answer.t === "some" ? forget(c.ctx, revocationsTag(c.account_id)) : Promise.resolve());
  return body.t === "err"
    ? invalid(body.error)
    : revoke.t === "none"
      ? invalid({ reason: "revoke form", message: "give either {token_id} to revoke one token and every token minted from it, or {before} to revoke every token whose first token was issued before that time, not both" })
      : match(answer, {
          none: () => unavailable("revocations", []),
          some: (r) => {
            // Even when refused the record is the current one: note it.
            noteRevocations({ place: c.home, account_id: c.account_id, record: { name: r.name, version: r.version, revoked_before: r.revoked_before, revoked: r.revoked }, now: c.now });
            return r.full
              ? refuse({ status: 409, code: "revocation_limit", message: `this account already holds ${r.revoked.length} single-token revocations, the most it can: revoke by time with {"before": "<ISO 8601 timestamp>"}`, touched: r.touched })
              : jsonOk({ status: 200, body: { revoked_before: iso(r.revoked_before), revoked: r.revoked.length }, headers: {}, outcome: "ok", touched: r.touched, attrs: {} });
          },
        });
};

// ---- dispatch ----------------------------------------------------------------------------------------

// Everything about issues happens where the namespace lives. Find that first; the handler then runs with
// `where` set to it, so every object it reaches (issue, shard, pool record) is reached there, and with the
// namespace's ID, which is what those objects are named by. One cached read answers both.
const inNamespace = async (c: Call, namespace: Namespace, handle: (at: Call, space: Space) => Promise<Answer>): Promise<Answer> => {
  const found = await locateNamespace({ ctx: c.ctx, place: c.home, account_id: c.account_id, namespace, now: c.now });
  const id = found.value.namespace_id;
  const status = found.value.status;
  annotate("locate", { namespace_id: getOr<string>(id, ""), "locate.namespace": status, "locate.source": found.source, "locate.jurisdiction": found.value.place.jurisdiction, "locate.location_hint": found.value.place.location_hint });
  return status === "missing"
    ? failed("not_found", found.touched, "namespace")
    : id.t === "none"
      ? unavailable("namespace_record", found.touched)
      : withAuth(await handle({ ...c, where: found.value.place }, { id: id.value, name: namespace }), found.touched);
};

const serve = async (c: Call, r: Exclude<Known, OperatorRoute | Readonly<{ t: "token_mint" | "token_self" }>>): Promise<Answer> => {
  const read = (noun: Noun, namespace: string): Shown => ({ noun, namespace, created_status: 200, write: "read", touched: [], attrs: {} });
  // Reads of one thing take no parameters.
  const bare = noQuery(c.url.searchParams);
  switch (r.t) {
    case "token_revoke":
      return revokeToken(c);
    case "token_list":
      return listTokens(c);
    case "account_export":
      return exportAccount(c);
    case "namespace_list":
      return list({ call: c, pool: names.namespacePool(c.account_id), kind: "namespaces", default_state: "all", of: none });
    case "namespace_create":
      return createNamespace(c, r.namespace, r.display_name);
    case "namespace_get":
      return bare.t === "err" ? invalid(bare.error) : showEntity(c, await readEntity(() => namespaceStub(c, r.namespace).get()), read("namespace", ""));
    case "namespace_patch":
      return patchNamespace(c, r.namespace);
    case "issue_list":
      return inNamespace(c, r.namespace, (at, space) => list({ call: at, pool: names.issuePool(space.id), kind: "issues", default_state: "open", of: some(r.namespace) }));
    case "issue_post":
      return inNamespace(c, r.namespace, (at, space) => createIssue(at, space, none));
    case "issue_put":
      return inNamespace(c, r.namespace, (at, space) => createIssue(at, space, some({ key: r.key, display_key: r.display_key })));
    case "issue_get":
      return bare.t === "err" ? invalid(bare.error) : inNamespace(c, r.namespace, async (at, space) => showEntity(at, await readIssue((await at.flags).decisions.hedge_entity_reads, () => issueStub(at, space, r.key).get()), read("issue", space.name)));
    case "issue_patch":
      return inNamespace(c, r.namespace, (at, space) => patchIssue(at, space, r.key));
    case "comment_list":
      return inNamespace(c, r.namespace, (at, space) => listComments(at, space, r.key));
    case "comment_add":
      return inNamespace(c, r.namespace, (at, space) => addComment(at, space, r.key));
    case "comment_edit":
      return inNamespace(c, r.namespace, (at, space) => editComment({ call: at, space, key: r.key, seq: r.seq }));
    case "comment_remove":
      return inNamespace(c, r.namespace, (at, space) => removeComment({ call: at, space, key: r.key, seq: r.seq }));
  }
};

const withAuth = (a: Answer, touched: Touched): Answer => ({ ...a, touched: [...touched, ...a.touched] });

type Served = Readonly<{ answer: Answer; attrs: Attrs }>;
// `discarded`: the request's read was started ahead of its revocation check and its answer was thrown away
// (see `authenticated`). What that read touched, known once it has ended: the response does not wait for it.
type Handled = Served & Readonly<{ discarded: Option<Promise<Touched>> }>;

// ---- the operator's account endpoints ---------------------------------------------------------------------
//   POST /v1/accounts                                                create an account; mints for it then name its ID
//   POST /v1/accounts/{account_id}/import                            one step of an import (entry/import.ts)
//   GET  /v1/accounts/{account_id}/namespaces/{namespace}/audit      compare a namespace's index with its issues
//   GET, PUT /v1/accounts/{account_id}/flags                         its flag overrides (below)
// The last three address an existing account, which is found where it lives: ?jurisdiction=…&location_hint=…,
// as given when it was created.
type Operating = Readonly<{ ctx: Ctx; request: Request; url: URL; now: number; sent: Sent; request_id: string }>;
const placeParams = {
  jurisdiction: optional(oneOf(T.JURISDICTIONS), `must be one of ${T.JURISDICTIONS.join(", ")}`),
  location_hint: optional(oneOf(T.LOCATIONS), `must be one of ${T.LOCATIONS.join(", ")}`),
};
const placeQuery = params(placeParams);
const placeAsked = (q: Readonly<{ jurisdiction: Option<T.Jurisdiction>; location_hint: Option<T.Location> }>): T.Place => ({ jurisdiction: getOr<T.Place["jurisdiction"]>(q.jurisdiction, ""), location_hint: getOr<T.Place["location_hint"]>(q.location_hint, "") });
const NO_ACCOUNT_ID: Refusal = { reason: "account malformed", message: "the account in the path must be an account ID, as returned when the account was created" };

// The ID is made from the Idempotency-Key and the jurisdiction, so the same request sent again finds the account
// it made and no list of accounts has to be kept to know that. It is permanent. The name is a label.
const accountSpec = fields({ ...placeParams, name: required(str, `must be 1 to ${names.MAX_ACCOUNT} characters from A-Z a-z 0-9 . _ -`, (s) => names.accountLabel(s).t === "some") });
const createAccount = async ({ ctx, request, url, sent }: Operating): Promise<Answer> => {
  const input = both(both(noQuery(url.searchParams), accountSpec(sent.json)), idemKey(request, true));
  const token = getOr(input.t === "ok" ? input.value[1] : none, "");
  const home = input.t === "ok" ? placeAsked(input.value[0][1]) : T.ANYWHERE;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`account/${home.jurisdiction}/${token}`));
  const account_id = names.accountIdFrom(new Uint8Array(digest).slice(0, names.ID_BYTES));
  const answer =
    input.t === "ok" && account_id.t === "some"
      ? await call("config.source", () => accountStub({ ctx, home, account_id: account_id.value }).create({ name: input.value[0][1].name, create_token: token, hash: sent.hash }), P.LIMITS.rpc_config_source_ms)
      : none;
  return input.t === "err"
    ? invalid(input.error)
    : match(answer, {
        none: () => unavailable("account", []),
        some: (a) =>
          a.outcome === "ok"
            ? jsonOk({ status: a.created ? 201 : 200, body: { account_id: nullable(account_id), name: a.name, ...placeJson(home), created_at: iso(a.created_at) }, headers: {}, outcome: "ok", touched: a.touched, attrs: { account_id: getOr<string>(account_id, ""), account: a.name } })
            : refuse({ status: statusOf(a.outcome), code: a.outcome, message: "this Idempotency-Key already created an account with a different request body: use a new key for a new account", touched: a.touched }),
      });
};

// One step of an import. The namespace's own object is asked, never a cached copy, whether the import that
// sent this is under way there: that is what lets an issue in, and it is asked again for every step.
const importStep = async ({ ctx, url, now, sent, request_id, account_id: raw }: Operating & Readonly<{ account_id: string }>): Promise<Answer> => {
  const input = both(placeQuery(url.searchParams), stepOf(sent.json));
  const account_id = names.accountId(raw);
  return importing() === "off"
    ? refuse({ status: 403, code: "forbidden", message: "imports are off: deploy with IMPORT=on for the length of the move", touched: [] })
    : account_id.t === "none"
      ? invalid(NO_ACCOUNT_ID)
      : input.t === "err"
        ? invalid(input.error)
        : performStep({ ctx, home: placeAsked(input.value[0]), account_id: account_id.value, step: input.value[1], hash: sent.hash, now, request_id });
};
type Importing = Readonly<{ ctx: Ctx; home: T.Place; account_id: AccountId; step: Step; hash: string; now: number; request_id: string }>;
const performStep = async ({ ctx, home, account_id, step, hash, now }: Importing): Promise<Answer> => {
  const space = () => stubOf({ namespace: ctx.exports.NamespaceDO, place: home, name: names.namespaceName(account_id, step.namespace), bound_ms: P.LIMITS.rpc_entity_ms });
  const shardsOf = async (where: T.Place, pool: string): Promise<readonly string[]> => getOr(map(P.choose((await readPool({ place: where, pool, now })).value.writable, Math.random()), (shard) => [shard]), []);
  switch (step.t) {
    case "namespace":
      return imported(step, await writeEntity(() => space().importNamespace({ ...step.body, account_id, hash })));
    case "finish": {
      const shards = await shardsOf(home, names.namespacePool(account_id));
      const answer = await writeEntity(() => space().finishImport({ token: step.token, archived: step.archived, shards }));
      map(andThen(answer, (r) => r.entity), (live) => noteWritten({ home, account_id, now }, step.namespace, live));
      await (answer.t === "some" ? forget(ctx, namespaceTag(account_id, step.namespace)) : Promise.resolve());
      return imported(step, answer);
    }
    case "issue":
    case "comments": {
      const held = await readEntity(() => space().get());
      const token = step.t === "issue" ? step.body.token : step.token;
      // `none`: not asked or not answered. Otherwise the namespace, when this import has it open.
      const open = andThen(andThen(held, (r) => r.entity), (live) => (live.data.t === "namespace" && live.data.importing && live.identity.create_token === token ? map(names.namespaceId(live.identity.namespace_id), (id) => ({ id, place: live.data.t === "namespace" ? live.data.place : home })) : none));
      return held.t === "none"
        ? unavailable("entity", [])
        : open.t === "none"
          ? refuse({ status: 409, code: "conflict", message: "this import is not under way in that namespace: it was never begun there, it is finished, or something else has written to the namespace", touched: held.value.touched })
          : importIssue({ ctx, account_id, step, hash, space: open.value, shards: step.t === "issue" ? await shardsOf(open.value.place, names.issuePool(open.value.id)) : [] });
    }
  }
};
type IssueStep = Extract<Step, { t: "issue" | "comments" }>;
const importIssue = async ({ ctx, account_id, step, hash, space, shards }: Readonly<{ ctx: Ctx; account_id: AccountId; step: IssueStep; hash: string; space: Readonly<{ id: NamespaceId; place: T.Place }>; shards: readonly string[] }>): Promise<Answer> => {
  const issue = () => stubOf({ namespace: ctx.exports.IssueDO, place: space.place, name: names.issueName(space.id, step.key), bound_ms: P.LIMITS.rpc_entity_ms });
  return imported(step, await writeEntity(() => (step.t === "issue" ? issue().importIssue({ ...step.body, account_id, namespace_id: space.id, hash, shards }) : issue().importComments({ token: step.token, comments: step.comments }))));
};
// An imported change is as old as it was, usually past the horizon of an issue's own retry timer, so nothing
// but the importer sends its row again: until the index has it the step is not done, and the answer says so.
const imported = (step: Step, answer: Option<EntityReply>): Answer =>
  match(answer, {
    none: () => unavailable("entity", []),
    some: (r) =>
      r.outcome !== "ok"
        ? refuse({ status: statusOf(r.outcome), code: r.outcome, message: r.outcome === "not_found" ? "there is nothing here for this step to add to: send the step before it" : "what is here was not made by this import, or has been written to since: an import overwrites nothing", touched: r.touched })
        : !r.indexed && step.t !== "namespace"
          ? unavailable("index", r.touched)
          : jsonOk({ status: 200, body: { step: step.t, revision: nullable(map(r.entity, (live) => live.sync.revision)), ...(step.t === "namespace" || step.t === "finish" ? { finished: getOr(map(r.entity, (live) => live.data.t === "namespace" && !live.data.importing), false) } : {}) }, headers: {}, outcome: "ok", touched: r.touched, attrs: { "import.step": step.t, "import.created": r.created } }),
  });

// ---- audit ------------------------------------------------------------------------------------------
// Walks one shard of a namespace's issue pool, one page per call, and asks each row's entity whether it
// agrees with the row. An operator's, on demand: what it answers is how the service is built inside, so no
// customer's token reaches it. Off the touch ledger. The caller pages:
//   GET /v1/accounts/{account_id}/namespaces/{namespace}/audit?shard=0&after=<cursor>&limit=100   (see bin/audit.ts)
const AUDIT_PAGE = 100;

// Strict like every other query: an unknown name, a name given twice or a value outside its rule is a 400.
const auditQuery = params({
  ...placeParams,
  shard: optional(intText, "must be a whole number, 0 or more", (n) => n >= 0),
  limit: optional(intText, `must be a whole number from 1 to ${AUDIT_PAGE}`, (n) => n >= 1 && n <= AUDIT_PAGE),
  after: optional(str, "must be the `next_after` of the previous page", (a) => decodeCursor(a).t === "some"),
});
type AuditAsked = Readonly<{ shard: Option<number>; limit: Option<number>; after: Option<string> }>;

const audit = async ({ ctx, url, now, account_id: raw, namespace }: Operating & Readonly<{ account_id: string; namespace: Namespace }>): Promise<Answer> => {
  const q = auditQuery(url.searchParams);
  const account_id = names.accountId(raw);
  const found = q.t === "ok" && account_id.t === "some" ? some(await locateNamespace({ ctx, place: placeAsked(q.value), account_id: account_id.value, namespace, now })) : none;
  const id = andThen(found, (f) => f.value.namespace_id);
  return q.t === "err"
    ? invalid(q.error)
    : account_id.t === "none"
      ? invalid(NO_ACCOUNT_ID)
      : found.t === "none" || found.value.value.status === "missing"
        ? failed("not_found", [], "namespace")
        : id.t === "none"
          ? unavailable("namespace_record", [])
          : auditPage({ ctx, now, where: found.value.value.place }, id.value, q.value);
};

const auditPage = async (c: Readonly<{ ctx: Ctx; now: number; where: T.Place }>, namespace_id: NamespaceId, asked: AuditAsked): Promise<Answer> => {
  const index = getOr(asked.shard, 0);
  const limit = getOr(asked.limit, AUDIT_PAGE);
  const after = andThen(asked.after, decodeCursor);
  const pool = names.issuePool(namespace_id);
  // Shard 0 always exists and echoes the pool's version: follow it, so the walk covers shards added by growth.
  const first = await readPool({ place: c.where, pool, now: c.now });
  const probe = await call("shard.read", () => stubOf({ namespace: c.ctx.exports.IndexShard, place: c.where, name: names.shardName(pool, 0), bound_ms: P.LIMITS.rpc_shard_read_ms }).summary({ shard: names.shardName(pool, 0) }), P.LIMITS.rpc_shard_read_ms);
  const echoed = getOr(map(probe, (p) => p.pool_version), 0);
  const newer = echoed > first.value.version ? await readPoolVersion({ ctx: c.ctx, place: c.where, pool, version: echoed, now: c.now }) : none;
  const shards = getOr(map(newer, (n) => n.value), first.value).listable;
  const shard = getOr(option(shards[index]), "");
  const top =
    shard === ""
      ? none
      : await call(
          "shard.read",
          () =>
            stubOf({ namespace: c.ctx.exports.IndexShard, place: c.where, name: shard, bound_ms: P.LIMITS.rpc_shard_read_ms }).top({
              shard,
              q: { order: "created", dir: "asc", filter: noFilter, after, limit },
            }),
          P.LIMITS.rpc_shard_read_ms,
        );
  const rows = getOr(map(top, (t) => t.rows), []);
  const verdicts = await Promise.all(
    rows.map(async (row) => {
      // The row's id is its issue's key: ask that issue directly. A row that names no key is nobody's.
      const answer = await match(names.key(row.id), {
        none: () => Promise.resolve(none),
        some: (key) => readEntity(() => stubOf({ namespace: c.ctx.exports.IssueDO, place: c.where, name: names.issueName(namespace_id, key), bound_ms: P.LIMITS.rpc_entity_read_ms }).audit({ shard, revision: row.revision })),
      });
      return {
        key: row.display_id,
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
    unreachable: count("unreachable"),
    // Everything that is not ok is listed, unreachable entities included.
    mismatches: verdicts.filter((x) => x.verdict !== "ok"),
    // Where to continue: the same shard after the last row, or the next shard, or nowhere.
    next_shard: more ? index : index + 1,
    next_after: more ? getOr(map(last(rows), (row) => encodeCursor(cursorOf(row, "created"))), "") : "",
    done: !more && index + 1 >= shards.length,
  };
  return top.t === "none"
      ? shard === "" ? invalid({ reason: "no such shard", message: "`shard` is past the last shard of this namespace" }) : unavailable("shard", [])
      : { status: 200, body: some(JSON.stringify(body)), headers: { "content-type": "application/json" }, outcome: "ok", touched: [], attrs: {} };
};

// RFC 6750 section 3: a refused request says how to authenticate. 401 names the Bearer scheme (with
// error="invalid_token" when a credential was sent and not accepted); 403 says error="insufficient_scope".
const REALM = 'Bearer realm="issues"';
const challenge = (a: Answer, value: string): Answer => ({ ...a, headers: { ...a.headers, "www-authenticate": value } });
// 429: the account passed its rate limit (core/rate.ts). A 4xx, so it spends none of the SLO. Retry-After is the
// limit's whole period; nothing was read or written for the request.
const ALLOWANCE_NOUN: Readonly<Record<Allowance, string>> = { read: "reads", write: "writes", tight: "requests" };
const tooMany = ({ allowance, retry_after_s }: Readonly<{ allowance: Allowance; retry_after_s: number }>): Answer => {
  const refused = refuse({ status: 429, code: "rate_limited", message: `this account sent more ${ALLOWANCE_NOUN[allowance]} than its limit of ${RATE[allowance].limit} a minute: wait the Retry-After seconds, then send the same request again`, touched: [] });
  return { ...refused, headers: { ...refused.headers, "retry-after": String(retry_after_s) } };
};
const insufficient = (message: string): Answer => challenge(refuse({ status: 403, code: "forbidden", message, touched: [] }), `${REALM}, error="insufficient_scope"`);

type Known = Exclude<Route, { t: "invalid_name" | "invalid_seq" | "unknown" | "wrong_method" }>;
type FaultRoute = Extract<Route, { t: "faults_get" | "faults_put" | "faults_kill" }>;
type AccountRoute = Extract<Route, { t: "overrides_get" | "overrides_put" | "account_import" | "namespace_audit" }>; // about one account, named by its ID in the path
type OperatorRoute = Extract<Route, { t: "flags_get" | "flags_put" | "account_create" }> | AccountRoute | FaultRoute;
const isAccountRoute = (r: Known): r is AccountRoute => r.t === "overrides_get" || r.t === "overrides_put" || r.t === "account_import" || r.t === "namespace_audit";
const isFaultRoute = (r: Known): r is FaultRoute => r.t === "faults_get" || r.t === "faults_put" || r.t === "faults_kill";
const isOperatorRoute = (r: Known): r is OperatorRoute => r.t === "flags_get" || r.t === "flags_put" || r.t === "account_create" || isAccountRoute(r) || isFaultRoute(r);

// ---- feature flags (core/flags.ts, docs/flags.md) ---------------------------------------------------------

// Which flags an endpoint acts on: those are the ones its wide event names (`flag.<name>`).
const flagsUsed = (r: Known): readonly F.FlagName[] => {
  switch (r.t) {
    case "issue_get":
    case "comment_list":
      return ["hedge_entity_reads"];
    case "issue_post":
    case "issue_put":
    case "issue_patch":
    case "comment_add":
    case "comment_remove":
      return ["index_await_put"];
    case "token_mint":
    case "token_revoke":
    case "token_self":
    case "token_list":
    case "flags_get":
    case "flags_put":
    case "overrides_get":
    case "overrides_put":
    case "faults_get":
    case "faults_put":
    case "faults_kill":
    case "account_create":
    case "account_import":
    case "account_export":
    case "namespace_list":
    case "namespace_create":
    case "namespace_get":
    case "namespace_patch":
    case "namespace_audit":
    case "issue_list":
    case "comment_edit":
      return [];
  }
};
// What the request is about, for targeting: the account, and the namespace and issue its route names. A
// POST create names its issue through its Idempotency-Key, exactly as the create itself will.
const contextOf = async (account_id: AccountId, r: Known, request: Request): Promise<F.Context> => {
  const resource = need(r).resource;
  const idempotency_key = option(request.headers.get("idempotency-key"));
  const generated = r.t === "issue_post" && idempotency_key.t === "some" ? names.key(await generatedKey(account_id, r.namespace, idempotency_key.value)) : none;
  switch (resource.t) {
    case "account":
      return { account_id, namespace: none, issue_key: none };
    case "namespace":
      return { account_id, namespace: some(resource.namespace), issue_key: generated };
    case "issue":
      return { account_id, namespace: some(resource.namespace), issue_key: some(resource.key) };
  }
};
// Flags are decided once per request, here, from the two records as they were loaded. A record that could
// not be loaded only removes its steps (core/flags.ts `decide`): the request is served either way.
const flagged = async ({ records, context, used }: Readonly<{ records: Promise<FlagRecords>; context: Promise<F.Context>; used: readonly F.FlagName[] }>): Promise<Flagged> => {
  const [held, about] = await Promise.all([records, context]);
  const decisions = F.decideAll({ ruleset: held.ruleset.ruleset, overrides: held.account.overrides, context: about });
  const ruleset = held.ruleset.loaded;
  const overrides = held.account.loaded;
  return {
    decisions,
    attrs: {
      "flags.version": ruleset.t === "ruleset" ? ruleset.version : 0,
      "flags.source": ruleset.t === "ruleset" ? ruleset.source : "defaults",
      ...(ruleset.t === "defaults" ? { "flags.reason": ruleset.reason } : {}),
      "overrides.source": overrides.t === "overrides" ? overrides.source : "defaults",
      ...(overrides.t === "defaults" ? { "overrides.reason": overrides.reason } : {}),
      ...Object.fromEntries(used.map((name) => [`flag.${name}`, decisions[name]] as const)),
    },
    touched: [...held.ruleset.touched, ...held.account.touched],
  };
};

// ---- the operator's flag endpoints ---------------------------------------------------------------------
//   GET /v1/flags                        the global ruleset, and the registry
//   PUT /v1/flags                        replace it (If-Match: the version it replaces)
//   GET /v1/accounts/{account_id}/flags  one account's overrides
//   PUT /v1/accounts/{account_id}/flags  replace them (If-Match)
// The account's object is addressed as a mint addresses the account: ?jurisdiction=…&location_hint=…

// Every flag write is conditional. If-Match is required and carries a version: "3", W/"3" or 3.
const ifVersion = (request: Request): Result<number, Refusal> => {
  const digits = strong(getOr(option(request.headers.get("if-match")), "").trim()).replaceAll('"', "").trim();
  return getOr(
    map(/^[0-9]{1,15}$/.test(digits) ? intOf(digits) : none, (version): Result<number, Refusal> => ok(version)),
    err({ reason: "If-Match is not a version", message: 'this write needs an If-Match header carrying the version it replaces, such as "3": the ETag of a GET of the same path (0 when nothing was ever written)' }),
  );
};
const flagsBody = fields({ flags: required(anything, "must be an object keyed by flag name") });
const stale = (noun: string, touched: Touched): Answer => refuse({ status: 412, code: "precondition_failed", message: `If-Match is not the current version of ${noun}: read them again, then retry`, touched });
// One line per flag write: which record, the version it left, and what became of it.
const wrote = (record: "ruleset" | "faults" | "overrides", version: number, outcome: string): void => annotate("flags.write", { "flags.record": record, "flags.version": version, outcome });
const shownFlags = ({ version, flags, touched }: Readonly<{ version: number; flags: unknown; touched: Touched }>): Answer =>
  jsonOk({ status: 200, body: { version, flags, registry: F.registryJson() }, headers: { etag: quoted(version) }, outcome: "ok", touched, attrs: { "flags.version": version } });

const getFlags = async (ctx: Ctx, url: URL): Promise<Answer> => {
  const bare = noQuery(url.searchParams);
  const current = bare.t === "ok" ? await readRuleset(ctx) : { ruleset: none, touched: [] };
  return bare.t === "err"
    ? invalid(bare.error)
    : match(current.ruleset, { none: () => unavailable("flags", current.touched), some: (ruleset) => shownFlags({ version: ruleset.version, flags: F.knownRules(ruleset.flags), touched: current.touched }) });
};

const putFlags = async ({ ctx, request, url, now, sent }: Readonly<{ ctx: Ctx; request: Request; url: URL; now: number; sent: Sent }>): Promise<Answer> => {
  const input = both(both(noQuery(url.searchParams), flagsBody(sent.json)), ifVersion(request));
  const rules = input.t === "ok" ? F.rulesFrom(input.value[0][1].flags) : err<Refusal>({ reason: "", message: "" });
  return input.t === "err"
    ? invalid(input.error)
    : rules.t === "err"
      ? invalid(rules.error)
      : settled({ ctx, now, record: "ruleset", write: await writeRuleset({ ctx, if_version: some(input.value[1]), change: flagsChange({ flags: rules.value, now }), change_id: crypto.randomUUID() }), shown: (ruleset, touched) => shownFlags({ version: ruleset.version, flags: F.knownRules(ruleset.flags), touched }) });
};
// How a write of the ruleset is answered, whichever section it replaced (the flags, or the fault rules).
type Settling = Readonly<{ ctx: Ctx; now: number; record: "ruleset" | "faults"; write: Write; shown: (ruleset: F.Ruleset, touched: Touched) => Answer }>;
const settled = async ({ ctx, now, record, write: { written, touched }, shown }: Settling): Promise<Answer> => {
  wrote(record, written.t === "written" ? written.ruleset.version : written.t === "unavailable" || written.t === "contended" ? -1 : written.current.version, written.t);
  switch (written.t) {
    case "written":
      noteRuleset(written.ruleset, now);
      await forget(ctx, FLAGS_TAG);
      return shown(written.ruleset, touched);
    case "stale":
      return stale("the flags", touched);
    case "lost":
      return refuse({ status: 409, code: "conflict", message: "another change to the flags was written at the same time and is the one that stands: read them again", touched });
    case "contended":
      return refuse({ status: 409, code: "conflict", message: "another change to the flags was being written at the same time, and this one was not written: read them again", touched });
    case "unavailable":
      return refuse({ status: 503, code: "unavailable", message: "fewer than two of the three flag replicas confirmed: whether the change was made is not known. Send the same request again", touched });
  }
};

// ---- fault injection (core/faults.ts, docs/chaos.md) ------------------------------------------------------
// What a request is about, for aiming a fault rule at it: the account, and the namespace and issue its route
// names. Known the moment the token is (a POST create's key is derived later, and is not part of it).
const aimOf = (account_id: AccountId, r: Known): F.Context => {
  const resource = need(r).resource;
  switch (resource.t) {
    case "account":
      return { account_id, namespace: none, issue_key: none };
    case "namespace":
      return { account_id, namespace: some(resource.namespace), issue_key: none };
    case "issue":
      return { account_id, namespace: some(resource.namespace), issue_key: some(resource.key) };
  }
};
// The rules in force for this request are decided once, as soon as its account is known and before anything
// is read for it, from the rules this isolate holds (`heldFaults`: no read, no wait, and none when the record
// is not recent). What is armed then follows the request through every call it makes.
const ambient = ({ account_id, route: r, now }: Readonly<{ account_id: AccountId; route: Known; now: number }>): void => arming(C.armedFor({ rules: heldFaults(now), now, context: some(aimOf(account_id, r)) }));
// `X-Fault: <rule id>` attaches one stored rule to this one request, whatever the rule's target says. Only
// an operator token and a token of an internal account may: from anyone else the header is ignored, with no
// sign that it was read. The rule must be in the ruleset as this request loaded it, readable and unexpired;
// one that is not arms nothing, which the missing `X-Fault-Armed` on the answer shows.
const FAULT_HEADER = "x-fault";
const namedFault = async ({ request, now, loading }: Readonly<{ request: Request; now: number; loading: () => Promise<LoadedRuleset> }>): Promise<void> => {
  const id = option(request.headers.get(FAULT_HEADER));
  const held = id.t === "some" ? some(await loading()) : none;
  const rules = getOr(map(held, (h) => (h.loaded.t === "ruleset" && h.loaded.source !== "stale" ? C.rulesIn(getOr(map(h.ruleset, (ruleset) => ruleset.faults), [])) : [])), []);
  return arming(getOr(map(id, (name) => C.armedByName({ rules, now, id: name })), []));
};
const armedRules = (): string => [...new Set(armedHere().map((armed) => armed.rule))].join(",");
// On the wide event of every request a rule was armed for: `fault.armed`, the rules. (`fault.count` and
// `fault.rules` say what was then injected into this request's own calls.)
const armedAttrs = (): Attrs => (armedRules() === "" ? {} : { "fault.armed": armedRules() });
// What an answer says about the inside of the service, and only to the service's own callers (an operator token,
// or a token of a reserved internal account): the Worker version that answered, which is how a release sees that
// its version override was applied (bin/release.ts), whether a write's row was in its shard when it was answered,
// which the tools that measure the index read, and which fault rules were armed for the request.
const indexedOf = (answer: Answer): Readonly<Record<string, string>> => getOr(map(option(answer.attrs["indexed"]), (indexed): Readonly<Record<string, string>> => ({ "x-indexed": String(indexed) })), {});
const marked = (answer: Answer): Answer => ({ ...answer, headers: { ...answer.headers, "x-build": buildId(), ...indexedOf(answer), ...(armedRules() === "" ? {} : { "x-fault-armed": armedRules() }) } });

// ---- the operator's fault endpoints ----------------------------------------------------------------------
//   GET    /v1/faults    the fault rules, and whether this deploy injects at all
//   PUT    /v1/faults    replace them (If-Match: the ruleset version it replaces, the same one /v1/flags shows)
//   DELETE /v1/faults    the kill switch: clear every rule, on top of whatever is current
// None of the three is ever faulted: the X-Fault header is not read here, and an operator token has no
// account for a rule to be aimed at.
const faultsBody = fields({ faults: required(anything, "must be a list of fault rules") });
const shownFaults = (ruleset: F.Ruleset, touched: Touched): Answer =>
  jsonOk({ status: 200, body: { version: ruleset.version, faults: ruleset.faults, injection: faultInjection() }, headers: { etag: quoted(ruleset.version) }, outcome: "ok", touched, attrs: { "flags.version": ruleset.version, "faults.rules": ruleset.faults.length } });
const getFaults = async (ctx: Ctx, url: URL): Promise<Answer> => {
  const bare = noQuery(url.searchParams);
  const current = bare.t === "ok" ? await readRuleset(ctx) : { ruleset: none, touched: [] };
  return bare.t === "err" ? invalid(bare.error) : match(current.ruleset, { none: () => unavailable("flags", current.touched), some: (ruleset) => shownFaults(ruleset, current.touched) });
};
const putFaults = async ({ ctx, request, url, now, sent }: Readonly<{ ctx: Ctx; request: Request; url: URL; now: number; sent: Sent }>): Promise<Answer> => {
  const input = both(both(noQuery(url.searchParams), faultsBody(sent.json)), ifVersion(request));
  const rules = input.t === "ok" ? C.faultsFrom({ given: input.value[0][1].faults, now }) : err<Refusal>({ reason: "", message: "" });
  return input.t === "err"
    ? invalid(input.error)
    : rules.t === "err"
      ? invalid(rules.error)
      : settled({ ctx, now, record: "faults", write: await writeRuleset({ ctx, if_version: some(input.value[1]), change: faultsChange(rules.value), change_id: crypto.randomUUID() }), shown: shownFaults });
};
// Nothing about the request is checked: no query, no header and no body can make the kill switch refuse.
const killSwitch = async ({ ctx, now }: Readonly<{ ctx: Ctx; now: number }>): Promise<Answer> => {
  const killed = await killFaults(ctx);
  annotate("faults.kill", { outcome: killed.ruleset.t === "some" ? "clear" : "unavailable", "kill.tries": killed.tries, "flags.version": getOr(map(killed.ruleset, (ruleset) => ruleset.version), -1) });
  return match(killed.ruleset, {
    some: async (ruleset): Promise<Answer> => {
      noteRuleset(ruleset, now);
      await forget(ctx, FLAGS_TAG);
      return shownFaults(ruleset, killed.touched);
    },
    none: () => Promise.resolve(refuse({ status: 503, code: "unavailable", message: "fewer than two of the three flag replicas confirmed, so the rules may still stand: send the same request again. Every rule also ends at its own expires_at, and a deploy with FAULT_INJECTION=off injects nothing", touched: killed.touched })),
  });
};

const accountFlags = async ({ ctx, request, url, now, sent, account_id: raw, write }: Operating & Readonly<{ account_id: string; write: boolean }>): Promise<Answer> => {
  const query = placeQuery(url.searchParams);
  const account_id = names.accountId(raw);
  const input = write ? both(flagsBody(sent.json), ifVersion(request)) : ok([{ flags: {} }, 0] as const);
  const flags = input.t === "ok" && write ? F.overridesFrom(input.value[0].flags) : ok({});
  return query.t === "err"
    ? invalid(query.error)
    : account_id.t === "none"
      ? invalid(NO_ACCOUNT_ID)
      : input.t === "err"
        ? invalid(input.error)
        : flags.t === "err"
          ? invalid(flags.error)
          : (async (): Promise<Answer> => {
              const where = placeAsked(query.value);
              const config = () => accountStub({ ctx, home: where, account_id: account_id.value });
              const answer = await call("config.source", () => (write ? config().setFlagOverrides({ if_version: input.value[1], flags: flags.value }) : config().getFlagOverrides()), P.LIMITS.rpc_config_source_ms);
              (write ? [getOr(map(answer, (a) => ({ version: a.overrides.version, outcome: a.outcome === "ok" ? "written" : "stale" })), { version: -1, outcome: "unavailable" })] : []).forEach((w) => wrote("overrides", w.version, w.outcome));
              const changed = write && getOr(map(answer, (a) => a.outcome === "ok"), false);
              map(changed ? answer : none, (a) => noteOverrides({ place: where, account_id: account_id.value, record: a.overrides, now }));
              await (changed ? forget(ctx, overridesTag(account_id.value)) : Promise.resolve());
              return match(answer, {
                none: () => unavailable("account", []),
                some: (a) => (a.outcome === "ok" ? shownFlags({ version: a.overrides.version, flags: F.overrideFlagsJson(F.knownOverrides(a.overrides.flags)), touched: a.touched }) : stale("this account's flags", a.touched)),
              });
            })();
};

const operate = async ({ ctx, request, route: r, now, sent, request_id }: Omit<Operating, "url"> & Readonly<{ route: OperatorRoute }>): Promise<Answer> => {
  const url = new URL(request.url);
  const asked: Operating = { ctx, request, url, now, sent, request_id };
  // An operator's own request to a flag endpoint may carry a fault by name (an experiment on the replicas).
  await (isFaultRoute(r) ? Promise.resolve() : namedFault({ request, now, loading: () => loadRuleset(ctx, now) }));
  const routed = (): Promise<Answer> => {
    switch (r.t) {
      case "flags_get":
        return getFlags(ctx, url);
      case "flags_put":
        return putFlags({ ctx, request, url, now, sent });
      case "overrides_get":
        return accountFlags({ ...asked, account_id: r.account_id, write: false });
      case "overrides_put":
        return accountFlags({ ...asked, account_id: r.account_id, write: true });
      case "account_create":
        return createAccount(asked);
      case "account_import":
        return importStep({ ...asked, account_id: r.account_id });
      case "namespace_audit":
        return audit({ ...asked, account_id: r.account_id, namespace: r.namespace });
      case "faults_get":
        return getFaults(ctx, url);
      case "faults_put":
        return putFaults({ ctx, request, url, now, sent });
      case "faults_kill":
        return killSwitch({ ctx, now });
    }
  };
  return routed();
};

// ---- what a request may carry besides its fields --------------------------------------------------------
// A header an endpoint has no use for is refused by name, like an unknown field: a client that sends one
// expects it to do something. If-Match belongs to the two patches that compare a revision; If-None-Match to
// reads, and to creates (which never overwrite, so it adds nothing there). Every write takes an
// Idempotency-Key, so a client can send one on all of them: a comment edit or remove is idempotent as it is,
// so there the key is checked like any other and changes nothing.
const refusedHeaders = (r: Known): readonly string[] => {
  switch (r.t) {
    case "account_export":
      return ["If-Match", "If-None-Match", "Idempotency-Key"];
    case "namespace_list":
    case "namespace_get":
    case "issue_list":
    case "issue_get":
    case "comment_list":
      return ["If-Match", "Idempotency-Key"];
    case "account_create":
    case "namespace_create":
    case "issue_post":
    case "issue_put":
      return ["If-Match"];
    case "namespace_patch":
    case "issue_patch":
      return ["If-None-Match"];
    case "token_mint":
    case "token_revoke":
    case "token_self":
    case "token_list":
    case "flags_get":
    case "overrides_get":
    case "faults_get":
    case "namespace_audit":
    case "account_import": // a step of an import is made safe to retry by its import_id
      return ["If-Match", "If-None-Match", "Idempotency-Key"];
    // A flag write is conditional on the version it replaces, and that is also what makes it safe to retry.
    case "flags_put":
    case "overrides_put":
    case "faults_put":
      return ["If-None-Match", "Idempotency-Key"];
    // The kill switch refuses nothing.
    case "faults_kill":
      return [];
    case "comment_add":
    case "comment_edit":
    case "comment_remove":
      return ["If-Match", "If-None-Match"];
  }
};
// A create is not conditional: there is nothing yet to match. Its refusal says what to use instead.
const noHeader = (r: Known, name: string): Refusal =>
  name === "If-Match" && (r.t === "account_create" || r.t === "namespace_create" || r.t === "issue_post" || r.t === "issue_put")
    ? { reason: "If-Match on create", message: "a create takes no If-Match header: use Idempotency-Key to make it safe to retry" }
    : { reason: `${name} not taken`, message: `this endpoint takes no ${name} header` };

// Checked once the token is known to cover the request and before anything is addressed: the handler runs
// only for a request that carries nothing its endpoint does not take. A GET takes no body.
// The body is read here, once, for every endpoint, so one place answers for a body past the cap: 413, whether
// Content-Length declared it (nothing is read) or the bytes passed the cap on the way in. A body the service
// gave up reading goes on to the handler as no JSON at all, and is refused there like any other body that
// is not JSON.
const tooLarge = (): Answer => refuse({ status: 413, code: "payload_too_large", message: "the request body is at most 1 MiB (1,048,576 bytes)", touched: [] });
const admitted = async (request: Request, r: Known, run: (sent: Sent) => Promise<Answer>): Promise<Answer> => {
  const extra = find(refusedHeaders(r), (name) => request.headers.has(name));
  const carrying = (sent: Sent): Promise<Answer> => {
    const bare = request.method === "GET" ? noBody(request, sent) : ok<true>(true);
    return bare.t === "err" ? Promise.resolve(invalid(bare.error)) : run(sent);
  };
  const taken = async (received: Received): Promise<Answer> => {
    switch (received.t) {
      case "read":
        return carrying(received.sent);
      case "too_large":
        return tooLarge();
      case "unread":
        return carrying(await sentOf(none));
    }
  };
  return extra.t === "some" ? invalid(noHeader(r, extra.value)) : taken(await receive(request));
};

type Arrived = Readonly<{ ctx: Ctx; env: Cloudflare.Env; request: Request; route: Known; now: number; request_id: string }>;
// What the path says the account is, for the event of an operator's request: it may be anything at all.
const asLabel = (raw: string): string => raw.slice(0, names.MAX_ACCOUNT).replaceAll(/[^A-Za-z0-9._-]/g, "?");

const authorized = async ({ ctx, env, request, route: r, authn, now, request_id }: Arrived & Readonly<{ authn: Admitted }>): Promise<Served> => {
  const n = need(r);
  const base: Attrs = { op: n.op };
  const principal = authn.principal;
  switch (principal.t) {
    case "magic":
      // An operator token has no account, so it reads and writes nobody's issues: it creates accounts, mints for
      // them, and uses the operator's endpoints.
      return r.t === "token_mint"
        ? { answer: marked(await admitted(request, r, (sent) => mintToken({ ctx, env, request, principal, now, sent }))), attrs: base }
        : isOperatorRoute(r)
          ? { answer: marked(await admitted(request, r, (sent) => operate({ ctx, request, route: r, now, sent, request_id }))), attrs: { ...base, ...(isAccountRoute(r) ? { account_id: asLabel(r.account_id) } : {}), ...(r.t === "namespace_audit" ? { namespace: r.namespace } : {}), ...armedAttrs() } }
          : { answer: marked(insufficient("an operator token creates accounts, mints tokens and uses the operator endpoints: use a token of the account for this")), attrs: base };
    case "token": {
      const attrs: Attrs = { ...base, account_id: principal.account_id, account: principal.account, jurisdiction: principal.claims.jurisdiction, location_hint: principal.claims.location_hint, "token.id": principal.claims.token_id, ...(n.resource.t === "account" ? {} : { namespace: n.resource.namespace }) };
      const flags = flagged({ records: principal.flags, context: contextOf(principal.account_id, r, request), used: flagsUsed(r) });
      const c: Omit<Call, "sent"> = { ctx, env, request, url: new URL(request.url), now, account_id: principal.account_id, home: { jurisdiction: principal.claims.jurisdiction, location_hint: principal.claims.location_hint }, where: { jurisdiction: principal.claims.jurisdiction, location_hint: principal.claims.location_hint }, token_id: principal.claims.token_id, op: getOr(option(request.headers.get("idempotency-key")), crypto.randomUUID()), request_id, touched: authn.touched, flags };
      // A token of an internal account may attach a fault rule to its own request by name.
      await (names.internal(principal.account_id) ? namedFault({ request, now, loading: async () => (await principal.flags).ruleset }) : Promise.resolve());
      // The account's rate limit (entry/limit.ts), before the body is read or anything is addressed.
      const checking = Date.now();
      const limited = await checkLimit({ env, account_id: principal.account_id, method: request.method });
      const limit = limitAttrs({ limited, took_ms: Date.now() - checking });
      // A mint is authorized on what it asks for (core/token.ts `mint`), not on the route: a token scoped to
      // one namespace may mint inside that namespace. A token may always see itself: that needs no action.
      const answer = limited.t === "refused"
        ? tooMany({ allowance: limited.allowance, retry_after_s: limited.retry_after_s })
        : r.t === "token_mint"
        ? await admitted(request, r, (sent) => mintToken({ ctx, env, request, principal, now, sent }))
        : r.t === "token_self"
          ? withAuth(await admitted(request, r, () => Promise.resolve(showSelf({ url: c.url, claims: principal.claims, account: principal.account }))), c.touched)
          : isOperatorRoute(r)
            ? insufficient("the token does not allow this") // operator only; said as for any other endpoint a token cannot use
            : !T.allows(principal.claims, n.action, names.resourcePath(n.resource))
              ? insufficient("the token does not allow this")
              : withAuth(await admitted(request, r, (sent) => serve({ ...c, sent }, r)), c.touched);
      // What the flag records were and where they came from goes on every request's wide event; what
      // reading them touched (a cache miss, never a direct call) goes with the request's other touches.
      const said = await flags;
      const told = names.internal(principal.account_id) ? marked(answer) : answer;
      return { answer: r.t === "token_mint" || isOperatorRoute(r) ? told : { ...told, touched: [...told.touched, ...said.touched] }, attrs: { ...attrs, ...said.attrs, ...armedAttrs(), ...limit } };
    }
  }
};

// A read of one thing (an issue, a page of its comments, a namespace) costs at most one object read, so it may
// be started before the token's revocation check has answered (`authenticated`). A list may not: started
// ahead, a revoked token would cause a fan-out to every shard of a pool. A write never is.
const readsAhead = (r: Known): boolean => r.t === "issue_get" || r.t === "comment_list" || r.t === "namespace_get";

// Everything decided about a token without I/O is decided before anything is started: its MAC and its expiry
// (auth.ts `arrive`), and here its scope and actions. Then, when the isolate holds no copy of the revocation
// record to decide by and has to wait for one (it is new, or was idle), a read of one thing is started at
// once, alongside that wait, and its answer is released only if the token passes. If it does not (revoked, or
// the record cannot be read), the read's answer is thrown away unseen and the refusal is the one any other
// request gets, returned when the revocation answer arrives and not when the read does. Every other request
// waits for the revocation answer first.
const authenticated = async (arrived: Arrived): Promise<Handled> => {
  const { ctx, env, request, route: r, now } = arrived;
  const arriving = await arrive({ ctx, env, header: option(request.headers.get("authorization")), now, known: (account_id) => ambient({ account_id, route: r, now }) });
  const ahead = arriving.t === "pending" && readsAhead(r) && T.allows(arriving.claims, need(r).action, names.resourcePath(need(r).resource)) ? some(authorized({ ...arrived, authn: arriving.presumed })) : none;
  // What the read touched, whatever became of it: a read that threw touched nothing it can report.
  const reading = map(ahead, (handling) => ({ handling, touching: handling.then((served) => served.answer.touched, (): Touched => []) }));
  const authn = arriving.t === "decided" ? arriving.authn : await arriving.checked;
  // How long the request waited to know who is asking: the token's check and the revocation record's read.
  const authentication_ms = Date.now() - now;
  switch (authn.t) {
    case "denied":
      return {
        answer:
          authn.status === 401
            ? challenge(
                refuse({ status: 401, code: authn.code, message: "send a valid token as Authorization: Bearer <token>", touched: authn.touched }),
                request.headers.has("authorization") ? `${REALM}, error="invalid_token"` : REALM,
              )
            : unavailable("revocations", authn.touched),
        attrs: { op: need(r).op, authentication_ms, ...(reading.t === "some" ? { "read.ahead": true, "read.discarded": true } : {}) },
        discarded: map(reading, (started) => started.touching),
      };
    case "ok":
      return match(reading, {
        none: () => authorized({ ...arrived, authn }),
        // The answer made under the presumed token, with what reading the revocation record touched put first, as `authorized` puts it.
        some: (started) => started.handling.then((served): Served => ({ answer: withAuth(served.answer, authn.touched), attrs: { ...served.attrs, ...(authn.principal.t === "token" ? { account: authn.principal.account } : {}), "read.ahead": true } })),
      }).then((served): Handled => ({ ...served, attrs: { ...served.attrs, authentication_ms }, discarded: none }));
  }
};

// A request refused by its method and path alone, before its token is looked at. The service's own callers are told the
// build here too: a release fails any pinned answer that does not name its version (bin/steady.ts `fromAnother`).
const early = async ({ env, request, answer }: Readonly<{ env: Cloudflare.Env; request: Request; answer: Answer }>): Promise<Handled> => ({
  answer: (await isOwn({ env, header: option(request.headers.get("authorization")), now: Date.now() })) ? marked(answer) : answer,
  attrs: { op: "none" },
  discarded: none,
});

export const handle = ({ ctx, env, request, request_id }: Readonly<{ ctx: Ctx; env: Cloudflare.Env; request: Request; request_id: string }>): Promise<Handled> => {
  const r = route(request.method, new URL(request.url).pathname);
  const refused = (answer: Answer): Promise<Handled> => early({ env, request, answer });
  return r.t === "unknown"
    ? refused(refuse({ status: 404, code: "not_found", message: "no such endpoint", touched: [] }))
    : r.t === "wrong_method"
      ? refused({ ...refuse({ status: 405, code: "method_not_allowed", message: `this path accepts ${r.allow.join(", ")}`, touched: [] }), headers: { "content-type": "application/json", allow: r.allow.join(", ") } })
      : r.t === "invalid_name"
        ? refused(refuse({ status: 400, code: "invalid_name", message: "a namespace name is 1 to 64 characters and an issue key 1 to 128, from A-Z a-z 0-9 . _ - only", touched: [] }))
        : r.t === "invalid_seq"
          ? refused(refuse({ status: 400, code: "invalid_request", message: "a comment is addressed by its seq: a whole number, 1 or more, in plain digits with no sign and no leading zero", touched: [] }))
          : authenticated({ ctx, env, request, route: r, now: Date.now(), request_id });
};


const drillHeader = (): Readonly<Record<string, string>> => {
  const drill = shipDrill();
  switch (drill) {
    case "none":
      return {};
    case "smoke-fails":
      return { "x-ship-drill": drill };
  }
};

export default class Gateway extends WorkerEntrypoint {
  // One request is one scope: the calls it makes are summed on its span, waitUntil work included.
  override fetch(request: Request): Promise<Response> {
    return scoped(() => this.answer(request));
  }

  private async answer(request: Request): Promise<Response> {
    const started = Date.now();
    // Made here for every request and given back on every answer: what a customer quotes to have one found.
    const request_id = crypto.randomUUID();
    // A 500 is a bug, never an expected answer. If anything throws, say so in telemetry (the error's class
    // only: its text may hold request content) and answer in the service's own error shape.
    const { answer, attrs, discarded } = await handle({ ctx: this.ctx, env: this.env, request, request_id }).catch(
      (e: unknown): Handled => ({
        answer: refuse({ status: 500, code: "internal", message: "an internal error; this is a bug and has been recorded", touched: [] }),
        attrs: { op: "none", "error.unhandled": e instanceof Error ? e.name : "unknown" },
        discarded: none,
      }),
    );
    const answer_ms = Date.now() - started;
    // The request's ONE wide event (docs/internals.md "Cost"): everything noted on its span on the way, then
    // who and what, how it ended, the build, the time and where it went, what it touched and what that cost.
    // `answer_ms`: until the response was returned. The span itself also covers what runs behind the answer
    // (waitUntil: flag refreshes, purges, pool follow-ups), so its duration is not what the client waited.
    // Where it went, as far as it was spent waiting on something else: `authentication_ms` (set where the token
    // is checked), the cached config reads, the calls to the entity, the list. Reads made at once overlap, so the
    // parts can add up to more than the whole; each call is also its own `rpc.call` line.
    const waited = (chosen: (key: string) => boolean): number => summed(chosen).total_ms;
    const final: Attrs = { ...attrs, ...answer.attrs, outcome: answer.outcome, status: answer.status, build: buildId(), request_id, answer_ms };
    // The request's data point in Analytics Engine (src/requests.ts), from the same fields as its wide event.
    const said: Attrs = { ...noted(), ...final };
    const account_id = getOr(map(option(said["account_id"]), String), "(none)");
    const recorded = writeRequest({
      dataset: this.env.REQUESTS,
      point: {
        account_id,
        op: getOr(map(option(said["op"]), String), "none"),
        status: answer.status,
        route: route(request.method, new URL(request.url).pathname).t,
        internal: names.internal(account_id),
        faulted: option(said["fault.armed"]).t === "some",
        answer_ms,
      },
    });
    const ended: Attrs = { ...final, ...recorded };
    const event = (touched: Touched): void =>
      annotate("gateway", {
        ...noted(),
        ...ended,
        config_reads_ms: waited((key) => key.startsWith("read.cache.") && key !== "read.cache.list"),
        entity_ms: waited((key) => key === "rpc.entity"),
        list_ms: waited((key) => key === "rpc.list"),
        ...touchCounts(touched),
        ...costAttrs(touched),
      });
    // A read whose answer was discarded (`authenticated`) is not waited for by the response, and is by the
    // event: it did touch and cost an object, and the event says so once the read has ended (it is bounded like
    // any read). How the request ended goes on the span now, as for every request; the one line follows.
    match(discarded, {
      none: () => event(answer.touched),
      some: (touching) => {
        mark(ended);
        this.ctx.waitUntil(touching.then((touched) => event([...answer.touched, ...touched])));
      },
    });
    return new Response(nullable(answer.body), {
      status: answer.status,
      // Responses are per token: never stored by a shared cache, and revalidated (ETag) by a private one.
      // `x-ship-drill`: only on a drill version, which takes no customer traffic and which bin/smoke.ts refuses.
      headers: {
        "cache-control": "private, no-cache",
        ...answer.headers,
        "x-request-id": request_id,
        ...drillHeader(),
        // What the suites assert and no client is told: what was touched, and whether the index had the write.
        ...(this.env.MODE === "test" ? { "x-touched": JSON.stringify(answer.touched), ...indexedOf(answer) } : {}),
      },
    });
  }

  // The names of the canary's checks that failed. A canary that threw failed as a whole.
  private async canary(): Promise<readonly string[]> {
    return runCanary({ env: this.env, answer: (request) => this.fetch(request) }).then(
      (checks) => checks.filter((check) => !check.pass).map((check) => check.name),
      () => ["run"],
    );
  }

  private async watched(scheduled_time: number): Promise<void> {
    const first = await this.canary();
    const second = first.length === 0 ? first : await this.canary();
    await runAlerts({ env: this.env, send: (url, init) => fetch(url, init), canary: second, now: Date.now(), scheduled_time });
  }

  override async scheduled(controller: ScheduledController): Promise<void> {
    const decided = firing({ cron: controller.cron, scheduled_time: controller.scheduledTime });
    switch (decided.t) {
      case "run":
        // Each of the canary's requests goes through `fetch`, as a real one does: its own scope, its own wide
        // event and its own Analytics Engine point (account internal-canary).
        // A canary that failed runs once more, and only a second failure is trouble (entry/alerts.ts).
        await this.watched(controller.scheduledTime);
        break;
      case "skip":
        annotate("canary.skipped", { op: "canary.skipped", cron: decided.cron, scheduled_time: new Date(controller.scheduledTime).toISOString() });
        break;
    }
  }
}
