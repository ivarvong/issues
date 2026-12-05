// Exercise every distinct request path in production, then collect each one's trace from Workers
// Observability and write an evidence catalogue: evidence/paths.json and evidence/traces/<id>.json.
//   node --env-file=.env bin/paths.ts [group-or-id-filter]     (a filtered run writes to evidence/partial/)
//   node --env-file=.env bin/paths.ts --collect <run-id> [dir] (re-collect traces for the rays in dir/paths.json; default evidence)
//
// How a trace is found: the response's cf-ray is `$metadata.rayId` on the gateway's root span. One request can
// be several traces: an invocation reached through Workers Cache (ListEntry, ConfigEntry GET) is the root of its
// own trace and shares only the ray id. A log line written after its invocation returned (stream.send) keeps its
// span id but is filed under whichever trace next ran in that object, so those are fetched by span id ("linked").
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import type { Decoder } from "../src/core/decode.ts";
import { array, bool, int, json, maybe, num, object, record, str } from "../src/core/decode.ts";
import type { Option } from "../src/core/option.ts";
import { andThen, find, getOr, head, last, lookup, map, match, none, nullable, option, orElse, some, somes } from "../src/core/option.ts";

type Scalar = string | number | boolean;
type Flat = Readonly<Record<string, Scalar>>;
type Bag = Readonly<Record<string, unknown>>;
type Expect = Readonly<Record<string, Scalar | readonly Scalar[]>>; // an array means "one of"
type Vars = (name: string) => string;
type Req = Readonly<{ method: string; path: string; auth: string; headers: Flat; body: Option<unknown> }>;
type Got = Readonly<{ status: number; headers: Headers; text: string; ray: string }>;
type Path = Readonly<{
  id: string;
  group: string;
  claim: string;
  expect: Expect;
  needs: readonly string[]; // span or log names the trace must contain before it counts as complete
  send: (v: Vars, attempt: number) => Req;
  within_ms: number; // > 0: "eventually". Retry until the expected status, for at most this long
  save: (got: Got, body: unknown) => Flat;
}>;

const args = process.argv.slice(2);
const collecting = args[0] === "--collect";
const filter = collecting ? "" : getOr(head(args), "");
const base = getOr(option(process.env["ISSUES_URL"]), "http://localhost:8787");
const magic = getOr(option(process.env["MAGIC_TOKEN"]), "");
const run_id = collecting ? getOr(option(args[1]), "") : `paths-${Date.now().toString(36)}`;
const out = collecting ? getOr(option(args[2]), "evidence") : filter === "" ? "evidence" : "evidence/partial";
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

// ---- free-form JSON ------------------------------------------------------------------------------------------

const any: Decoder<unknown> = (u) => some(u);
const bag = record(any);
const scalar: Decoder<Scalar> = (u) => orElse<Scalar>(orElse<Scalar>(str(u), () => num(u)), () => bool(u));
const dig = (u: unknown, path: string): Option<unknown> =>
  path.split(".").reduce<Option<unknown>>((at, k) => andThen(andThen(at, bag), (r) => lookup(r, k)), some(u));
const text = (u: unknown, path: string): string => getOr(andThen(dig(u, path), str), "");
const number = (u: unknown, path: string): number => getOr(andThen(dig(u, path), num), 0);
const flat = (u: unknown, prefix: string): readonly (readonly [string, Scalar])[] =>
  match(scalar(u), {
    some: (x) => [[prefix, x] as const],
    none: () => Object.entries(getOr(bag(u), {})).flatMap(([k, x]) => flat(x, prefix === "" ? k : `${prefix}.${k}`)),
  });
const flatOf = (u: unknown, prefix: string): Flat => Object.fromEntries(flat(u, prefix));
const chunks = <T>(xs: readonly T[], n: number): readonly (readonly T[])[] =>
  xs.length === 0 ? [] : [xs.slice(0, n), ...chunks(xs.slice(n), n)];
const unique = <T>(xs: readonly T[]): readonly T[] => [...new Set(xs)];

// Nothing secret is written: no token, no Authorization header, no account id, no client location.
const secrets = new Set<string>([magic]);
const DROP = ["authorization", "account", "geo", "asn", "token"];
const prune = (u: unknown): unknown =>
  Array.isArray(u)
    ? u.map(prune)
    : match(bag(u), { some: (r) => Object.fromEntries(Object.entries(r).filter(([k]) => !DROP.includes(k)).map(([k, x]) => [k, prune(x)])), none: () => u });
const scrub = (s: string): string => [...secrets].filter((t) => t.length >= 16).reduce((sum, t) => sum.replaceAll(t, "<token>"), s);
const write = (file: string, value: unknown): void => writeFileSync(file, `${scrub(JSON.stringify(value, (_k, x: unknown) => x, 1))}\n`);

// ---- the paths -------------------------------------------------------------------------------------------------

const J = { "content-type": "application/json" };
const req = (method: string, path: string, body: Option<unknown>, headers: Flat, auth: string): Req => ({ method, path, auth, headers, body });
const GET = (path: string, headers: Flat = {}, auth = "admin"): Req => req("GET", path, none, headers, auth);
const SEND = (method: string, path: string, body: unknown, headers: Flat = {}, auth = "admin"): Req => req(method, path, some(body), { ...J, ...headers }, auth);
const keep = (): Flat => ({});
const path = (id: string, group: string, claim: string, expect: Expect, needs: readonly string[], send: Path["send"], save: Path["save"] = keep): Path => ({
  id,
  group,
  claim,
  expect,
  needs,
  send,
  within_ms: 0,
  save,
});
const eventually = (within_ms: number, p: Path): Path => ({ ...p, within_ms });
const tokenOf = (name: string): Path["save"] => (_got, body) => ({ [`token.${name}`]: text(body, "token"), [`token_id.${name}`]: text(body, "token_id"), [`expires_at.${name}`]: String(number(body, "expires_at")) });
const etagAs = (name: string): Path["save"] => (got) => ({ [name]: getOr(option(got.headers.get("etag")), ""), ...readToken(got) });
const readToken = (got: Got): Flat => match(option(got.headers.get("x-read-token")), { some: (rt) => ({ rt }), none: () => ({}) });
const nextPage = (got: Got): Flat => ({ next: getOr(map(option(/<https?:\/\/[^/]+([^>]+)>/.exec(getOr(option(got.headers.get("link")), ""))), (m) => String(m[1])), "") });

const NAMESPACE = `/v1/namespaces/${run_id}`;
const FIX = `${NAMESPACE}/issues/fix-login`;
const BURST = `${run_id}-burst`;
const QUIET = { "touch.total": 0, "calls.IssueDO": 0, "calls.NamespaceDO": 0, "calls.IndexShard": 0 };
const READ = { "touch.issue": 1, "touch.shard": 0, "touch.namespace": 0, "touch.config": 0, "touch.total": 1, "calls.IssueDO": 1, "calls.IndexShard": 0 };
const WROTE = ["issue.transition", "IndexShard.put", "shard.put"];
// A fresh object has no send in flight, so its first revision's stream.send is its own. Later revisions may ride on
// an earlier request's send (one send at a time per object), so only creates require the line.
const CREATED = [...WROTE, "stream.send"];
const mint = (scope: string, actions: readonly string[], ttl_seconds: number, auth: string, account: Flat = {}): Req => SEND("POST", "/v1/tokens", { ...account, scope, actions, ttl_seconds }, {}, auth);

const table: readonly Path[] = [
  // ---- tokens
  path("token-mint-magic-201", "token", "A magic token mints an account token. Minting verifies and signs: it calls no object and writes nothing.", { status: 201, op: "token.mint", ...QUIET, "calls.AccountConfigDO": 0, "sql.writes": 0 }, [], () => mint("*", ["read", "write", "admin", "mint"], 3600, "magic", { account: "smoke" }), tokenOf("admin")),
  path("token-mint-narrow-201", "token", "A token mints a narrower token (one issue, read only). Still no object is called on the request path.", { status: 201, op: "token.mint", ...QUIET }, [], () => mint(`${run_id}/fix-login`, ["read"], 1800, "admin"), tokenOf("narrow")),
  path("token-mint-short-201", "token", "A token with a one-second lifetime can be minted; its expiry is a claim inside the token.", { status: 201, op: "token.mint", ...QUIET }, [], () => mint("*", ["read"], 1, "admin"), tokenOf("short")),
  path("token-mint-victim-201", "token", "A token minted to be revoked later in this run.", { status: 201, op: "token.mint", ...QUIET }, [], () => mint("*", ["read"], 1800, "admin"), tokenOf("victim")),
  path("token-mint-escalation-403", "token", "A token cannot mint more than it holds: a lifetime beyond its own expiry is refused.", { status: 403, outcome: "403", op: "token.mint", ...QUIET }, [], () => mint("*", ["read"], 7200, "admin")),
  path("token-mint-without-mint-action-403", "token", "A token without the mint action cannot mint at all.", { status: 403, outcome: "403", op: "token.mint", ...QUIET }, [], () => mint(`${run_id}/fix-login`, ["read"], 60, "narrow")),
  path("token-mint-invalid-400", "token", "A mint request with no actions is invalid.", { status: 400, op: "token.mint", ...QUIET }, [], () => mint("*", [], 60, "admin")),
  path("token-mint-invalid-body-400", "token", "A mint request whose body does not decode is invalid.", { status: 400, op: "token.mint", ...QUIET }, [], () => SEND("POST", "/v1/tokens", { scope: 7 })),
  path("token-magic-non-mint-403", "token", "A magic token only mints: it has no account, so every other route refuses it before any object is called.", { status: 403, outcome: "403", op: "namespace.list", ...QUIET }, [], () => GET("/v1/namespaces", {}, "magic")),
  path("token-garbage-401", "token", "A token that does not verify is refused at the gateway. Nothing is called.", { status: 401, outcome: "401", op: "issue.get", ...QUIET, "calls.AccountConfigDO": 0 }, [], () => GET(FIX, {}, "garbage")),
  path("token-missing-401", "token", "A request with no Authorization header is refused at the gateway. Nothing is called.", { status: 401, outcome: "401", op: "issue.get", ...QUIET, "calls.AccountConfigDO": 0 }, [], () => GET(FIX, {}, "none")),

  // ---- namespaces, and what must happen before the namespace exists
  path("namespace-get-missing-404", "namespace", "Reading a namespace that does not exist calls its object once and writes nothing.", { status: 404, outcome: "not_found", op: "namespace.get", "touch.namespace": 1, "touch.total": 1, "calls.NamespaceDO": 1, "calls.IndexShard": 0, "sql.writes": 0 }, ["NamespaceDO.get"], () => GET(`${NAMESPACE}-missing`)),
  path("issue-create-missing-namespace-404", "issue-create", "A create in a namespace that does not exist is refused from the cached namespace record. The issue object is never called.", { status: 404, outcome: "not_found", op: "issue.create", "touch.issue": 0, "touch.namespace": 0, "touch.shard": 0, "calls.IssueDO": 0, "calls.IndexShard": 0 }, [], () => SEND("POST", `${NAMESPACE}-missing/issues`, { title: "no namespace" }, { "idempotency-key": "x" })),
  path("issue-patch-missing-namespace-404", "issue-patch", "A patch in a namespace that does not exist is refused from the cached namespace record. The issue object is never called.", { status: 404, outcome: "not_found", op: "issue.patch", "touch.issue": 0, "calls.IssueDO": 0, "calls.IndexShard": 0 }, [], () => SEND("PATCH", `${NAMESPACE}-missing/issues/x`, { title: "no namespace" })),
  path("list-missing-namespace-200", "list", "A list reads shards only. It never asks whether the namespace exists, so a missing namespace lists as empty.", { status: 200, op: "issue.list", "touch.namespace": 0, "touch.issue": 0, "calls.NamespaceDO": 0, "calls.IssueDO": 0 }, [], () => GET(`${NAMESPACE}-missing/issues`)),
  path("namespace-invalid-name-400", "namespace", "A name outside A-Z a-z 0-9 . _ - is refused by the router before authentication and before anything is addressed.", { status: 400, outcome: "400", op: "none", ...QUIET }, [], () => req("PUT", "/v1/namespaces/bad:name", none, { "idempotency-key": "a" }, "admin")),
  path("namespace-create-missing-idempotency-key-400", "namespace", "A namespace create without an Idempotency-Key is refused at the gateway.", { status: 400, outcome: "400", op: "namespace.create", ...QUIET }, [], () => req("PUT", NAMESPACE, none, {}, "admin")),
  path("namespace-create-201", "namespace", "Creating a namespace is one NamespaceDO call and one put to one shard of the account's namespace index, sent after the namespace is committed. The request waits up to 200 ms for the shard's answer (indexed says whether it came).", { status: 201, outcome: "ok", op: "namespace.create", "touch.namespace": 1, "touch.issue": 0, "touch.config": 0, "touch.entities": 1, rehome: false, "calls.NamespaceDO": 1, "calls.IndexShard": 1, "out.NamespaceDO": "IndexShard.put", put_after_commit: true }, ["NamespaceDO.create", "namespace.transition", "IndexShard.put", "shard.put", "ConfigEntry POST /purge", "stream.send"], () => req("PUT", NAMESPACE, none, { "idempotency-key": run_id }, "admin")),
  path("namespace-create-replay-200", "namespace", "The same create with the same Idempotency-Key is a replay: 200, the same revision, no second row sent.", { status: 200, outcome: "ok", "touch.namespace": 1, "touch.shard": 0, "calls.IndexShard": 0, "body.revision": 1 }, ["NamespaceDO.create"], () => req("PUT", NAMESPACE, none, { "idempotency-key": run_id }, "admin")),
  path("namespace-create-conflict-409", "namespace", "The same name with another Idempotency-Key conflicts. The namespace object decides; no shard is asked.", { status: 409, outcome: "conflict", "touch.namespace": 1, "touch.shard": 0, "calls.NamespaceDO": 1, "calls.IndexShard": 0 }, ["NamespaceDO.create"], () => req("PUT", NAMESPACE, none, { "idempotency-key": "another" }, "admin")),
  path("namespace-get-200", "namespace", "Reading a namespace touches exactly one object: the namespace.", { status: 200, outcome: "ok", op: "namespace.get", "touch.namespace": 1, "touch.total": 1, "calls.NamespaceDO": 1, "calls.IndexShard": 0 }, ["NamespaceDO.get"], () => GET(NAMESPACE), etagAs("namespace_etag")),
  path("namespace-get-not-modified-304", "namespace", "If-None-Match with the current revision answers 304 with no body; the namespace object is still the one thing asked.", { status: 304, "touch.namespace": 1, "touch.total": 1, "calls.IndexShard": 0 }, ["NamespaceDO.get"], (v) => GET(NAMESPACE, { "if-none-match": v("namespace_etag") })),

  // ---- issue create
  path("issue-create-put-201", "issue-create", "A create is one IssueDO call, addressed by name, and one put to one shard. The put is the only shard call and it starts after the issue is committed. The request waits up to 200 ms for the shard's answer (indexed and touch.shard say whether it came in time). No namespace object and no config object is called by the request.", { status: 201, outcome: "ok", op: "issue.create", "touch.issue": 1, "touch.namespace": 0, "touch.config": 0, "touch.entities": 1, rehome: false, "pool.k": 2, "pool.version": 0, "calls.IssueDO": 1, "calls.IndexShard": 1, "out.gateway": "IssueDO.create", "out.IssueDO": "IndexShard.put", put_after_commit: true }, ["IssueDO.create", ...CREATED], () => SEND("PUT", `${NAMESPACE}/issues/Fix-Login`, { title: "Fix login", labels: ["bug"], body: "It is broken." }, { "idempotency-key": run_id })),
  path("issue-create-replay-200", "issue-create", "The same create with the same Idempotency-Key is a replay: 200, revision 1, and no row is sent again.", { status: 200, outcome: "ok", "touch.issue": 1, "touch.shard": 0, "calls.IssueDO": 1, "calls.IndexShard": 0, "body.revision": 1 }, ["IssueDO.create"], () => SEND("PUT", `${NAMESPACE}/issues/fix-login`, { title: "Fix login" }, { "idempotency-key": run_id })),
  path("issue-create-conflict-409", "issue-create", "A duplicate create is refused by the issue object alone. Uniqueness comes from the IssueDO name: exactly one IssueDO call and no shard call.", { status: 409, outcome: "conflict", op: "issue.create", "touch.issue": 1, "touch.shard": 0, "touch.namespace": 0, "calls.IssueDO": 1, "calls.IndexShard": 0, "out.gateway": "IssueDO.create", "sql.writes": 0 }, ["IssueDO.create", "issue.transition"], () => SEND("PUT", `${NAMESPACE}/issues/FIX-LOGIN`, { title: "Fix login" }, { "idempotency-key": "another" })),
  path("issue-create-post-201", "issue-create", "POST creates under a generated key (a UUID derived from the Idempotency-Key): the same one IssueDO call and one shard put.", { status: 201, outcome: "ok", "touch.issue": 1, "touch.namespace": 0, "touch.config": 0, "calls.IssueDO": 1, "calls.IndexShard": 1, "out.IssueDO": "IndexShard.put", put_after_commit: true }, ["IssueDO.create", ...CREATED], () => SEND("POST", `${NAMESPACE}/issues`, { title: "Generated key" }, { "idempotency-key": `${run_id}-post` }), (got, body) => ({ generated: text(body, "key"), ...readToken(got) })),
  path("issue-create-post-replay-200", "issue-create", "A retried POST with the same Idempotency-Key addresses the same issue: 200 and revision 1, not a second issue.", { status: 200, outcome: "ok", "touch.issue": 1, "touch.shard": 0, "calls.IndexShard": 0, "body.revision": 1 }, ["IssueDO.create"], () => SEND("POST", `${NAMESPACE}/issues`, { title: "Generated key" }, { "idempotency-key": `${run_id}-post` })),
  path("issue-create-missing-idempotency-key-400", "issue-create", "A create without an Idempotency-Key is refused at the gateway. Nothing is called.", { status: 400, outcome: "400", op: "issue.create", ...QUIET }, [], () => SEND("POST", `${NAMESPACE}/issues`, { title: "no key" })),
  path("issue-create-invalid-key-400", "issue-create", "An issue key outside the allowed characters is refused by the router. Nothing is called.", { status: 400, outcome: "400", op: "none", ...QUIET }, [], () => SEND("PUT", `${NAMESPACE}/issues/bad:name`, { title: "x" }, { "idempotency-key": "a" })),
  path("issue-create-invalid-body-400", "issue-create", "A create with an empty title is refused at the gateway. Nothing is called.", { status: 400, outcome: "400", op: "issue.create", ...QUIET }, [], () => SEND("PUT", `${NAMESPACE}/issues/invalid-body`, { title: "" }, { "idempotency-key": "a" })),
  ...[1, 2, 3, 4, 5, 6].map((n) =>
    path(`placement-create-${n}-201`, "placement", "Each create picks two of the pool's writable shards at random and sends its row to one. Which shard holds the row is not a function of the key.", { status: 201, "touch.issue": 1, "calls.IssueDO": 1, "calls.IndexShard": 1, "out.IssueDO": "IndexShard.put" }, ["IssueDO.create", "IndexShard.put"], () => SEND("PUT", `${NAMESPACE}/issues/spread-${n}`, { title: `Spread ${n}` }, { "idempotency-key": run_id })),
  ),

  // ---- issue read
  path("issue-get-200", "issue-read", "A read touches exactly one object: the issue. No shard, no namespace object, no config.", { status: 200, outcome: "ok", op: "issue.get", ...READ, "out.gateway": "IssueDO.get" }, ["IssueDO.get", "issue.transition"], () => GET(FIX), etagAs("etag")),
  path("issue-get-case-insensitive-200", "issue-read", "Keys fold to lower case before the object is addressed: FIX-LOGIN reads the issue created as Fix-Login.", { status: 200, ...READ, "body.key": "Fix-Login" }, ["IssueDO.get"], () => GET(`${NAMESPACE}/issues/FIX-LOGIN`)),
  path("issue-get-not-modified-304", "issue-read", "If-None-Match with the current revision answers 304 with no body. Still exactly one object.", { status: 304, ...READ }, ["IssueDO.get"], (v) => GET(FIX, { "if-none-match": v("etag") })),
  path("issue-get-missing-404", "issue-read", "Reading an issue that does not exist calls its object once and writes nothing.", { status: 404, outcome: "not_found", ...READ, "sql.writes": 0 }, ["IssueDO.get"], () => GET(`${NAMESPACE}/issues/nope`)),

  // ---- issue patch
  path("issue-patch-listed-200", "issue-patch", "A patch to a listed field is one IssueDO call and one put to the issue's home shard.", { status: 200, outcome: "ok", op: "issue.patch", "touch.issue": 1, "touch.namespace": 0, "touch.config": 0, rehome: false, "calls.IssueDO": 1, "calls.IndexShard": 1, "out.IssueDO": "IndexShard.put", "body.revision": 2 }, ["IssueDO.patch", ...WROTE], () => SEND("PATCH", FIX, { title: "Fix the login" })),
  path("issue-patch-if-match-200", "issue-patch", "If-Match with the current revision lets the patch through: the revision moves from 2 to 3.", { status: 200, outcome: "ok", "touch.issue": 1, "calls.IndexShard": 1, "body.revision": 3 }, ["IssueDO.patch", ...WROTE], () => SEND("PATCH", FIX, { labels: ["bug", "auth"] }, { "if-match": '"2"' })),
  path("issue-patch-stale-412", "issue-patch", "If-Match with an old revision is refused by the issue object. Nothing is written and no shard is called.", { status: 412, outcome: "precondition_failed", "touch.issue": 1, "touch.shard": 0, "calls.IndexShard": 0, "sql.writes": 0 }, ["IssueDO.patch", "issue.transition"], () => SEND("PATCH", FIX, { title: "stale" }, { "if-match": '"1"' })),
  path("issue-patch-body-only-200", "issue-patch", "A body-only patch changes nothing a list shows, so it commits in the issue and sends no row: indexed=false by design, zero shard calls.", { status: 200, outcome: "ok", "touch.issue": 1, "touch.shard": 0, indexed: false, "calls.IssueDO": 1, "calls.IndexShard": 0, "body.revision": 4 }, ["IssueDO.patch", "issue.transition"], () => SEND("PATCH", FIX, { body: "Body only." })),
  path("issue-get-after-body-patch-200", "issue-read", "The next request to the issue syncs the row the body-only patch left behind. The read does not wait for that put, so it still reports no shard touch.", { status: 200, outcome: "ok", "touch.issue": 1, "touch.shard": 0, "calls.IssueDO": 1, "calls.IndexShard": 1, "out.IssueDO": "IndexShard.put", "body.revision": 4 }, ["IssueDO.get", "IndexShard.put", "shard.put"], () => GET(FIX)),
  path("issue-patch-noop-200", "issue-patch", "A patch that changes nothing answers 200 with the same revision and writes nothing.", { status: 200, outcome: "ok", "touch.issue": 1, "calls.IndexShard": 0, "body.revision": 4, "sql.writes": 0 }, ["IssueDO.patch"], () => SEND("PATCH", FIX, {})),
  path("issue-patch-invalid-400", "issue-patch", "A patch with a state that is not open or closed is refused at the gateway. Nothing is called.", { status: 400, outcome: "400", op: "issue.patch", ...QUIET }, [], () => SEND("PATCH", FIX, { state: "weird" })),
  path("issue-patch-invalid-if-match-400", "issue-patch", "An If-Match that is not a revision is refused at the gateway. Nothing is called.", { status: 400, outcome: "400", op: "issue.patch", ...QUIET }, [], () => SEND("PATCH", FIX, { title: "x" }, { "if-match": '"abc"' })),
  path("issue-patch-missing-404", "issue-patch", "Patching an issue that does not exist calls its object once, writes nothing and calls no shard.", { status: 404, outcome: "not_found", "touch.issue": 1, "touch.shard": 0, "calls.IndexShard": 0, "sql.writes": 0 }, ["IssueDO.patch"], () => SEND("PATCH", `${NAMESPACE}/issues/nope`, { title: "x" })),

  // ---- comments
  path("comment-add-201", "comments", "Adding a comment is one IssueDO call. The comment count is a listed field, so the issue sends its row to its home shard, but the request does not wait for it.", { status: 201, outcome: "ok", op: "comment.add", "touch.issue": 1, "touch.shard": 0, "touch.namespace": 0, "touch.config": 0, "calls.IssueDO": 1, "calls.IndexShard": 1, "out.IssueDO": "IndexShard.put", "body.seq": 1 }, ["IssueDO.addComment", "issue.transition", "IndexShard.put"], () => SEND("POST", `${FIX}/comments`, { body: "first" }, { "idempotency-key": `${run_id}-c1` })),
  path("comment-add-replay-201", "comments", "A retried add with the same Idempotency-Key returns the same comment (seq 1), not a second one.", { status: 201, outcome: "ok", "touch.issue": 1, "calls.IssueDO": 1, "body.seq": 1 }, ["IssueDO.addComment"], () => SEND("POST", `${FIX}/comments`, { body: "first" }, { "idempotency-key": `${run_id}-c1` })),
  path("comment-add-author-201", "comments", "A second comment, with an explicit author, takes the next sequence number from the issue object.", { status: 201, outcome: "ok", "touch.issue": 1, "touch.shard": 0, "calls.IssueDO": 1, "body.seq": 2, "body.author": "robot" }, ["IssueDO.addComment"], () => SEND("POST", `${FIX}/comments`, { body: "second", author: "robot" })),
  path("comment-add-invalid-400", "comments", "A comment without a body is refused at the gateway. Nothing is called.", { status: 400, outcome: "400", op: "comment.add", ...QUIET }, [], () => SEND("POST", `${FIX}/comments`, { text: "wrong field" })),
  path("comment-add-missing-issue-404", "comments", "A comment on an issue that does not exist calls that issue's object once and writes nothing.", { status: 404, outcome: "not_found", "touch.issue": 1, "touch.shard": 0, "calls.IndexShard": 0, "sql.writes": 0 }, ["IssueDO.addComment"], () => SEND("POST", `${NAMESPACE}/issues/nope/comments`, { body: "x" })),
  path("comment-edit-200", "comments", "Editing a comment changes nothing a list shows: one IssueDO call, no revision bump, no shard call.", { status: 200, outcome: "ok", op: "comment.edit", "touch.issue": 1, "touch.shard": 0, "touch.total": 1, "calls.IssueDO": 1, "calls.IndexShard": 0 }, ["IssueDO.editComment", "issue.transition"], () => SEND("PATCH", `${FIX}/comments/1`, { body: "first, edited" })),
  path("comment-edit-missing-404", "comments", "Editing a comment that does not exist is refused by the issue object.", { status: 404, outcome: "not_found", "touch.issue": 1, "calls.IndexShard": 0 }, ["IssueDO.editComment"], () => SEND("PATCH", `${FIX}/comments/99`, { body: "x" })),
  path("comment-list-200", "comments", "Comments are read from the issue object alone.", { status: 200, outcome: "ok", op: "comment.list", "touch.issue": 1, "touch.total": 1, "calls.IssueDO": 1, "calls.IndexShard": 0 }, ["IssueDO.listComments"], () => GET(`${FIX}/comments`)),
  path("comment-list-missing-issue-404", "comments", "Listing comments of an issue that does not exist answers 404 from that issue's object.", { status: 404, outcome: "not_found", "touch.issue": 1, "calls.IndexShard": 0 }, ["IssueDO.listComments"], () => GET(`${NAMESPACE}/issues/nope/comments`)),
  path("comment-remove-204", "comments", "Removing a comment is one IssueDO call; the changed comment count goes to the home shard without the request waiting.", { status: 204, outcome: "ok", op: "comment.remove", "touch.issue": 1, "touch.shard": 0, "calls.IssueDO": 1, "calls.IndexShard": 1, "out.IssueDO": "IndexShard.put" }, ["IssueDO.removeComment", "issue.transition", "IndexShard.put"], () => req("DELETE", `${FIX}/comments/1`, none, {}, "admin")),
  path("comment-remove-missing-404", "comments", "Removing a comment that is already gone is refused by the issue object.", { status: 404, outcome: "not_found", "touch.issue": 1, "calls.IndexShard": 0 }, ["IssueDO.removeComment"], () => req("DELETE", `${FIX}/comments/1`, none, {}, "admin")),
  path("issue-patch-close-200", "issue-patch", "Closing an issue is a listed-field patch: one IssueDO call, one put to the home shard.", { status: 200, outcome: "ok", "touch.issue": 1, rehome: false, "calls.IndexShard": 1, "out.IssueDO": "IndexShard.put", "body.state": "closed" }, ["IssueDO.patch", ...WROTE], () => SEND("PATCH", FIX, { state: "closed" }), etagAs("closed_etag")),

  // ---- lists
  path("list-first-200", "list", "The first list of a namespace misses the cache: ListEntry fans out to every shard of the pool (2) and merges. No issue object is called.", { status: 200, outcome: "ok", op: "issue.list", "cache.status": "MISS", "touch.shard": 2, "touch.issue": 0, "touch.namespace": 0, "touch.config": 0, "pool.k": 2, "calls.ListEntry": 1, "calls.IndexShard": 2, "calls.IssueDO": 0, "out.ListEntry": "IndexShard.top" }, ["ListEntry GET /list", "IndexShard.top", "list"], () => GET(`${NAMESPACE}/issues?per_page=10`), etagAs("list_etag")),
  path("list-again-200", "list", "With 8 shards or fewer a list is stored with max-age=0, so the same list again is not answered from the cache: the entry runs again (cache status EXPIRED or REVALIDATED) and fans out to both shards. It never calls an issue object.", { status: 200, outcome: "ok", "cache.status": ["EXPIRED", "REVALIDATED"], "touch.shard": 2, "touch.issue": 0, "touch.namespace": 0, "calls.ListEntry": 1, "calls.IndexShard": 2, "calls.IssueDO": 0 }, ["ListEntry GET /list", "IndexShard.top"], () => GET(`${NAMESPACE}/issues?per_page=10`)),
  path("list-not-modified-304", "list", "If-None-Match with the list's ETag answers 304 with no body.", { status: 304, outcome: "ok", "touch.issue": 0, "calls.IssueDO": 0 }, [], (v) => GET(`${NAMESPACE}/issues?per_page=10`, { "if-none-match": v("list_etag") })),
  path("list-read-token-200", "list", "A list sent with the X-Read-Token of a write has its own cache key, so it gets its own fan-out and sees that write.", { status: 200, outcome: "ok", "cache.status": "MISS", "touch.shard": 2, "calls.ListEntry": 1, "calls.IndexShard": 2 }, ["ListEntry GET /list", "IndexShard.top"], (v) => GET(`${NAMESPACE}/issues?per_page=10`, { "x-read-token": v("rt") })),
  path("list-counts-200", "list", "per_page=0 returns counts only: ListEntry asks each shard for its summary, not for rows.", { status: 200, outcome: "ok", "touch.shard": 2, "calls.IndexShard": 2, "out.ListEntry": "IndexShard.summary", "calls.IssueDO": 0 }, ["ListEntry GET /list", "IndexShard.summary"], () => GET(`${NAMESPACE}/issues?per_page=0&state=all`)),
  path("list-page-1-200", "list", "A page smaller than the result carries Link rel=next with a cursor.", { status: 200, outcome: "ok", "header.link": true, "touch.shard": 2, "calls.IssueDO": 0 }, ["ListEntry GET /list", "IndexShard.top"], () => GET(`${NAMESPACE}/issues?per_page=3&state=all`), nextPage),
  path("list-page-2-200", "list", "Following the cursor is another fan-out to every shard, each asked for rows after the cursor.", { status: 200, outcome: "ok", "header.link": true, "touch.shard": 2, "calls.IndexShard": 2, "calls.IssueDO": 0 }, ["ListEntry GET /list", "IndexShard.top"], (v) => GET(v("next")), nextPage),
  path("list-page-3-200", "list", "The last page has no Link header.", { status: 200, outcome: "ok", "header.link": false, "calls.IssueDO": 0 }, ["ListEntry GET /list"], (v) => GET(v("next"))),
  path("list-filter-state-200", "list", "A state filter is answered by the shards: the closed issue is listed without calling it.", { status: 200, outcome: "ok", "touch.shard": 2, "touch.issue": 0, "calls.IssueDO": 0 }, ["ListEntry GET /list", "IndexShard.top"], () => GET(`${NAMESPACE}/issues?state=closed`)),
  path("list-filter-label-200", "list", "A label filter is answered by the shards' label index.", { status: 200, outcome: "ok", "touch.shard": 2, "touch.issue": 0, "calls.IssueDO": 0 }, ["ListEntry GET /list", "IndexShard.top"], () => GET(`${NAMESPACE}/issues?labels=bug&state=all`)),
  path("list-sort-updated-200", "list", "Sorting by updated, ascending, is the same fan-out with another order.", { status: 200, outcome: "ok", "touch.shard": 2, "calls.IssueDO": 0 }, ["ListEntry GET /list", "IndexShard.top"], () => GET(`${NAMESPACE}/issues?sort=updated&direction=asc&state=all`)),
  path("list-invalid-parameter-400", "list", "An invalid list parameter is refused at the gateway. ListEntry is never called.", { status: 400, outcome: "400", op: "issue.list", ...QUIET, "calls.ListEntry": 0 }, [], () => GET(`${NAMESPACE}/issues?per_page=101`)),
  path("namespace-list-200", "namespace", "Listing namespaces is the same cached fan-out over the account's namespace index. No namespace object is called.", { status: 200, outcome: "ok", op: "namespace.list", "touch.namespace": 0, "touch.issue": 0, "touch.config": 0, "calls.NamespaceDO": 0, "calls.IssueDO": 0 }, [], () => GET("/v1/namespaces")),

  // ---- scope
  path("scope-read-own-issue-200", "scope", "A token scoped to one issue reads that issue: one object, as any read.", { status: 200, outcome: "ok", ...READ }, ["IssueDO.get"], () => GET(FIX, {}, "narrow")),
  path("scope-list-403", "scope", "A token scoped to one issue cannot list its namespace. Refused at the gateway; nothing is called.", { status: 403, outcome: "403", op: "issue.list", ...QUIET, "calls.ListEntry": 0 }, [], () => GET(`${NAMESPACE}/issues`, {}, "narrow")),
  path("scope-write-403", "scope", "A read-only token cannot write. Refused at the gateway; the issue object is never called.", { status: 403, outcome: "403", op: "issue.patch", ...QUIET }, [], () => SEND("PATCH", FIX, { title: "no" }, {}, "narrow")),
  path("scope-other-issue-403", "scope", "A token scoped to one issue cannot read another. Refused at the gateway; the other issue's object is never called.", { status: 403, outcome: "403", op: "issue.get", ...QUIET }, [], () => GET(`${NAMESPACE}/issues/spread-1`, {}, "narrow")),

  // ---- audit and the rest
  path("audit-shard-0-200", "audit", "The audit walks one shard and asks each row's issue whether it agrees. It is admin-only and off the touch ledger (touch.total=0 although shards and issues are called).", { status: 200, outcome: "ok", op: "namespace.audit", "touch.total": 0, "body.shards": 2, "body.shard": 0, "body.stray": 0, "body.unreachable": 0, "out.gateway": ["IndexShard.summary,IndexShard.top,IssueDO.audit", "IndexShard.summary,IndexShard.top"] }, ["IndexShard.summary", "IndexShard.top"], () => GET(`${NAMESPACE}/audit?shard=0`)),
  path("audit-shard-1-200", "audit", "The second shard of the pool, walked the same way. Together the two walks cover every row of the namespace.", { status: 200, outcome: "ok", op: "namespace.audit", "touch.total": 0, "body.shards": 2, "body.shard": 1, "body.stray": 0, "body.unreachable": 0, "body.done": true }, ["IndexShard.summary", "IndexShard.top"], () => GET(`${NAMESPACE}/audit?shard=1`)),
  path("audit-invalid-shard-400", "audit", "An audit of a shard number the pool does not have is refused.", { status: 400, outcome: "400", op: "namespace.audit" }, [], () => GET(`${NAMESPACE}/audit?shard=9`)),
  path("unknown-route-404", "unknown", "A path that is not in the route table is refused by the router before authentication. Nothing is called.", { status: 404, outcome: "404", op: "none", ...QUIET }, [], () => GET("/v1/nope")),
  path("unknown-method-404", "unknown", "A method the route table does not have for a path is the same 404.", { status: 404, outcome: "404", op: "none", ...QUIET }, [], () => req("DELETE", FIX, none, {}, "admin")),

  // ---- tokens that stop working
  path("token-expired-401", "token", "An expired token is refused at the gateway: expiry is checked on every request, without calling an object.", { status: 401, outcome: "401", op: "issue.get", "touch.total": 0, "calls.IssueDO": 0 }, [], () => GET(FIX, {}, "short")),
  path("token-revoke-invalid-400", "token", "A revoke request that names neither a token nor a time is refused at the gateway.", { status: 400, outcome: "400", op: "token.revoke", "calls.AccountConfigDO": 0 }, [], () => SEND("POST", "/v1/tokens/revoke", {})),
  path("token-revoke-200", "token", "Revoking a token is the one request path that calls the account's config object directly.", { status: 200, outcome: "ok", op: "token.revoke", "touch.config": 1, "touch.issue": 0, "touch.namespace": 0, "touch.shard": 0, "out.gateway": "AccountConfigDO.revoke,ConfigEntry" }, ["AccountConfigDO.revoke", "config.transition", "ConfigEntry POST /purge"], (v) => SEND("POST", "/v1/tokens/revoke", { token_id: v("token_id.victim"), expires_at: Number(v("expires_at.victim")) })),
  eventually(75_000, path("token-revoked-401", "token", "A revoked token is refused within the revocation record's staleness bound (30 s in isolate memory, then a cached read). Eventually, not at once: see attempts and waited_ms.", { status: 401, outcome: "401", op: "issue.get", "touch.total": 0, "calls.IssueDO": 0 }, [], () => GET(FIX, {}, "victim"))),

  // ---- archive: last, because it stops writes to the namespace
  path("namespace-patch-invalid-400", "namespace", "A namespace patch whose body does not decode is refused at the gateway.", { status: 400, outcome: "400", op: "namespace.patch", ...QUIET }, [], () => SEND("PATCH", NAMESPACE, { archived: "yes" })),
  path("namespace-patch-stale-412", "namespace", "If-Match with a revision the namespace is not at is refused by the namespace object. No shard is called.", { status: 412, outcome: "precondition_failed", "touch.namespace": 1, "touch.shard": 0, "calls.IndexShard": 0 }, ["NamespaceDO.patch"], () => SEND("PATCH", NAMESPACE, { archived: true }, { "if-match": '"99"' })),
  path("namespace-patch-missing-404", "namespace", "Patching a namespace that does not exist calls its object once and writes nothing.", { status: 404, outcome: "not_found", "touch.namespace": 1, "touch.shard": 0, "calls.IndexShard": 0, "sql.writes": 0 }, ["NamespaceDO.patch"], () => SEND("PATCH", `${NAMESPACE}-missing`, { archived: true })),
  path("namespace-archive-200", "namespace", "Archiving is one NamespaceDO call, one put to the namespace's home shard, and a purge of the cached namespace record.", { status: 200, outcome: "ok", op: "namespace.patch", "touch.namespace": 1, "touch.issue": 0, "calls.NamespaceDO": 1, "calls.IndexShard": 1, "body.state": "archived" }, ["NamespaceDO.patch", "namespace.transition", "IndexShard.put", "ConfigEntry POST /purge"], () => SEND("PATCH", NAMESPACE, { archived: true })),
  eventually(75_000, path("issue-create-archived-409", "issue-create", "Archiving stops issue writes within about 60 seconds: the gateway refuses from its cached namespace record and the issue object is never called. Eventually, not at once: see attempts and earlier_statuses.", { status: 409, outcome: "archived", op: "issue.create", "touch.issue": 0, "touch.shard": 0, "touch.namespace": 0, "calls.IssueDO": 0, "calls.IndexShard": 0 }, [], (_v, attempt) => SEND("PUT", `${NAMESPACE}/issues/after-archive-${attempt}`, { title: "after archive" }, { "idempotency-key": run_id }))),
  eventually(75_000, path("comment-add-archived-409", "comments", "A comment is an issue write too: refused from the cached namespace record once the archive is known.", { status: 409, outcome: "archived", op: "comment.add", "touch.issue": 0, "calls.IssueDO": 0 }, [], () => SEND("POST", `${FIX}/comments`, { body: "after archive" }))),
  path("issue-get-archived-200", "issue-read", "Reads do not consult the namespace record: an issue in an archived namespace still reads, from its one object.", { status: 200, outcome: "ok", ...READ }, ["IssueDO.get"], () => GET(FIX)),
  path("comment-edit-archived-200", "comments", "Observed, not a stated guarantee: comment edit does not read the namespace record, so it still succeeds in an archived namespace.", { status: 200, outcome: "ok", "touch.issue": 1, "calls.IssueDO": 1 }, ["IssueDO.editComment"], () => SEND("PATCH", `${FIX}/comments/2`, { body: "edited after archive" })),

  // ---- growth: a fresh namespace for the burst (the burst itself is sent by `burst` below)
  path("growth-namespace-create-201", "growth", "The namespace the burst is written into. Its issue pool has no stored record yet: two shards, version 0.", { status: 201, outcome: "ok", "touch.namespace": 1, "calls.NamespaceDO": 1 }, ["NamespaceDO.create"], () => req("PUT", `/v1/namespaces/${BURST}`, none, { "idempotency-key": run_id }, "admin")),
];

// Paths whose request is one of the burst's creates, chosen afterwards from what the telemetry says about them.
type Chosen = Readonly<{ id: string; claim: string; expect: Expect; needs: readonly string[]; select: string }>;
const chosen: readonly Chosen[] = [
  { id: "growth-create-unindexed-201", select: "unindexed", claim: "Under a burst every shard the create tried answers busy. The create still commits in the issue and returns 201 with indexed=false: the issue exists, the row is owed.", expect: { status: 201, outcome: "ok", indexed: false, "touch.issue": 1, "calls.IssueDO": 1, "put.outcomes": ["busy", "busy,busy"], "header.x-indexed": "false" }, needs: ["IssueDO.create", "issue.transition", "shard.put"] },
  { id: "growth-create-rehome-201", select: "rehome", claim: "A shard over its write budget answers busy for a new id; the issue then sends the row to its second candidate (re-home). Two puts to two shards, the second ok.", expect: { status: 201, outcome: "ok", rehome: true, indexed: true, "touch.issue": 1, "touch.shard": 2, "calls.IssueDO": 1, "put.outcomes": ["busy,ok", "sealed,ok"], "put.shards": 2 }, needs: ["IssueDO.create", "IndexShard.put", "shard.put"] },
  { id: "growth-pool-grow-201", select: "grow", claim: "Growth is asked for by a busy shard, off the write path, and performed by the account's config object. The only calls it makes are setPool to shards (announce the new shards, then open them): no row moves. The create whose trace holds it is whichever one the telemetry filed the asking put under.", expect: { status: 201, "out.AccountConfigDO": "IndexShard.setPool" }, needs: ["AccountConfigDO.grow", "config.transition", "IndexShard.setPool", "shard.setPool"] },
];
const afterBurst: readonly Path[] = [
  path("growth-list-after-grow-200", "growth", "After growth a list covers all four shards: a lister holding the old record reads its two shards, sees the newer pool version echoed, refetches the record and reads all four before answering.", { status: 200, outcome: "ok", "pool.k": 4, "touch.issue": 0, "calls.IssueDO": 0 }, ["ListEntry GET /list", "IndexShard.top"], () => GET(`/v1/namespaces/${BURST}/issues?per_page=5`)),
  path("growth-audit-shard-3-200", "growth", "The audit of the grown pool reports four shards.", { status: 200, outcome: "ok", "body.shards": 4, "body.shard": 3 }, ["IndexShard.top"], () => GET(`/v1/namespaces/${BURST}/audit?shard=3&limit=5`)),
];

// ---- sending ---------------------------------------------------------------------------------------------------

const call = async (r: Req, token: string): Promise<Got> => {
  const init = { method: r.method, headers: { ...r.headers, ...(r.auth === "none" ? {} : { authorization: `Bearer ${token}` }) } };
  const res = await fetch(`${base}${r.path}`, r.body.t === "some" ? { ...init, body: JSON.stringify(r.body.value) } : init);
  return { status: res.status, headers: res.headers, text: await res.text(), ray: getOr(head(getOr(option(res.headers.get("cf-ray")), "").split("-")), "") };
};

type Entry = Readonly<{ id: string; ray: string; select: string; status: number; expect: Bag; needs: readonly string[]; rest: Bag }>;
const headerOf = (got: Got, name: string): string => getOr(option(got.headers.get(name)), "");
const responseOf = (got: Got): Bag => ({
  status: got.status,
  headers: { etag: headerOf(got, "etag"), "x-indexed": headerOf(got, "x-indexed"), "x-read-token": got.headers.has("x-read-token"), link: headerOf(got, "link"), "cf-cache-status": headerOf(got, "cf-cache-status") },
  body: got.text.slice(0, 500),
  fields: Object.fromEntries(Object.entries(getOr(andThen(json(got.text), bag), {})).flatMap(([k, x]): readonly (readonly [string, Scalar])[] => (k === "token" ? [] : match(scalar(x), { some: (s) => [[k, s] as const], none: () => [] })))),
});
const requestOf = (r: Req): Bag => ({
  method: r.method,
  path: r.path,
  headers: { ...r.headers, ...(r.auth === "none" ? {} : { authorization: "Bearer <token>" }), ...(Object.hasOwn(r.headers, "x-read-token") ? { "x-read-token": "<read-token>" } : {}) },
  body: nullable(r.body),
});

type Tried = Readonly<{ got: Got; attempts: number; waited_ms: number; earlier: readonly number[] }>;
const attempt = async (p: Path, v: Vars, token: (auth: string) => string, started: number, earlier: readonly number[]): Promise<Tried> => {
  const r = p.send(v, earlier.length + 1);
  const got = await call(r, token(r.auth));
  const waited_ms = Date.now() - started;
  const done = got.status === p.expect["status"] || waited_ms >= p.within_ms;
  await (done ? Promise.resolve() : sleep(2_000));
  return done ? { got, attempts: earlier.length + 1, waited_ms, earlier } : attempt(p, v, token, started, [...earlier, got.status]);
};

type Sent = Readonly<{ vars: Flat; entries: readonly Entry[]; resending: boolean }>;
const sendAll = (paths: readonly Path[], from: Sent): Promise<Sent> =>
  paths.reduce<Promise<Sent>>(async (before, p) => {
    const sent = await before;
    const v: Vars = (name) => String(getOr(lookup(sent.vars, name), ""));
    const token = (auth: string): string => (auth === "magic" ? magic : auth === "garbage" ? "garbage" : v(`token.${auth}`));
    const tried = await attempt(p, v, token, Date.now(), []);
    const body = getOr(json(tried.got.text), {});
    const saved = p.save(tried.got, body);
    Object.entries(saved).filter(([k]) => k.startsWith("token.")).forEach(([, t]) => secrets.add(String(t)));
    const wanted = filter === "" || p.id.includes(filter) || p.group === filter;
    console.log(`${tried.got.status === p.expect["status"] ? "ok  " : "FAIL"} ${String(tried.got.status).padEnd(4)} ${p.id}${tried.attempts > 1 ? ` (attempt ${tried.attempts}, ${tried.waited_ms} ms, earlier ${tried.earlier.join(" ")})` : ""}`);
    const r = p.send(v, tried.attempts);
    const entry: Entry = {
      id: p.id,
      ray: tried.got.ray,
      select: "",
      status: tried.got.status,
      expect: p.expect,
      needs: p.needs,
      rest: { id: p.id, group: p.group, claim: p.claim, request: requestOf(r), response: responseOf(tried.got), attempts: tried.attempts, waited_ms: tried.waited_ms, earlier_statuses: tried.earlier, expect: p.expect, needs: p.needs, select: "", resent: from.resending },
    };
    return { ...sent, vars: { ...sent.vars, ...saved }, entries: wanted ? [...sent.entries, entry] : sent.entries };
  }, Promise.resolve(from));

// The burst: creates into a fresh namespace faster than two shards accept, so shards answer busy, issues re-home,
// and the pool grows 2 -> 4. A shard's budget is 80 new rows/s averaged over a 30 s window, so a shard turns busy
// only after about 2,400 rows inside 30 s: about 4,800 creates at more than 160/s. Fewer cannot trigger it.
// Every create is recorded in evidence/burst.json.
const BURST_N = 6_000;
const BURST_AT_ONCE = 200;
type Create = Readonly<{ key: string; ray: string; status: number; indexed: string }>;
const burst = async (token: string): Promise<readonly Create[]> => {
  const one = async (n: number): Promise<Create> => {
    const key = `b-${n}`;
    const got = await call(SEND("PUT", `/v1/namespaces/${BURST}/issues/${key}`, { title: `Burst ${n}` }, { "idempotency-key": run_id }), token).catch((): Got => ({ status: 0, headers: new Headers(), text: "", ray: "" }));
    return { key, ray: got.ray, status: got.status, indexed: headerOf(got, "x-indexed") };
  };
  const worker = async (w: number, done: readonly Create[]): Promise<readonly Create[]> => {
    const n = w + done.length * BURST_AT_ONCE;
    return n >= BURST_N ? done : worker(w, [...done, await one(n)]);
  };
  const lanes = await Promise.all(Array.from({ length: BURST_AT_ONCE }, (_x, w) => worker(w, [])));
  return lanes.flat();
};

// ---- telemetry -------------------------------------------------------------------------------------------------

const exec = promisify(execFile);
type Filter = Readonly<{ key: string; operation: string; type: string; value: Scalar }>;
const f = (key: string, operation: string, value: Scalar): Filter => ({ key, operation, type: Number.isFinite(value) ? "number" : value === true || value === false ? "boolean" : "string", value });
const result = object({ events: object({ events: maybe(array(any)) }) });
type Window = Readonly<{ from: number; to: number }>;

let failed_queries = 0;
const LIMIT = 2_000;
const query = async (w: Window, filters: readonly Filter[]): Promise<readonly unknown[]> => {
  const body = { queryId: "adhoc", timeframe: w, view: "events", limit: LIMIT, parameters: { filters: [f("$metadata.service", "eq", "issues"), ...filters] } };
  const ran = await exec("npx", ["cf", "o11y", "telemetry", "query", "--body", JSON.stringify(body)], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 }).then(
    (r) => some(r.stdout),
    () => none,
  );
  const parsed = andThen(andThen(ran, json), result);
  // A query that fails to decode is counted, never read as "no events".
  failed_queries += parsed.t === "none" ? 1 : 0;
  return getOr(andThen(parsed, (p) => p.events.events), []);
};
// `in` takes a comma-separated string. A full page may be a truncated one: split the batch and ask again.
const queryIn = async (w: Window, key: string, values: readonly string[], size: number, extra: readonly Filter[] = []): Promise<readonly unknown[]> => {
  const pages = await Promise.all(
    chunks(values, size).map(async (batch) => {
      const events = await query(w, [f(key, "in", batch.join(",")), ...extra]);
      return events.length >= LIMIT && batch.length > 1 ? queryIn(w, key, batch, Math.ceil(batch.length / 2), extra) : events;
    }),
  );
  return pages.flat();
};

const meta = (e: unknown, k: string): string => text(e, `$metadata.${k}`);
const src = (e: unknown, k: string): string => text(e, `source.${k}`);
const isSpan = (e: unknown): boolean => meta(e, "type") === "span";
const entrypoint = (e: unknown): string => src(e, "cloudflare.entrypoint");
// $metadata.id is not unique (two invocations in the same millisecond can share one), so identity is the whole address.
const byId = (events: readonly unknown[]): readonly unknown[] =>
  [...new Map(events.map((e) => [["id", "traceId", "spanId", "type", "timestampNamespace", "message"].map((k) => meta(e, k)).join("|"), e] as const)).values()];

const ACTORS = ["IssueDO", "NamespaceDO", "IndexShard", "AccountConfigDO", "ListEntry", "ConfigEntry"];
const HOSTS: Readonly<Record<string, string>> = { "config.internal": "ConfigEntry", "list.internal": "ListEntry" };
const GATEWAY_KEYS = ["op", "outcome", "status", "account", "namespace", "indexed", "rehome", "index_lag_ms", "pool.k", "pool.version", "cache.status", "config.miss", "minted.scope"];
const LOG_DROP = ["span", "token.id", "minted.id", "level"];

type Span = Readonly<{
  span_id: string;
  parent_span_id: string;
  name: string;
  kind: "gateway" | "do" | "entry" | "storage" | "log" | "other";
  class: string; // the entrypoint or object class the span ran in ("gateway" for the default entrypoint)
  from: string;
  to: string;
  method: string;
  start_ms: number;
  duration_ms: number;
  outcome: string;
  attrs: Flat;
}>;

type Seen = Readonly<{ spans: readonly Span[]; observed: Flat; trace_id: string; trace_ids: readonly string[]; version: string; missing: readonly string[]; foreign_events: number }>;

// Turn the raw events of one request into ordered spans. `shards` names an IndexShard object id when known.
// `lenient` keeps other requests' calls that the telemetry files in these traces (the growth trace is made of them).
const normalize = (ray: string, events: readonly unknown[], shards: Flat, response: Bag, lenient: boolean): Seen => {
  const ordered = events.toSorted((a, b) => meta(a, "timestampNamespace").localeCompare(meta(b, "timestampNamespace")));
  const spans = new Map(ordered.filter(isSpan).map((e) => [meta(e, "spanId"), e] as const));
  const root = find(ordered, (e) => isSpan(e) && meta(e, "parentSpanId") === "" && entrypoint(e) === "" && src(e, "cloudflare.ray_id") === ray);
  const t0 = getOr(map(root, (e) => number(e, "timestamp")), getOr(map(head(ordered), (e) => number(e, "timestamp")), 0));
  // Who a span ran in: its own entrypoint, else its parent's, else the gateway for the parentless root.
  const actor = (e: unknown): string =>
    entrypoint(e) !== ""
      ? entrypoint(e)
      : meta(e, "parentSpanId") === ""
        ? "gateway"
        : getOr(map(option(spans.get(meta(e, "parentSpanId"))), actor), "");
  const parentActor = (e: unknown): string => getOr(map(option(spans.get(meta(e, "parentSpanId"))), actor), "");
  const objectId = (e: unknown): string => (src(e, "cloudflare.durable_object.id") === "" ? src(e, "objectId") : src(e, "cloudflare.durable_object.id"));
  const common = (e: unknown): Flat => ({
    ...(objectId(e) === "" ? {} : { object_id: objectId(e) }),
    ...(entrypoint(e) === "IndexShard" && Object.hasOwn(shards, objectId(e)) ? { shard: String(shards[objectId(e)]) } : {}),
    ...(meta(e, "traceId") === getOr(map(root, (r) => meta(r, "traceId")), "") ? {} : { trace_id: meta(e, "traceId") }),
    ...(src(e, "cloudflare.colo") === "" ? {} : { colo: src(e, "cloudflare.colo") }),
  });
  // A busy object's invocation span also holds the inner spans of other callers' calls. An inner call
  // names its caller span; one whose caller is not in these traces belongs to another request, with its logs and SQL.
  const caller = (e: unknown): string => src(e, "jsrpc.caller_span_id");
  const foreign = (e: unknown): boolean => !lenient && caller(e) !== "" && !spans.has(caller(e));
  // The mirror image: a callee's inner span that sits under another invocation's span (it was fetched by its
  // caller's span id). With no invocation span of its own in these traces, it stands for the call.
  const invoked = (e: unknown): boolean => [...spans.values()].some((x) => src(x, "cloudflare.handler_type") === "jsrpc" && meta(x, "parentSpanId") === caller(e));
  const adopted = (e: unknown): boolean => meta(e, "spanName") === "jsRpcCall" && caller(e) !== "" && !invoked(e) && (spans.has(caller(e)) || lenient);
  const alien = (e: unknown): boolean => foreign(e) || getOr(map(option(spans.get(meta(e, isSpan(e) ? "parentSpanId" : "spanId"))), foreign), false);
  const logs = ordered.filter((e) => !isSpan(e) && src(e, "span") !== "");
  const spanOf = (e: unknown): Span => {
    const name = meta(e, "spanName");
    const handler = src(e, "cloudflare.handler_type");
    const host = getOr(map(option(/^https:\/\/([^/]+)/.exec(src(e, "url.full"))), (m) => String(m[1])), "");
    const area = `/${getOr(head(src(e, "url.path").split("/").slice(1)), "")}`;
    const method = src(e, "jsrpc.method");
    const at = { span_id: meta(e, "spanId"), parent_span_id: meta(e, "parentSpanId"), start_ms: number(e, "timestamp") - t0, duration_ms: number(e, "source.durationMS") };
    const http = { ...common(e), "url.path": src(e, "url.path"), "http.status": number(e, "source.http.response.status_code") };
    // The callee's own attributes (outcome, effects, revision) are on its inner jsRpcCall span.
    // The callee's answer is the first line it logged (its transition); later lines are shard replies and sends.
    const inner = getOr(find([...spans.values()], (c) => meta(c, "spanName") === "jsRpcCall" && caller(c) === meta(e, "parentSpanId")), {});
    const spoke = getOr(find(logs, (l) => meta(l, "spanId") === meta(inner, "spanId") && meta(inner, "spanId") !== ""), inner);
    return root.t === "some" && root.value === e
      ? { ...at, name: "gateway", kind: "gateway", class: "gateway", from: "client", to: "gateway", method: src(e, "http.request.method"), outcome: src(e, "outcome"), attrs: { ...http, ...gatewayAttrs(e) } }
      : name.startsWith("durable_object_storage")
        ? { ...at, name: name.replace("durable_object_storage_", "sql."), kind: "storage", class: actor(e), from: actor(e), to: "storage", method: src(e, "db.operation.name"), outcome: "", attrs: { ...common(e), query: src(e, "db.query.text").replaceAll(/\s+/g, " ").slice(0, 160) } }
        : handler === "jsrpc"
          ? { ...at, name: `${entrypoint(e)}.${method}`, kind: "do", class: entrypoint(e), from: parentActor(e), to: entrypoint(e), method, outcome: src(spoke, "outcome"), attrs: { ...common(e), ...Object.fromEntries(flat(getOr(dig(spoke, "source"), {}), "").filter(([k]) => ["effects", "revision", "indexed_revision", "id", "pool_version", "writable", "growth", "pool.k", "pool.version"].includes(k))) } }
          : adopted(e)
            ? { ...at, name: `${entrypoint(e)}.${method}`, kind: "do", class: entrypoint(e), from: getOr(map(option(spans.get(caller(e))), actor), ""), to: entrypoint(e), method, outcome: src(getOr(find(logs, (l) => meta(l, "spanId") === meta(e, "spanId")), e), "outcome"), attrs: { ...common(e), caller_span_id: caller(e), adopted: true } }
          : handler === "fetch" && entrypoint(e) !== ""
            ? { ...at, name: `${entrypoint(e)} ${src(e, "http.request.method")} ${area}`, kind: "entry", class: entrypoint(e), from: parentActor(e), to: entrypoint(e), method: src(e, "http.request.method"), outcome: src(e, "outcome") === "" ? src(e, "cloudflare.outcome") : src(e, "outcome"), attrs: { ...http, side: "callee" } }
            : name === "fetch" && Object.hasOwn(HOSTS, host)
              ? { ...at, name: `fetch ${String(HOSTS[host])} ${area}`, kind: "entry", class: actor(e), from: actor(e), to: String(HOSTS[host]), method: src(e, "http.request.method"), outcome: "", attrs: { ...http, side: "caller" } }
              : { ...at, name, kind: "other", class: actor(e), from: actor(e), to: method === "send" && src(e, "jsrpc.target_kind") === "fetcher" ? "stream" : actor(e), method, outcome: "", attrs: common(e) };
  };
  const own = logs.filter((e) => spans.has(meta(e, "spanId")) && !alien(e));
  const kept = ordered.filter((e) => isSpan(e) && !alien(e));
  const logOf = (e: unknown): Span => {
    const where = getOr(map(option(spans.get(meta(e, "spanId"))), actor), "");
    return { span_id: "", parent_span_id: meta(e, "spanId"), name: src(e, "span"), kind: "log", class: where, from: where, to: src(e, "span") === "stream.send" ? "stream" : where, method: src(e, "method"), start_ms: number(e, "timestamp") - t0, duration_ms: 0, outcome: src(e, "outcome"), attrs: Object.fromEntries(flat(getOr(dig(e, "source"), {}), "").filter(([k]) => !LOG_DROP.includes(k) && !k.startsWith("touch."))) };
  };
  const said = find(ordered, (e) => !isSpan(e) && src(e, "span") === "gateway" && meta(e, "rayId") === ray);
  const all = [...kept.map((e) => ({ at: meta(e, "timestampNamespace"), span: spanOf(e) })), ...own.map((e) => ({ at: meta(e, "timestampNamespace"), span: logOf(e) }))].toSorted((a, b) => a.at.localeCompare(b.at)).map((x) => x.span);
  const callees = all.filter((s) => s.kind === "do" || (s.kind === "entry" && s.attrs["side"] === "callee"));
  const writes = all.filter((s) => s.kind === "storage" && /^(INSERT|UPDATE|DELETE|CREATE)/.test(String(s.attrs["query"])));
  const puts = all.filter((s) => s.name === "IndexShard.put");
  // Commit and send are compared on the entity's own clock: its first SQL write and its first outgoing put call.
  const entity = (s: Span): boolean => s.class === "IssueDO" || s.class === "NamespaceDO";
  const commit = map(head(writes.filter(entity)), (s) => s.start_ms);
  const sent = map(head(all.filter((s) => entity(s) && s.kind === "other" && s.name === "jsRpcCall" && s.method === "put")), (s) => s.start_ms);
  const observed: Flat = {
    // The gateway logs the same attributes it sets on its span: when the span was not ingested, the line stands in.
    ...getOr(map(orElse(root, () => said), gatewayAttrs), {}),
    observed_from: root.t === "some" ? "span" : said.t === "some" ? "log" : "nothing",
    ...Object.fromEntries(ACTORS.map((a) => [`calls.${a}`, callees.filter((s) => s.to === a).length] as const)),
    ...Object.fromEntries(unique(callees.map((s) => s.from)).filter((a) => a !== "").map((a) => [`out.${a}`, unique(callees.filter((s) => s.from === a).map((s) => (s.kind === "do" ? s.name : s.to))).toSorted().join(",")] as const)),
    "sql.writes": writes.length,
    "put.outcomes": puts.map((s) => s.outcome).join(","),
    "put.shards": unique(puts.map((s) => String(s.attrs["object_id"]))).length,
    put_after_commit: commit.t === "some" && sent.t === "some" && sent.value >= commit.value && all.filter((s) => s.to === "IndexShard" && s.kind === "do").every((s) => s.method === "put"),
    ...flatOf(getOr(dig(response, "fields"), {}), "body"),
    "header.link": text(response, "headers.link") !== "",
    "header.x-indexed": text(response, "headers.x-indexed"),
  };
  // Complete: the root is there, every name the path needs is there, and every object call that left has its callee.
  const dangling = all.filter((s) => s.kind === "other" && s.name === "durable_object_subrequest" && !callees.some((c) => c.kind === "do" && all.some((mid) => (mid.span_id === c.parent_span_id || mid.span_id === c.attrs["caller_span_id"]) && all.some((sess) => sess.span_id === mid.parent_span_id && sess.parent_span_id === s.span_id))));
  return {
    spans: all,
    observed,
    trace_id: getOr(map(root, (r) => meta(r, "traceId")), ""),
    trace_ids: unique(ordered.map((e) => meta(e, "traceId"))),
    version: getOr(head(ordered.map((e) => src(e, "cloudflare.script_version.id")).filter((x) => x !== "")), ""),
    missing: [...(root.t === "some" ? [] : ["gateway"]), ...dangling.map((s) => `callee of ${s.span_id}`), ...kept.filter((e) => !lenient && caller(e) === "" && meta(e, "parentSpanId") !== "" && !spans.has(meta(e, "parentSpanId"))).map((e) => `parent of ${meta(e, "spanName")}`)],
    foreign_events: logs.length - own.length + ordered.filter(isSpan).length - kept.length,
  };
};

const gatewayAttrs = (e: unknown): Flat => Object.fromEntries(flat(getOr(dig(e, "source"), {}), "").filter(([k]) => GATEWAY_KEYS.includes(k) || k.startsWith("touch.")));

type Collected = Readonly<{ entry: Entry; events: readonly unknown[]; seen: Seen; verified: boolean; complete: boolean }>;
const judge = (entry: Entry, events: readonly unknown[], shards: Flat): Collected => {
  const seen = normalize(entry.ray, events, shards, getOr(andThen(lookup(entry.rest, "response"), bag), {}), entry.select === "grow");
  const missing = [...seen.missing, ...entry.needs.filter((n) => !seen.spans.some((s) => s.name.startsWith(n)))];
  const allowed = (want: unknown): readonly Scalar[] => getOr(array(scalar)(want), somes([scalar(want)]));
  const verified = entry.ray !== "" && Object.entries(entry.expect).every(([k, want]) => match(lookup(seen.observed, k), { some: (got) => allowed(want).includes(got), none: () => false })) && allowed(entry.expect["status"]).includes(entry.status);
  return { entry, events, seen: { ...seen, missing }, verified, complete: missing.length === 0 };
};

// One round: rays -> every trace that carries the ray -> every event of those traces -> log lines linked by span id.
const DO_CLASSES = ["IssueDO", "NamespaceDO"];
const gather = async (w: Window, entries: readonly Entry[]): Promise<ReadonlyMap<string, readonly unknown[]>> => {
  const rays = unique(entries.map((e) => e.ray).filter((r) => r !== ""));
  const tagged = await queryIn(w, "$metadata.rayId", rays, 40);
  const traceRay = new Map(tagged.map((e) => [meta(e, "traceId"), meta(e, "rayId")] as const));
  const traced = await queryIn(w, "$metadata.traceId", [...traceRay.keys()], 8);
  const rayOf = (e: unknown): string => getOr(option(traceRay.get(meta(e, "traceId"))), "");
  // A call whose callee is not in its own trace: a busy object files the callee under the trace that opened its
  // invocation. The callee's inner span names its caller, so it is found by that and adopted.
  const answered = new Set(traced.map((e) => src(e, "jsrpc.caller_span_id")));
  const unanswered = traced.filter((e) => isSpan(e) && meta(e, "spanName") === "jsRpcCall" && src(e, "jsrpc.target_kind") === "fetcher" && src(e, "jsrpc.method") !== "send" && !answered.has(meta(e, "spanId")));
  const callerRay = new Map(unanswered.map((e) => [meta(e, "spanId"), rayOf(e)] as const));
  const adopted = await queryIn(w, "jsrpc.caller_span_id", [...callerRay.keys()], 60);
  const adoptedRay = new Map(adopted.map((e) => [meta(e, "spanId"), getOr(option(callerRay.get(src(e, "jsrpc.caller_span_id"))), "")] as const));
  const said = await queryIn(w, "$metadata.spanId", [...adoptedRay.keys()], 60, [f("$metadata.type", "eq", "cf-worker")]);
  const callee = traced.filter((e) => isSpan(e) && DO_CLASSES.includes(entrypoint(e)) && meta(e, "spanName") === "jsRpcCall" && src(e, "jsrpc.target_kind") !== "fetcher");
  const spanRay = new Map([...callee.map((e) => [meta(e, "spanId"), rayOf(e)] as const), ...adoptedRay]);
  const linked = await queryIn(w, "$metadata.spanId", callee.map((e) => meta(e, "spanId")), 60, [f("span", "eq", "stream.send")]);
  const pairs = [...traced.map((e) => [rayOf(e), e] as const), ...[...adopted, ...said, ...linked].map((e) => [getOr(option(spanRay.get(meta(e, "spanId"))), ""), e] as const)];
  return new Map(rays.map((ray) => [ray, byId(pairs.filter(([r]) => r === ray).map(([, e]) => e))] as const));
};

// Burst paths have no ray until the telemetry says which creates re-homed, were refused, or made a shard ask for
// growth. Telemetry is lossy under the burst, so each path gets several candidates and keeps the best-evidenced one.
const CANDIDATES = 12;
const candidates = async (w: Window, e: Entry, creates: readonly Create[]): Promise<readonly Entry[]> => {
  const mine = (extra: readonly Filter[]): Promise<readonly unknown[]> => query(w, [f("namespace", "eq", BURST), f("op", "eq", "issue.create"), f("$metadata.type", "eq", "span"), ...extra]);
  const grown = async (): Promise<readonly unknown[]> => {
    const grows = await query(w, [f("span", "eq", "config.transition"), f("method", "eq", "grow")]);
    return grows.length === 0 ? [] : queryIn(w, "$metadata.traceId", unique(grows.map((g) => meta(g, "traceId"))).slice(0, CANDIDATES), CANDIDATES, [f("$metadata.type", "eq", "span")]);
  };
  const hits = e.ray !== "" ? [] : e.select === "rehome" ? await mine([f("rehome", "eq", true), f("indexed", "eq", true)]) : e.select === "grow" ? await grown() : await mine([f("indexed", "eq", false), f("touch.shard", "gt", 0)]);
  const rays = e.ray !== "" ? [e.ray] : unique(hits.map((h) => meta(h, "rayId")).filter((r) => r !== "")).slice(0, CANDIDATES);
  return rays.map((ray) =>
    match(find(creates, (c) => c.ray === ray), {
      none: (): Entry => ({ ...e, ray }),
      some: (c): Entry => ({
        ...e,
        ray,
        status: c.status,
        rest: { ...e.rest, request: requestOf(SEND("PUT", `/v1/namespaces/${BURST}/issues/${c.key}`, { title: `Burst ${c.key.slice(2)}` }, { "idempotency-key": run_id })), response: { status: c.status, headers: { etag: "", "x-indexed": c.indexed, "x-read-token": true, link: "", "cf-cache-status": "" }, body: "(not kept: one of the burst's creates, see burst.json)", fields: {} } },
      }),
    }),
  );
};
const best = (options: readonly Collected[]): Option<Collected> =>
  orElse(orElse(orElse(find(options, (c) => c.verified && c.complete), () => find(options, (c) => c.verified)), () => find(options, (c) => c.complete)), () => head(options));

// An audit of shard n calls shard 0 (summary) and shard n (top): that names two object ids per pool.
const shardNames = (done: readonly Collected[]): Flat => {
  const ids = (id: string): readonly string[] => getOr(map(find(done, (c) => c.entry.id === id), (c) => unique(c.seen.spans.filter((s) => s.to === "IndexShard" && s.kind === "do").map((s) => String(s.attrs["object_id"])))), []);
  const zero = ids("audit-shard-0-200");
  const one = ids("audit-shard-1-200").filter((id) => !zero.includes(id));
  const pool = `idx:smoke/${run_id}`;
  return { ...(zero.length === 1 ? { [String(zero[0])]: `${pool}#0` } : {}), ...(zero.length === 1 && one.length === 1 ? { [String(one[0])]: `${pool}#1` } : {}) };
};

// Rounds end when everything is complete, at the deadline, or after STALL rounds without progress.
const STALL = 5;
const collect = async (w: Window, entries: readonly Entry[], creates: readonly Create[], deadline: number, round: number, before: readonly Collected[], stalled = 0): Promise<readonly Collected[]> => {
  const settled = before.filter((c) => c.complete && c.entry.ray !== "");
  const pending = entries.filter((e) => !settled.some((c) => c.entry.id === e.id));
  const options = await Promise.all(pending.map((e) => (e.select === "" ? Promise.resolve([e]) : candidates(w, e, creates))));
  const events = await gather({ from: w.from, to: Date.now() + 60_000 }, options.flat());
  const fresh = somes(options.map((o) => best(o.map((e) => judge(e, getOr(option(events.get(e.ray)), []), {})))));
  const merged = entries.map((e) => getOr(orElse(find(settled, (c) => c.entry.id === e.id), () => find(fresh, (c) => c.entry.id === e.id)), judge(e, [], {})));
  const left = merged.filter((c) => !c.complete).length;
  console.log(`collect round ${round}: ${merged.length - left}/${merged.length} complete${failed_queries > 0 ? `, ${failed_queries} failed queries` : ""}`);
  const idle = merged.length - left > settled.length || merged.length - left === 0 || merged.some((c) => c.entry.ray === "") ? 0 : stalled + 1;
  const stop = left === 0 || Date.now() >= deadline || idle >= STALL;
  await (stop ? Promise.resolve() : sleep(10_000));
  return stop ? merged : collect(w, entries, creates, deadline, round + 1, merged, idle);
};

// ---- main ------------------------------------------------------------------------------------------------------

const started = Date.now();
const entryOf: Decoder<Entry> = (u) =>
  andThen(bag(u), (rest) =>
    map(object({ id: str, ray: str, select: str, expect: bag, needs: array(str), response: object({ status: int }) })(u), (e) => ({ id: e.id, ray: e.ray, select: e.select, status: e.response.status, expect: e.expect, needs: e.needs, rest })),
  );
// In --collect the rays come from the file; claim, expect and needs come from the table above, so a claim can be
// reworded or an expectation corrected and judged against the same traces without sending anything again.
const stated = new Map<string, Readonly<{ claim: string; expect: Expect; needs: readonly string[] }>>([...table, ...afterBurst, ...chosen].map((p) => [p.id, { claim: p.claim, expect: p.expect, needs: p.needs }] as const));
const restated = (e: Entry): Entry => match(option(stated.get(e.id)), { none: () => e, some: (now) => ({ ...e, expect: now.expect, needs: now.needs, rest: { ...e.rest, ...now } }) });
const previous = collecting ? andThen(json(readFileSync(`${out}/paths.json`, "utf8")), object({ run: object({ id: str, started: str, finished: str, base: str }), paths: array(entryOf) })) : none;
const previousBurst = collecting ? getOr(andThen(json(readFileSync(`${out}/burst.json`, "utf8")), object({ creates: array(object({ key: str, ray: str, status: int, indexed: str })) })), { creates: [] }).creates : [];

const run_started = getOr(map(previous, (p) => Date.parse(p.run.started)), started);
const window: Window = { from: run_started - 10_000, to: Date.now() + 60_000 };
type Phase = Readonly<{ done: readonly Collected[]; creates: readonly Create[]; burst_ms: number; sending_ms: number }>;

// The ordinary paths are collected before the burst is sent: the burst's own telemetry (some 300,000 events)
// delays and thins everything ingested alongside it.
//
// A trace can come back incomplete. A refusal can be sent again without changing anything, so a refusal whose
// trace is still incomplete when collection stalls is sent once more (resent: true) while the namespace is still active:
// after the archive, every issue write is refused by the namespace record instead.
const live = async (): Promise<Phase> => {
  const growing = filter === "" || filter.startsWith("growth");
  const rows = growing ? table : table.filter((p) => p.group !== "growth");
  const cut = rows.findIndex((p) => p.id === "namespace-patch-invalid-400");
  const first = await sendAll(rows.slice(0, cut), { vars: {}, entries: [], resending: false });
  const early = await collect(window, first.entries, [], Date.now() + 120_000, 1, []);
  const thin = rows.slice(0, cut).filter((p) => p.within_ms === 0 && Number(p.expect["status"]) >= 400 && early.some((c) => c.entry.id === p.id && !c.complete));
  const second = await sendAll(thin, { vars: first.vars, entries: [], resending: true });
  const third = await sendAll(rows.slice(cut), { vars: first.vars, entries: [], resending: false });
  const sent_at = Date.now();
  const late = await collect(window, [...second.entries, ...third.entries], [], Date.now() + 180_000, 1, []);
  const ordinary = [...early.map((c) => getOr(find(late, (l) => l.entry.id === c.entry.id), c)), ...late.filter((l) => !early.some((c) => c.entry.id === l.entry.id))];
  const admin = String(getOr(lookup(first.vars, "token.admin"), ""));
  const burst_started = Date.now();
  const creates = growing ? await burst(admin) : [];
  const burst_ms = Date.now() - burst_started;
  const count = (p: (c: Create) => boolean): number => creates.filter(p).length;
  console.log(growing ? `burst: ${creates.length} creates in ${burst_ms} ms (${Math.round((creates.length * 1000) / Math.max(1, burst_ms))}/s), 201=${count((c) => c.status === 201)}, x-indexed=false ${count((c) => c.indexed === "false")}` : "burst: skipped");
  await (growing ? sleep(5_000) : Promise.resolve()); // growth is two config writes and a round of setPool calls
  const after = growing ? await sendAll(afterBurst, { vars: first.vars, entries: [], resending: false }) : { vars: {}, entries: [] };
  const picked = growing ? chosen.map((c): Entry => ({ id: c.id, ray: "", select: c.select, status: 0, expect: c.expect, needs: c.needs, rest: { id: c.id, group: "growth", claim: c.claim, request: {}, response: { status: 0 }, attempts: 1, waited_ms: 0, earlier_statuses: [], expect: c.expect, needs: c.needs, select: c.select, resent: false } })) : [];
  const grown = growing ? await collect(window, [...after.entries, ...picked], creates, Date.now() + 300_000, 1, []) : [];
  return { done: [...ordinary, ...grown], creates, burst_ms, sending_ms: sent_at - started + burst_ms };
};
const again = async (): Promise<Phase> => ({ done: await collect(window, getOr(map(previous, (p) => p.paths), []).map(restated), previousBurst, Date.now() + 30_000, 1, []), creates: previousBurst, burst_ms: 0, sending_ms: 0 });

const sent = collecting ? await again() : await live();
const shards = shardNames(sent.done);
const done = sent.done.map((c) => judge(c.entry, c.events, shards));

// Claims about more than one trace.
const placed = done.filter((c) => c.entry.id.startsWith("placement-create-")).map((c) => {
  const put = find(c.seen.spans, (s) => s.name === "IndexShard.put");
  return { id: c.entry.id, object_id: getOr(map(put, (s) => String(getOr(lookup(s.attrs, "object_id"), ""))), ""), shard: getOr(map(put, (s) => String(getOr(lookup(s.attrs, "shard"), ""))), "") };
});
const cross = (placed.length === 0 ? [] : [0]).map(() => (
  {
    id: "placement-two-shards",
    claim: "Creates in one namespace send their rows to different shards: placement is a random choice of two writable shards, not a hash of the key. Shard names come from the audit traces (an audit of shard n calls shard 0 and shard n).",
    paths: placed,
    observed: { distinct_shards: unique(placed.map((p) => p.object_id).filter((id) => id !== "")).length, named: placed.filter((p) => p.shard !== "").length },
    verified: unique(placed.map((p) => p.object_id).filter((id) => id !== "")).length >= 2,
  }
));

mkdirSync(`${out}/traces`, { recursive: true });
done.forEach((c) => write(`${out}/traces/${c.entry.id}.json`, { id: c.entry.id, ray: c.entry.ray, trace_ids: c.seen.trace_ids, events: c.events.toSorted((a, b) => meta(a, "timestampNamespace").localeCompare(meta(b, "timestampNamespace"))).map(prune) }));
const versions = unique(done.map((c) => c.seen.version).filter((x) => x !== ""));
write(`${out}/paths.json`, {
  run: {
    id: run_id,
    started: new Date(run_started).toISOString(),
    finished: new Date().toISOString(),
    base: getOr(map(previous, (p) => p.run.base), base),
    version: getOr(last(versions), ""),
    versions,
    filter,
    shards,
    notes: [
      "expect: a value that is an array means one of. observed: the gateway span's attributes, plus derived keys: calls.<class> (invocations seen in the traces), out.<caller> (distinct callees it called), sql.writes, put.outcomes, put.shards, put_after_commit, body.<field> and header.<name> (from the HTTP response).",
      "spans[].from/to come from parent/child span ids. from is empty for the root of a trace reached through Workers Cache (ListEntry, ConfigEntry GET): it shares the ray id with the gateway's trace but has no parent span; attrs.trace_id marks it.",
      "A log line has span_id '' and parent_span_id = the span it was written in.",
      "start_ms is each machine's own clock relative to the gateway's: a span from another colo (attrs.colo) can sit a few hundred ms early or late.",
      "foreign_events counts events the telemetry files in these traces that belong to other requests (a late log line of an earlier request; under load, other callers' calls inside a busy object's invocation). They stay in traces/<id>.json and are left out of spans.",
      "put_after_commit: the entity's first outgoing put call does not start before its first SQL write (same object, same clock), and every IndexShard call is a put. An object's clock stands still while it computes, so the two often share a millisecond; the order of effects is in the issue.transition line (store before call_shard).",
    ],
  },
  cross,
  paths: done.map((c) => ({ ...c.entry.rest, ray: c.entry.ray, trace_id: c.seen.trace_id, trace_ids: c.seen.trace_ids, version: c.seen.version, observed: c.seen.observed, verified: c.verified, complete: c.complete, missing: c.seen.missing, foreign_events: c.seen.foreign_events, spans: c.seen.spans })),
});
(collecting ? [] : [0]).forEach(() => write(`${out}/burst.json`, { namespace: BURST, sent: sent.creates.length, ms: sent.burst_ms, creates: sent.creates }));

console.log(`\n${"id".padEnd(44)} status verified complete spans`);
done.forEach((c) => {
  const unmet = Object.entries(c.entry.expect).filter(([k, want]) => !getOr(array(scalar)(want), somes([scalar(want)])).includes(getOr<Scalar>(lookup(c.seen.observed, k), "(absent)")));
  const why = [...unmet.map(([k]) => `${k}=${String(getOr<Scalar>(lookup(c.seen.observed, k), "(absent)"))}`), ...c.seen.missing.map((m) => `missing ${m}`)];
  console.log(`${c.entry.id.padEnd(44)} ${String(c.entry.status).padEnd(6)} ${String(c.verified).padEnd(8)} ${String(c.complete).padEnd(8)} ${String(c.seen.spans.length).padStart(5)}${why.length === 0 ? "" : `  ${why.join("; ")}`}`);
});
const spans = done.flatMap((c) => c.seen.spans);
const orphans = spans.filter((s) => s.from === "");
const bad = done.filter((c) => !c.verified || !c.complete).length + cross.filter((x) => !x.verified).length + failed_queries;
console.log(`
${done.length} paths: ${done.filter((c) => c.verified).length} verified, ${done.filter((c) => c.complete).length} complete; ${spans.length} spans; versions ${versions.join(", ")}
spans with no caller in the telemetry (from ""): ${orphans.length} (${unique(orphans.map((s) => s.kind)).map((k) => `${k} ${orphans.filter((s) => s.kind === k).length}`).join(", ")})
cross: ${cross.map((x) => `${x.id} ${x.verified ? "verified" : "UNVERIFIED"} ${JSON.stringify(x.observed)}`).join("; ")}
requests ${Math.round(sent.sending_ms / 1000)} s, collection ${Math.round((Date.now() - started - sent.sending_ms) / 1000)} s${failed_queries > 0 ? `; ${failed_queries} telemetry queries failed to decode` : ""}
run ${run_id} against ${base}; wrote ${out}/paths.json`);
process.exitCode = bad === 0 ? 0 : 1;
