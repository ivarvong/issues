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
const GET = (path: string, headers: Flat = {}, auth = "admin"): Req => ({ method: "GET", path, body: none, headers, auth });
const SEND = ({ method, path, body, headers, auth }: Readonly<{ method: string; path: string; body: unknown; headers: Flat; auth: string }>): Req => ({ method, path, body: some(body), headers: { ...J, ...headers }, auth });
const keep = (): Flat => ({});
const path = ({ id, group, claim, expect, needs, send, save }: Omit<Path, "within_ms">): Path => ({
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
const mint = ({ scope, actions, ttl_seconds, auth, account }: Readonly<{ scope: string; actions: readonly string[]; ttl_seconds: number; auth: string; account: Flat }>): Req =>
  SEND({ method: "POST", path: "/v1/tokens", body: { ...account, scope, actions, ttl_seconds }, headers: {}, auth });

const table: readonly Path[] = [
  // ---- tokens
  path({ id: "token-mint-magic-201", group: "token", claim: "A magic token mints an account token. Minting verifies and signs: it calls no object and writes nothing.", expect: { status: 201, op: "token.mint", ...QUIET, "calls.AccountConfigDO": 0, "sql.writes": 0 }, needs: [], send: () => mint({ scope: "*", actions: ["read", "write", "admin", "mint"], ttl_seconds: 3600, auth: "magic", account: { account: "smoke" } }), save: tokenOf("admin") }),
  path({ id: "token-mint-narrow-201", group: "token", claim: "A token mints a narrower token (one issue, read only). Still no object is called on the request path.", expect: { status: 201, op: "token.mint", ...QUIET }, needs: [], send: () => mint({ scope: `${run_id}/fix-login`, actions: ["read"], ttl_seconds: 1800, auth: "admin", account: {} }), save: tokenOf("narrow") }),
  path({ id: "token-mint-short-201", group: "token", claim: "A token with a one-second lifetime can be minted; its expiry is a claim inside the token.", expect: { status: 201, op: "token.mint", ...QUIET }, needs: [], send: () => mint({ scope: "*", actions: ["read"], ttl_seconds: 1, auth: "admin", account: {} }), save: tokenOf("short") }),
  path({ id: "token-mint-victim-201", group: "token", claim: "A token minted to be revoked later in this run.", expect: { status: 201, op: "token.mint", ...QUIET }, needs: [], send: () => mint({ scope: "*", actions: ["read"], ttl_seconds: 1800, auth: "admin", account: {} }), save: tokenOf("victim") }),
  path({ id: "token-mint-escalation-403", group: "token", claim: "A token cannot mint more than it holds: a lifetime beyond its own expiry is refused.", expect: { status: 403, outcome: "403", op: "token.mint", ...QUIET }, needs: [], send: () => mint({ scope: "*", actions: ["read"], ttl_seconds: 7200, auth: "admin", account: {} }), save: keep }),
  path({ id: "token-mint-without-mint-action-403", group: "token", claim: "A token without the mint action cannot mint at all.", expect: { status: 403, outcome: "403", op: "token.mint", ...QUIET }, needs: [], send: () => mint({ scope: `${run_id}/fix-login`, actions: ["read"], ttl_seconds: 60, auth: "narrow", account: {} }), save: keep }),
  path({ id: "token-mint-invalid-400", group: "token", claim: "A mint request with no actions is invalid.", expect: { status: 400, op: "token.mint", ...QUIET }, needs: [], send: () => mint({ scope: "*", actions: [], ttl_seconds: 60, auth: "admin", account: {} }), save: keep }),
  path({ id: "token-mint-invalid-body-400", group: "token", claim: "A mint request whose body does not decode is invalid.", expect: { status: 400, op: "token.mint", ...QUIET }, needs: [], send: () => SEND({ method: "POST", path: "/v1/tokens", body: { scope: 7 }, headers: {}, auth: "admin" }), save: keep }),
  path({ id: "token-magic-non-mint-403", group: "token", claim: "A magic token only mints: it has no account, so every other route refuses it before any object is called.", expect: { status: 403, outcome: "403", op: "namespace.list", ...QUIET }, needs: [], send: () => GET("/v1/namespaces", {}, "magic"), save: keep }),
  path({ id: "token-garbage-401", group: "token", claim: "A token that does not verify is refused at the gateway. Nothing is called.", expect: { status: 401, outcome: "401", op: "issue.get", ...QUIET, "calls.AccountConfigDO": 0 }, needs: [], send: () => GET(FIX, {}, "garbage"), save: keep }),
  path({ id: "token-missing-401", group: "token", claim: "A request with no Authorization header is refused at the gateway. Nothing is called.", expect: { status: 401, outcome: "401", op: "issue.get", ...QUIET, "calls.AccountConfigDO": 0 }, needs: [], send: () => GET(FIX, {}, "none"), save: keep }),

  // ---- namespaces, and what must happen before the namespace exists
  path({ id: "namespace-get-missing-404", group: "namespace", claim: "Reading a namespace that does not exist calls its object once and writes nothing.", expect: { status: 404, outcome: "not_found", op: "namespace.get", "touch.namespace": 1, "touch.total": 1, "calls.NamespaceDO": 1, "calls.IndexShard": 0, "sql.writes": 0 }, needs: ["NamespaceDO.get"], send: () => GET(`${NAMESPACE}-missing`), save: keep }),
  path({ id: "issue-create-missing-namespace-404", group: "issue-create", claim: "A create in a namespace that does not exist is refused from the cached namespace record. The issue object is never called.", expect: { status: 404, outcome: "not_found", op: "issue.create", "touch.issue": 0, "touch.namespace": 0, "touch.shard": 0, "calls.IssueDO": 0, "calls.IndexShard": 0 }, needs: [], send: () => SEND({ method: "POST", path: `${NAMESPACE}-missing/issues`, body: { title: "no namespace" }, headers: { "idempotency-key": "x" }, auth: "admin" }), save: keep }),
  path({ id: "issue-patch-missing-namespace-404", group: "issue-patch", claim: "A patch in a namespace that does not exist is refused from the cached namespace record. The issue object is never called.", expect: { status: 404, outcome: "not_found", op: "issue.patch", "touch.issue": 0, "calls.IssueDO": 0, "calls.IndexShard": 0 }, needs: [], send: () => SEND({ method: "PATCH", path: `${NAMESPACE}-missing/issues/x`, body: { title: "no namespace" }, headers: {}, auth: "admin" }), save: keep }),
  path({ id: "list-missing-namespace-200", group: "list", claim: "A list reads shards only. It never asks whether the namespace exists, so a missing namespace lists as empty.", expect: { status: 200, op: "issue.list", "touch.namespace": 0, "touch.issue": 0, "calls.NamespaceDO": 0, "calls.IssueDO": 0 }, needs: [], send: () => GET(`${NAMESPACE}-missing/issues`), save: keep }),
  path({ id: "namespace-invalid-name-400", group: "namespace", claim: "A name outside A-Z a-z 0-9 . _ - is refused by the router before authentication and before anything is addressed.", expect: { status: 400, outcome: "400", op: "none", ...QUIET }, needs: [], send: () => ({ method: "PUT", path: "/v1/namespaces/bad:name", body: none, headers: { "idempotency-key": "a" }, auth: "admin" }), save: keep }),
  path({ id: "namespace-create-missing-idempotency-key-400", group: "namespace", claim: "A namespace create without an Idempotency-Key is refused at the gateway.", expect: { status: 400, outcome: "400", op: "namespace.create", ...QUIET }, needs: [], send: () => ({ method: "PUT", path: NAMESPACE, body: none, headers: {}, auth: "admin" }), save: keep }),
  path({ id: "namespace-create-201", group: "namespace", claim: "Creating a namespace is one NamespaceDO call and one put to one shard of the account's namespace index, sent after the namespace is committed. The request waits up to 200 ms for the shard's answer (indexed says whether it came).", expect: { status: 201, outcome: "ok", op: "namespace.create", "touch.namespace": 1, "touch.issue": 0, "touch.config": 0, "touch.entities": 1, rehome: false, "calls.NamespaceDO": 1, "calls.IndexShard": 1, "out.NamespaceDO": "IndexShard.put", put_after_commit: true }, needs: ["NamespaceDO.create", "namespace.transition", "IndexShard.put", "shard.put", "ConfigEntry POST /purge", "stream.send"], send: () => ({ method: "PUT", path: NAMESPACE, body: none, headers: { "idempotency-key": run_id }, auth: "admin" }), save: keep }),
  path({ id: "namespace-create-replay-200", group: "namespace", claim: "The same create with the same Idempotency-Key is a replay: 200, the same revision, no second row sent.", expect: { status: 200, outcome: "ok", "touch.namespace": 1, "touch.shard": 0, "calls.IndexShard": 0, "body.revision": 1 }, needs: ["NamespaceDO.create"], send: () => ({ method: "PUT", path: NAMESPACE, body: none, headers: { "idempotency-key": run_id }, auth: "admin" }), save: keep }),
  path({ id: "namespace-create-conflict-409", group: "namespace", claim: "The same name with another Idempotency-Key conflicts. The namespace object decides; no shard is asked.", expect: { status: 409, outcome: "conflict", "touch.namespace": 1, "touch.shard": 0, "calls.NamespaceDO": 1, "calls.IndexShard": 0 }, needs: ["NamespaceDO.create"], send: () => ({ method: "PUT", path: NAMESPACE, body: none, headers: { "idempotency-key": "another" }, auth: "admin" }), save: keep }),
  path({ id: "namespace-get-200", group: "namespace", claim: "Reading a namespace touches exactly one object: the namespace.", expect: { status: 200, outcome: "ok", op: "namespace.get", "touch.namespace": 1, "touch.total": 1, "calls.NamespaceDO": 1, "calls.IndexShard": 0 }, needs: ["NamespaceDO.get"], send: () => GET(NAMESPACE), save: etagAs("namespace_etag") }),
  path({ id: "namespace-get-not-modified-304", group: "namespace", claim: "If-None-Match with the current revision answers 304 with no body; the namespace object is still the one thing asked.", expect: { status: 304, "touch.namespace": 1, "touch.total": 1, "calls.IndexShard": 0 }, needs: ["NamespaceDO.get"], send: (v) => GET(NAMESPACE, { "if-none-match": v("namespace_etag") }), save: keep }),

  // ---- issue create
  path({ id: "issue-create-put-201", group: "issue-create", claim: "A create is one IssueDO call, addressed by name, and one put to one shard. The put is the only shard call and it starts after the issue is committed. The request waits up to 200 ms for the shard's answer (indexed and touch.shard say whether it came in time). No namespace object and no config object is called by the request.", expect: { status: 201, outcome: "ok", op: "issue.create", "touch.issue": 1, "touch.namespace": 0, "touch.config": 0, "touch.entities": 1, rehome: false, "pool.k": 2, "pool.version": 0, "calls.IssueDO": 1, "calls.IndexShard": 1, "out.gateway": "IssueDO.create", "out.IssueDO": "IndexShard.put", put_after_commit: true }, needs: ["IssueDO.create", ...CREATED], send: () => SEND({ method: "PUT", path: `${NAMESPACE}/issues/Fix-Login`, body: { title: "Fix login", labels: ["bug"], body: "It is broken." }, headers: { "idempotency-key": run_id }, auth: "admin" }), save: keep }),
  path({ id: "issue-create-replay-200", group: "issue-create", claim: "The same create with the same Idempotency-Key is a replay: 200, revision 1, and no row is sent again.", expect: { status: 200, outcome: "ok", "touch.issue": 1, "touch.shard": 0, "calls.IssueDO": 1, "calls.IndexShard": 0, "body.revision": 1 }, needs: ["IssueDO.create"], send: () => SEND({ method: "PUT", path: `${NAMESPACE}/issues/fix-login`, body: { title: "Fix login" }, headers: { "idempotency-key": run_id }, auth: "admin" }), save: keep }),
  path({ id: "issue-create-conflict-409", group: "issue-create", claim: "A duplicate create is refused by the issue object alone. Uniqueness comes from the IssueDO name: exactly one IssueDO call and no shard call.", expect: { status: 409, outcome: "conflict", op: "issue.create", "touch.issue": 1, "touch.shard": 0, "touch.namespace": 0, "calls.IssueDO": 1, "calls.IndexShard": 0, "out.gateway": "IssueDO.create", "sql.writes": 0 }, needs: ["IssueDO.create", "issue.transition"], send: () => SEND({ method: "PUT", path: `${NAMESPACE}/issues/FIX-LOGIN`, body: { title: "Fix login" }, headers: { "idempotency-key": "another" }, auth: "admin" }), save: keep }),
  path({ id: "issue-create-post-201", group: "issue-create", claim: "POST creates under a generated key (a UUID derived from the Idempotency-Key): the same one IssueDO call and one shard put.", expect: { status: 201, outcome: "ok", "touch.issue": 1, "touch.namespace": 0, "touch.config": 0, "calls.IssueDO": 1, "calls.IndexShard": 1, "out.IssueDO": "IndexShard.put", put_after_commit: true }, needs: ["IssueDO.create", ...CREATED], send: () => SEND({ method: "POST", path: `${NAMESPACE}/issues`, body: { title: "Generated key" }, headers: { "idempotency-key": `${run_id}-post` }, auth: "admin" }), save: (got, body) => ({ generated: text(body, "key"), ...readToken(got) }) }),
  path({ id: "issue-create-post-replay-200", group: "issue-create", claim: "A retried POST with the same Idempotency-Key addresses the same issue: 200 and revision 1, not a second issue.", expect: { status: 200, outcome: "ok", "touch.issue": 1, "touch.shard": 0, "calls.IndexShard": 0, "body.revision": 1 }, needs: ["IssueDO.create"], send: () => SEND({ method: "POST", path: `${NAMESPACE}/issues`, body: { title: "Generated key" }, headers: { "idempotency-key": `${run_id}-post` }, auth: "admin" }), save: keep }),
  path({ id: "issue-create-missing-idempotency-key-400", group: "issue-create", claim: "A create without an Idempotency-Key is refused at the gateway. Nothing is called.", expect: { status: 400, outcome: "400", op: "issue.create", ...QUIET }, needs: [], send: () => SEND({ method: "POST", path: `${NAMESPACE}/issues`, body: { title: "no key" }, headers: {}, auth: "admin" }), save: keep }),
  path({ id: "issue-create-invalid-key-400", group: "issue-create", claim: "An issue key outside the allowed characters is refused by the router. Nothing is called.", expect: { status: 400, outcome: "400", op: "none", ...QUIET }, needs: [], send: () => SEND({ method: "PUT", path: `${NAMESPACE}/issues/bad:name`, body: { title: "x" }, headers: { "idempotency-key": "a" }, auth: "admin" }), save: keep }),
  path({ id: "issue-create-invalid-body-400", group: "issue-create", claim: "A create with an empty title is refused at the gateway. Nothing is called.", expect: { status: 400, outcome: "400", op: "issue.create", ...QUIET }, needs: [], send: () => SEND({ method: "PUT", path: `${NAMESPACE}/issues/invalid-body`, body: { title: "" }, headers: { "idempotency-key": "a" }, auth: "admin" }), save: keep }),
  ...[1, 2, 3, 4, 5, 6].map((n) =>
    path({ id: `placement-create-${n}-201`, group: "placement", claim: "Each create picks two of the pool's writable shards at random and sends its row to one. Which shard holds the row is not a function of the key.", expect: { status: 201, "touch.issue": 1, "calls.IssueDO": 1, "calls.IndexShard": 1, "out.IssueDO": "IndexShard.put" }, needs: ["IssueDO.create", "IndexShard.put"], send: () => SEND({ method: "PUT", path: `${NAMESPACE}/issues/spread-${n}`, body: { title: `Spread ${n}` }, headers: { "idempotency-key": run_id }, auth: "admin" }), save: keep }),
  ),

  // ---- issue read
  path({ id: "issue-get-200", group: "issue-read", claim: "A read touches exactly one object: the issue. No shard, no namespace object, no config.", expect: { status: 200, outcome: "ok", op: "issue.get", ...READ, "out.gateway": "IssueDO.get" }, needs: ["IssueDO.get", "issue.transition"], send: () => GET(FIX), save: etagAs("etag") }),
  path({ id: "issue-get-case-insensitive-200", group: "issue-read", claim: "Keys fold to lower case before the object is addressed: FIX-LOGIN reads the issue created as Fix-Login.", expect: { status: 200, ...READ, "body.key": "Fix-Login" }, needs: ["IssueDO.get"], send: () => GET(`${NAMESPACE}/issues/FIX-LOGIN`), save: keep }),
  path({ id: "issue-get-not-modified-304", group: "issue-read", claim: "If-None-Match with the current revision answers 304 with no body. Still exactly one object.", expect: { status: 304, ...READ }, needs: ["IssueDO.get"], send: (v) => GET(FIX, { "if-none-match": v("etag") }), save: keep }),
  path({ id: "issue-get-missing-404", group: "issue-read", claim: "Reading an issue that does not exist calls its object once and writes nothing.", expect: { status: 404, outcome: "not_found", ...READ, "sql.writes": 0 }, needs: ["IssueDO.get"], send: () => GET(`${NAMESPACE}/issues/nope`), save: keep }),

  // ---- issue patch
  path({ id: "issue-patch-listed-200", group: "issue-patch", claim: "A patch to a listed field is one IssueDO call and one put to the issue's home shard.", expect: { status: 200, outcome: "ok", op: "issue.patch", "touch.issue": 1, "touch.namespace": 0, "touch.config": 0, rehome: false, "calls.IssueDO": 1, "calls.IndexShard": 1, "out.IssueDO": "IndexShard.put", "body.revision": 2 }, needs: ["IssueDO.patch", ...WROTE], send: () => SEND({ method: "PATCH", path: FIX, body: { title: "Fix the login" }, headers: {}, auth: "admin" }), save: keep }),
  path({ id: "issue-patch-if-match-200", group: "issue-patch", claim: "If-Match with the current revision lets the patch through: the revision moves from 2 to 3.", expect: { status: 200, outcome: "ok", "touch.issue": 1, "calls.IndexShard": 1, "body.revision": 3 }, needs: ["IssueDO.patch", ...WROTE], send: () => SEND({ method: "PATCH", path: FIX, body: { labels: ["bug", "auth"] }, headers: { "if-match": '"2"' }, auth: "admin" }), save: keep }),
  path({ id: "issue-patch-stale-412", group: "issue-patch", claim: "If-Match with an old revision is refused by the issue object. Nothing is written and no shard is called.", expect: { status: 412, outcome: "precondition_failed", "touch.issue": 1, "touch.shard": 0, "calls.IndexShard": 0, "sql.writes": 0 }, needs: ["IssueDO.patch", "issue.transition"], send: () => SEND({ method: "PATCH", path: FIX, body: { title: "stale" }, headers: { "if-match": '"1"' }, auth: "admin" }), save: keep }),
  path({ id: "issue-patch-body-only-200", group: "issue-patch", claim: "A body-only patch changes nothing a list shows, so it commits in the issue and sends no row: indexed=false by design, zero shard calls.", expect: { status: 200, outcome: "ok", "touch.issue": 1, "touch.shard": 0, indexed: false, "calls.IssueDO": 1, "calls.IndexShard": 0, "body.revision": 4 }, needs: ["IssueDO.patch", "issue.transition"], send: () => SEND({ method: "PATCH", path: FIX, body: { body: "Body only." }, headers: {}, auth: "admin" }), save: keep }),
  path({ id: "issue-get-after-body-patch-200", group: "issue-read", claim: "The next request to the issue syncs the row the body-only patch left behind. The read does not wait for that put, so it still reports no shard touch.", expect: { status: 200, outcome: "ok", "touch.issue": 1, "touch.shard": 0, "calls.IssueDO": 1, "calls.IndexShard": 1, "out.IssueDO": "IndexShard.put", "body.revision": 4 }, needs: ["IssueDO.get", "IndexShard.put", "shard.put"], send: () => GET(FIX), save: keep }),
  path({ id: "issue-patch-noop-200", group: "issue-patch", claim: "A patch that changes nothing answers 200 with the same revision and writes nothing.", expect: { status: 200, outcome: "ok", "touch.issue": 1, "calls.IndexShard": 0, "body.revision": 4, "sql.writes": 0 }, needs: ["IssueDO.patch"], send: () => SEND({ method: "PATCH", path: FIX, body: {}, headers: {}, auth: "admin" }), save: keep }),
  path({ id: "issue-patch-invalid-400", group: "issue-patch", claim: "A patch with a state that is not open or closed is refused at the gateway. Nothing is called.", expect: { status: 400, outcome: "400", op: "issue.patch", ...QUIET }, needs: [], send: () => SEND({ method: "PATCH", path: FIX, body: { state: "weird" }, headers: {}, auth: "admin" }), save: keep }),
  path({ id: "issue-patch-invalid-if-match-400", group: "issue-patch", claim: "An If-Match that is not a revision is refused at the gateway. Nothing is called.", expect: { status: 400, outcome: "400", op: "issue.patch", ...QUIET }, needs: [], send: () => SEND({ method: "PATCH", path: FIX, body: { title: "x" }, headers: { "if-match": '"abc"' }, auth: "admin" }), save: keep }),
  path({ id: "issue-patch-missing-404", group: "issue-patch", claim: "Patching an issue that does not exist calls its object once, writes nothing and calls no shard.", expect: { status: 404, outcome: "not_found", "touch.issue": 1, "touch.shard": 0, "calls.IndexShard": 0, "sql.writes": 0 }, needs: ["IssueDO.patch"], send: () => SEND({ method: "PATCH", path: `${NAMESPACE}/issues/nope`, body: { title: "x" }, headers: {}, auth: "admin" }), save: keep }),

  // ---- comments
  path({ id: "comment-add-201", group: "comments", claim: "Adding a comment is one IssueDO call. The comment count is a listed field, so the issue sends its row to its home shard, but the request does not wait for it.", expect: { status: 201, outcome: "ok", op: "comment.add", "touch.issue": 1, "touch.shard": 0, "touch.namespace": 0, "touch.config": 0, "calls.IssueDO": 1, "calls.IndexShard": 1, "out.IssueDO": "IndexShard.put", "body.seq": 1 }, needs: ["IssueDO.addComment", "issue.transition", "IndexShard.put"], send: () => SEND({ method: "POST", path: `${FIX}/comments`, body: { body: "first" }, headers: { "idempotency-key": `${run_id}-c1` }, auth: "admin" }), save: keep }),
  path({ id: "comment-add-replay-201", group: "comments", claim: "A retried add with the same Idempotency-Key returns the same comment (seq 1), not a second one.", expect: { status: 201, outcome: "ok", "touch.issue": 1, "calls.IssueDO": 1, "body.seq": 1 }, needs: ["IssueDO.addComment"], send: () => SEND({ method: "POST", path: `${FIX}/comments`, body: { body: "first" }, headers: { "idempotency-key": `${run_id}-c1` }, auth: "admin" }), save: keep }),
  path({ id: "comment-add-author-201", group: "comments", claim: "A second comment, with an explicit author, takes the next sequence number from the issue object.", expect: { status: 201, outcome: "ok", "touch.issue": 1, "touch.shard": 0, "calls.IssueDO": 1, "body.seq": 2, "body.author": "robot" }, needs: ["IssueDO.addComment"], send: () => SEND({ method: "POST", path: `${FIX}/comments`, body: { body: "second", author: "robot" }, headers: {}, auth: "admin" }), save: keep }),
  path({ id: "comment-add-invalid-400", group: "comments", claim: "A comment without a body is refused at the gateway. Nothing is called.", expect: { status: 400, outcome: "400", op: "comment.add", ...QUIET }, needs: [], send: () => SEND({ method: "POST", path: `${FIX}/comments`, body: { text: "wrong field" }, headers: {}, auth: "admin" }), save: keep }),
  path({ id: "comment-add-missing-issue-404", group: "comments", claim: "A comment on an issue that does not exist calls that issue's object once and writes nothing.", expect: { status: 404, outcome: "not_found", "touch.issue": 1, "touch.shard": 0, "calls.IndexShard": 0, "sql.writes": 0 }, needs: ["IssueDO.addComment"], send: () => SEND({ method: "POST", path: `${NAMESPACE}/issues/nope/comments`, body: { body: "x" }, headers: {}, auth: "admin" }), save: keep }),
  path({ id: "comment-edit-200", group: "comments", claim: "Editing a comment changes nothing a list shows: one IssueDO call, no revision bump, no shard call.", expect: { status: 200, outcome: "ok", op: "comment.edit", "touch.issue": 1, "touch.shard": 0, "touch.total": 1, "calls.IssueDO": 1, "calls.IndexShard": 0 }, needs: ["IssueDO.editComment", "issue.transition"], send: () => SEND({ method: "PATCH", path: `${FIX}/comments/1`, body: { body: "first, edited" }, headers: {}, auth: "admin" }), save: keep }),
  path({ id: "comment-edit-missing-404", group: "comments", claim: "Editing a comment that does not exist is refused by the issue object.", expect: { status: 404, outcome: "not_found", "touch.issue": 1, "calls.IndexShard": 0 }, needs: ["IssueDO.editComment"], send: () => SEND({ method: "PATCH", path: `${FIX}/comments/99`, body: { body: "x" }, headers: {}, auth: "admin" }), save: keep }),
  path({ id: "comment-list-200", group: "comments", claim: "Comments are read from the issue object alone.", expect: { status: 200, outcome: "ok", op: "comment.list", "touch.issue": 1, "touch.total": 1, "calls.IssueDO": 1, "calls.IndexShard": 0 }, needs: ["IssueDO.listComments"], send: () => GET(`${FIX}/comments`), save: keep }),
  path({ id: "comment-list-missing-issue-404", group: "comments", claim: "Listing comments of an issue that does not exist answers 404 from that issue's object.", expect: { status: 404, outcome: "not_found", "touch.issue": 1, "calls.IndexShard": 0 }, needs: ["IssueDO.listComments"], send: () => GET(`${NAMESPACE}/issues/nope/comments`), save: keep }),
  path({ id: "comment-remove-204", group: "comments", claim: "Removing a comment is one IssueDO call; the changed comment count goes to the home shard without the request waiting.", expect: { status: 204, outcome: "ok", op: "comment.remove", "touch.issue": 1, "touch.shard": 0, "calls.IssueDO": 1, "calls.IndexShard": 1, "out.IssueDO": "IndexShard.put" }, needs: ["IssueDO.removeComment", "issue.transition", "IndexShard.put"], send: () => ({ method: "DELETE", path: `${FIX}/comments/1`, body: none, headers: {}, auth: "admin" }), save: keep }),
  path({ id: "comment-remove-missing-404", group: "comments", claim: "Removing a comment that is already gone is refused by the issue object.", expect: { status: 404, outcome: "not_found", "touch.issue": 1, "calls.IndexShard": 0 }, needs: ["IssueDO.removeComment"], send: () => ({ method: "DELETE", path: `${FIX}/comments/1`, body: none, headers: {}, auth: "admin" }), save: keep }),
  path({ id: "issue-patch-close-200", group: "issue-patch", claim: "Closing an issue is a listed-field patch: one IssueDO call, one put to the home shard.", expect: { status: 200, outcome: "ok", "touch.issue": 1, rehome: false, "calls.IndexShard": 1, "out.IssueDO": "IndexShard.put", "body.state": "closed" }, needs: ["IssueDO.patch", ...WROTE], send: () => SEND({ method: "PATCH", path: FIX, body: { state: "closed" }, headers: {}, auth: "admin" }), save: etagAs("closed_etag") }),

  // ---- lists
  path({ id: "list-first-200", group: "list", claim: "The first list of a namespace misses the cache: ListEntry fans out to every shard of the pool (2) and merges. No issue object is called.", expect: { status: 200, outcome: "ok", op: "issue.list", "cache.status": "MISS", "touch.shard": 2, "touch.issue": 0, "touch.namespace": 0, "touch.config": 0, "pool.k": 2, "calls.ListEntry": 1, "calls.IndexShard": 2, "calls.IssueDO": 0, "out.ListEntry": "IndexShard.top" }, needs: ["ListEntry GET /list", "IndexShard.top", "list"], send: () => GET(`${NAMESPACE}/issues?per_page=10`), save: etagAs("list_etag") }),
  path({ id: "list-again-200", group: "list", claim: "With 8 shards or fewer a list is stored with max-age=0, so the same list again is not answered from the cache: the entry runs again (cache status EXPIRED or REVALIDATED) and fans out to both shards. It never calls an issue object.", expect: { status: 200, outcome: "ok", "cache.status": ["EXPIRED", "REVALIDATED"], "touch.shard": 2, "touch.issue": 0, "touch.namespace": 0, "calls.ListEntry": 1, "calls.IndexShard": 2, "calls.IssueDO": 0 }, needs: ["ListEntry GET /list", "IndexShard.top"], send: () => GET(`${NAMESPACE}/issues?per_page=10`), save: keep }),
  path({ id: "list-not-modified-304", group: "list", claim: "If-None-Match with the list's ETag answers 304 with no body.", expect: { status: 304, outcome: "ok", "touch.issue": 0, "calls.IssueDO": 0 }, needs: [], send: (v) => GET(`${NAMESPACE}/issues?per_page=10`, { "if-none-match": v("list_etag") }), save: keep }),
  path({ id: "list-read-token-200", group: "list", claim: "A list sent with the X-Read-Token of a write has its own cache key, so it gets its own fan-out and sees that write.", expect: { status: 200, outcome: "ok", "cache.status": "MISS", "touch.shard": 2, "calls.ListEntry": 1, "calls.IndexShard": 2 }, needs: ["ListEntry GET /list", "IndexShard.top"], send: (v) => GET(`${NAMESPACE}/issues?per_page=10`, { "x-read-token": v("rt") }), save: keep }),
  path({ id: "list-counts-200", group: "list", claim: "per_page=0 returns counts only: ListEntry asks each shard for its summary, not for rows.", expect: { status: 200, outcome: "ok", "touch.shard": 2, "calls.IndexShard": 2, "out.ListEntry": "IndexShard.summary", "calls.IssueDO": 0 }, needs: ["ListEntry GET /list", "IndexShard.summary"], send: () => GET(`${NAMESPACE}/issues?per_page=0&state=all`), save: keep }),
  path({ id: "list-page-1-200", group: "list", claim: "A page smaller than the result carries Link rel=next with a cursor.", expect: { status: 200, outcome: "ok", "header.link": true, "touch.shard": 2, "calls.IssueDO": 0 }, needs: ["ListEntry GET /list", "IndexShard.top"], send: () => GET(`${NAMESPACE}/issues?per_page=3&state=all`), save: nextPage }),
  path({ id: "list-page-2-200", group: "list", claim: "Following the cursor is another fan-out to every shard, each asked for rows after the cursor.", expect: { status: 200, outcome: "ok", "header.link": true, "touch.shard": 2, "calls.IndexShard": 2, "calls.IssueDO": 0 }, needs: ["ListEntry GET /list", "IndexShard.top"], send: (v) => GET(v("next")), save: nextPage }),
  path({ id: "list-page-3-200", group: "list", claim: "The last page has no Link header.", expect: { status: 200, outcome: "ok", "header.link": false, "calls.IssueDO": 0 }, needs: ["ListEntry GET /list"], send: (v) => GET(v("next")), save: keep }),
  path({ id: "list-filter-state-200", group: "list", claim: "A state filter is answered by the shards: the closed issue is listed without calling it.", expect: { status: 200, outcome: "ok", "touch.shard": 2, "touch.issue": 0, "calls.IssueDO": 0 }, needs: ["ListEntry GET /list", "IndexShard.top"], send: () => GET(`${NAMESPACE}/issues?state=closed`), save: keep }),
  path({ id: "list-filter-label-200", group: "list", claim: "A label filter is answered by the shards' label index.", expect: { status: 200, outcome: "ok", "touch.shard": 2, "touch.issue": 0, "calls.IssueDO": 0 }, needs: ["ListEntry GET /list", "IndexShard.top"], send: () => GET(`${NAMESPACE}/issues?labels=bug&state=all`), save: keep }),
  path({ id: "list-sort-updated-200", group: "list", claim: "Sorting by updated, ascending, is the same fan-out with another order.", expect: { status: 200, outcome: "ok", "touch.shard": 2, "calls.IssueDO": 0 }, needs: ["ListEntry GET /list", "IndexShard.top"], send: () => GET(`${NAMESPACE}/issues?sort=updated&direction=asc&state=all`), save: keep }),
  path({ id: "list-invalid-parameter-400", group: "list", claim: "An invalid list parameter is refused at the gateway. ListEntry is never called.", expect: { status: 400, outcome: "400", op: "issue.list", ...QUIET, "calls.ListEntry": 0 }, needs: [], send: () => GET(`${NAMESPACE}/issues?per_page=101`), save: keep }),
  path({ id: "namespace-list-200", group: "namespace", claim: "Listing namespaces is the same cached fan-out over the account's namespace index. No namespace object is called.", expect: { status: 200, outcome: "ok", op: "namespace.list", "touch.namespace": 0, "touch.issue": 0, "touch.config": 0, "calls.NamespaceDO": 0, "calls.IssueDO": 0 }, needs: [], send: () => GET("/v1/namespaces"), save: keep }),

  // ---- scope
  path({ id: "scope-read-own-issue-200", group: "scope", claim: "A token scoped to one issue reads that issue: one object, as any read.", expect: { status: 200, outcome: "ok", ...READ }, needs: ["IssueDO.get"], send: () => GET(FIX, {}, "narrow"), save: keep }),
  path({ id: "scope-list-403", group: "scope", claim: "A token scoped to one issue cannot list its namespace. Refused at the gateway; nothing is called.", expect: { status: 403, outcome: "403", op: "issue.list", ...QUIET, "calls.ListEntry": 0 }, needs: [], send: () => GET(`${NAMESPACE}/issues`, {}, "narrow"), save: keep }),
  path({ id: "scope-write-403", group: "scope", claim: "A read-only token cannot write. Refused at the gateway; the issue object is never called.", expect: { status: 403, outcome: "403", op: "issue.patch", ...QUIET }, needs: [], send: () => SEND({ method: "PATCH", path: FIX, body: { title: "no" }, headers: {}, auth: "narrow" }), save: keep }),
  path({ id: "scope-other-issue-403", group: "scope", claim: "A token scoped to one issue cannot read another. Refused at the gateway; the other issue's object is never called.", expect: { status: 403, outcome: "403", op: "issue.get", ...QUIET }, needs: [], send: () => GET(`${NAMESPACE}/issues/spread-1`, {}, "narrow"), save: keep }),

  // ---- audit and the rest
  path({ id: "audit-shard-0-200", group: "audit", claim: "The audit walks one shard and asks each row's issue whether it agrees. It is admin-only and off the touch ledger (touch.total=0 although shards and issues are called).", expect: { status: 200, outcome: "ok", op: "namespace.audit", "touch.total": 0, "body.shards": 2, "body.shard": 0, "body.stray": 0, "body.unreachable": 0, "out.gateway": ["IndexShard.summary,IndexShard.top,IssueDO.audit", "IndexShard.summary,IndexShard.top"] }, needs: ["IndexShard.summary", "IndexShard.top"], send: () => GET(`${NAMESPACE}/audit?shard=0`), save: keep }),
  path({ id: "audit-shard-1-200", group: "audit", claim: "The second shard of the pool, walked the same way. Together the two walks cover every row of the namespace.", expect: { status: 200, outcome: "ok", op: "namespace.audit", "touch.total": 0, "body.shards": 2, "body.shard": 1, "body.stray": 0, "body.unreachable": 0, "body.done": true }, needs: ["IndexShard.summary", "IndexShard.top"], send: () => GET(`${NAMESPACE}/audit?shard=1`), save: keep }),
  path({ id: "audit-invalid-shard-400", group: "audit", claim: "An audit of a shard number the pool does not have is refused.", expect: { status: 400, outcome: "400", op: "namespace.audit" }, needs: [], send: () => GET(`${NAMESPACE}/audit?shard=9`), save: keep }),
  path({ id: "unknown-route-404", group: "unknown", claim: "A path that is not in the route table is refused by the router before authentication. Nothing is called.", expect: { status: 404, outcome: "404", op: "none", ...QUIET }, needs: [], send: () => GET("/v1/nope"), save: keep }),
  path({ id: "unknown-method-404", group: "unknown", claim: "A method the route table does not have for a path is the same 404.", expect: { status: 404, outcome: "404", op: "none", ...QUIET }, needs: [], send: () => ({ method: "DELETE", path: FIX, body: none, headers: {}, auth: "admin" }), save: keep }),

  // ---- tokens that stop working
  path({ id: "token-expired-401", group: "token", claim: "An expired token is refused at the gateway: expiry is checked on every request, without calling an object.", expect: { status: 401, outcome: "401", op: "issue.get", "touch.total": 0, "calls.IssueDO": 0 }, needs: [], send: () => GET(FIX, {}, "short"), save: keep }),
  path({ id: "token-revoke-invalid-400", group: "token", claim: "A revoke request that names neither a token nor a time is refused at the gateway.", expect: { status: 400, outcome: "400", op: "token.revoke", "calls.AccountConfigDO": 0 }, needs: [], send: () => SEND({ method: "POST", path: "/v1/tokens/revoke", body: {}, headers: {}, auth: "admin" }), save: keep }),
  path({ id: "token-revoke-200", group: "token", claim: "Revoking a token is the one request path that calls the account's config object directly.", expect: { status: 200, outcome: "ok", op: "token.revoke", "touch.config": 1, "touch.issue": 0, "touch.namespace": 0, "touch.shard": 0, "out.gateway": "AccountConfigDO.revoke,ConfigEntry" }, needs: ["AccountConfigDO.revoke", "config.transition", "ConfigEntry POST /purge"], send: (v) => SEND({ method: "POST", path: "/v1/tokens/revoke", body: { token_id: v("token_id.victim"), expires_at: Number(v("expires_at.victim")) }, headers: {}, auth: "admin" }), save: keep }),
  eventually(75_000, path({ id: "token-revoked-401", group: "token", claim: "A revoked token is refused within the revocation record's staleness bound (30 s in isolate memory, then a cached read). Eventually, not at once: see attempts and waited_ms.", expect: { status: 401, outcome: "401", op: "issue.get", "touch.total": 0, "calls.IssueDO": 0 }, needs: [], send: () => GET(FIX, {}, "victim"), save: keep })),

  // ---- archive: last, because it stops writes to the namespace
  path({ id: "namespace-patch-invalid-400", group: "namespace", claim: "A namespace patch whose body does not decode is refused at the gateway.", expect: { status: 400, outcome: "400", op: "namespace.patch", ...QUIET }, needs: [], send: () => SEND({ method: "PATCH", path: NAMESPACE, body: { archived: "yes" }, headers: {}, auth: "admin" }), save: keep }),
  path({ id: "namespace-patch-stale-412", group: "namespace", claim: "If-Match with a revision the namespace is not at is refused by the namespace object. No shard is called.", expect: { status: 412, outcome: "precondition_failed", "touch.namespace": 1, "touch.shard": 0, "calls.IndexShard": 0 }, needs: ["NamespaceDO.patch"], send: () => SEND({ method: "PATCH", path: NAMESPACE, body: { archived: true }, headers: { "if-match": '"99"' }, auth: "admin" }), save: keep }),
  path({ id: "namespace-patch-missing-404", group: "namespace", claim: "Patching a namespace that does not exist calls its object once and writes nothing.", expect: { status: 404, outcome: "not_found", "touch.namespace": 1, "touch.shard": 0, "calls.IndexShard": 0, "sql.writes": 0 }, needs: ["NamespaceDO.patch"], send: () => SEND({ method: "PATCH", path: `${NAMESPACE}-missing`, body: { archived: true }, headers: {}, auth: "admin" }), save: keep }),
  path({ id: "namespace-archive-200", group: "namespace", claim: "Archiving is one NamespaceDO call, one put to the namespace's home shard, and a purge of the cached namespace record.", expect: { status: 200, outcome: "ok", op: "namespace.patch", "touch.namespace": 1, "touch.issue": 0, "calls.NamespaceDO": 1, "calls.IndexShard": 1, "body.state": "archived" }, needs: ["NamespaceDO.patch", "namespace.transition", "IndexShard.put", "ConfigEntry POST /purge"], send: () => SEND({ method: "PATCH", path: NAMESPACE, body: { archived: true }, headers: {}, auth: "admin" }), save: keep }),
  eventually(75_000, path({ id: "issue-create-archived-409", group: "issue-create", claim: "Archiving stops issue writes within about 60 seconds: the gateway refuses from its cached namespace record and the issue object is never called. Eventually, not at once: see attempts and earlier_statuses.", expect: { status: 409, outcome: "archived", op: "issue.create", "touch.issue": 0, "touch.shard": 0, "touch.namespace": 0, "calls.IssueDO": 0, "calls.IndexShard": 0 }, needs: [], send: (_v, attempt) => SEND({ method: "PUT", path: `${NAMESPACE}/issues/after-archive-${attempt}`, body: { title: "after archive" }, headers: { "idempotency-key": run_id }, auth: "admin" }), save: keep })),
  eventually(75_000, path({ id: "comment-add-archived-409", group: "comments", claim: "A comment is an issue write too: refused from the cached namespace record once the archive is known.", expect: { status: 409, outcome: "archived", op: "comment.add", "touch.issue": 0, "calls.IssueDO": 0 }, needs: [], send: () => SEND({ method: "POST", path: `${FIX}/comments`, body: { body: "after archive" }, headers: {}, auth: "admin" }), save: keep })),
  path({ id: "issue-get-archived-200", group: "issue-read", claim: "Reads do not consult the namespace record: an issue in an archived namespace still reads, from its one object.", expect: { status: 200, outcome: "ok", ...READ }, needs: ["IssueDO.get"], send: () => GET(FIX), save: keep }),
  path({ id: "comment-edit-archived-200", group: "comments", claim: "Observed, not a stated guarantee: comment edit does not read the namespace record, so it still succeeds in an archived namespace.", expect: { status: 200, outcome: "ok", "touch.issue": 1, "calls.IssueDO": 1 }, needs: ["IssueDO.editComment"], send: () => SEND({ method: "PATCH", path: `${FIX}/comments/2`, body: { body: "edited after archive" }, headers: {}, auth: "admin" }), save: keep }),

  // ---- growth: a fresh namespace for the burst (the burst itself is sent by `burst` below)
  path({ id: "growth-namespace-create-201", group: "growth", claim: "The namespace the burst is written into. Its issue pool has no stored record yet: two shards, version 0.", expect: { status: 201, outcome: "ok", "touch.namespace": 1, "calls.NamespaceDO": 1 }, needs: ["NamespaceDO.create"], send: () => ({ method: "PUT", path: `/v1/namespaces/${BURST}`, body: none, headers: { "idempotency-key": run_id }, auth: "admin" }), save: keep }),
];

// Paths whose request is one of the burst's creates, chosen afterwards from what the telemetry says about them.
type Chosen = Readonly<{ id: string; claim: string; expect: Expect; needs: readonly string[]; select: string }>;
const chosen: readonly Chosen[] = [
  { id: "growth-create-unindexed-201", select: "unindexed", claim: "Under a burst every shard the create tried answers busy. The create still commits in the issue and returns 201 with indexed=false: the issue exists, the row is owed.", expect: { status: 201, outcome: "ok", indexed: false, "touch.issue": 1, "calls.IssueDO": 1, "put.outcomes": ["busy", "busy,busy"], "header.x-indexed": "false" }, needs: ["IssueDO.create", "issue.transition", "shard.put"] },
  { id: "growth-create-rehome-201", select: "rehome", claim: "A shard over its write budget answers busy for a new id; the issue then sends the row to its second candidate (re-home). Two puts to two shards, the second ok.", expect: { status: 201, outcome: "ok", rehome: true, indexed: true, "touch.issue": 1, "touch.shard": 2, "calls.IssueDO": 1, "put.outcomes": ["busy,ok", "sealed,ok"], "put.shards": 2 }, needs: ["IssueDO.create", "IndexShard.put", "shard.put"] },
  { id: "growth-pool-grow-201", select: "grow", claim: "Growth is asked for by a busy shard, off the write path, and performed by the account's config object. The only calls it makes are setPool to shards (announce the new shards, then open them): no row moves. The create whose trace holds it is whichever one the telemetry filed the asking put under.", expect: { status: 201, "out.AccountConfigDO": "IndexShard.setPool" }, needs: ["AccountConfigDO.grow", "config.transition", "IndexShard.setPool", "shard.setPool"] },
];
const afterBurst: readonly Path[] = [
  path({ id: "growth-list-after-grow-200", group: "growth", claim: "After growth a list covers all four shards: a lister holding the old record reads its two shards, sees the newer pool version echoed, refetches the record and reads all four before answering.", expect: { status: 200, outcome: "ok", "pool.k": 4, "touch.issue": 0, "calls.IssueDO": 0 }, needs: ["ListEntry GET /list", "IndexShard.top"], send: () => GET(`/v1/namespaces/${BURST}/issues?per_page=5`), save: keep }),
  path({ id: "growth-audit-shard-3-200", group: "growth", claim: "The audit of the grown pool reports four shards.", expect: { status: 200, outcome: "ok", "body.shards": 4, "body.shard": 3 }, needs: ["IndexShard.top"], send: () => GET(`/v1/namespaces/${BURST}/audit?shard=3&limit=5`), save: keep }),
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
const attempt = async ({ path: p, vars: v, token, started, earlier }: Readonly<{ path: Path; vars: Vars; token: (auth: string) => string; started: number; earlier: readonly number[] }>): Promise<Tried> => {
  const r = p.send(v, earlier.length + 1);
  const got = await call(r, token(r.auth));
  const waited_ms = Date.now() - started;
  const done = got.status === p.expect["status"] || waited_ms >= p.within_ms;
  await (done ? Promise.resolve() : sleep(2_000));
  return done ? { got, attempts: earlier.length + 1, waited_ms, earlier } : attempt({ path: p, vars: v, token, started, earlier: [...earlier, got.status] });
};

type Sent = Readonly<{ vars: Flat; entries: readonly Entry[]; resending: boolean }>;
const sendAll = (paths: readonly Path[], from: Sent): Promise<Sent> =>
  paths.reduce<Promise<Sent>>(async (before, p) => {
    const sent = await before;
    const v: Vars = (name) => String(getOr(lookup(sent.vars, name), ""));
    const token = (auth: string): string => (auth === "magic" ? magic : auth === "garbage" ? "garbage" : v(`token.${auth}`));
    const tried = await attempt({ path: p, vars: v, token, started: Date.now(), earlier: [] });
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
    const got = await call(SEND({ method: "PUT", path: `/v1/namespaces/${BURST}/issues/${key}`, body: { title: `Burst ${n}` }, headers: { "idempotency-key": run_id }, auth: "admin" }), token).catch((): Got => ({ status: 0, headers: new Headers(), text: "", ray: "" }));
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
const queryIn = async ({ window: w, key, values, size, extra }: Readonly<{ window: Window; key: string; values: readonly string[]; size: number; extra: readonly Filter[] }>): Promise<readonly unknown[]> => {
  const pages = await Promise.all(
    chunks(values, size).map(async (batch) => {
      const events = await query(w, [f(key, "in", batch.join(",")), ...extra]);
      return events.length >= LIMIT && batch.length > 1 ? queryIn({ window: w, key, values: batch, size: Math.ceil(batch.length / 2), extra }) : events;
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
const normalize = ({ ray, events, shards, response, lenient }: Readonly<{ ray: string; events: readonly unknown[]; shards: Flat; response: Bag; lenient: boolean }>): Seen => {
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
  const seen = normalize({ ray: entry.ray, events, shards, response: getOr(andThen(lookup(entry.rest, "response"), bag), {}), lenient: entry.select === "grow" });
  const missing = [...seen.missing, ...entry.needs.filter((n) => !seen.spans.some((s) => s.name.startsWith(n)))];
  const allowed = (want: unknown): readonly Scalar[] => getOr(array(scalar)(want), somes([scalar(want)]));
  const verified = entry.ray !== "" && Object.entries(entry.expect).every(([k, want]) => match(lookup(seen.observed, k), { some: (got) => allowed(want).includes(got), none: () => false })) && allowed(entry.expect["status"]).includes(entry.status);
  return { entry, events, seen: { ...seen, missing }, verified, complete: missing.length === 0 };
};

// One round: rays -> every trace that carries the ray -> every event of those traces -> log lines linked by span id.
const DO_CLASSES = ["IssueDO", "NamespaceDO"];
const gather = async (w: Window, entries: readonly Entry[]): Promise<ReadonlyMap<string, readonly unknown[]>> => {
  const rays = unique(entries.map((e) => e.ray).filter((r) => r !== ""));
  const tagged = await queryIn({ window: w, key: "$metadata.rayId", values: rays, size: 40, extra: [] });
  const traceRay = new Map(tagged.map((e) => [meta(e, "traceId"), meta(e, "rayId")] as const));
  const traced = await queryIn({ window: w, key: "$metadata.traceId", values: [...traceRay.keys()], size: 8, extra: [] });
  const rayOf = (e: unknown): string => getOr(option(traceRay.get(meta(e, "traceId"))), "");
  // A call whose callee is not in its own trace: a busy object files the callee under the trace that opened its
  // invocation. The callee's inner span names its caller, so it is found by that and adopted.
  const answered = new Set(traced.map((e) => src(e, "jsrpc.caller_span_id")));
  const unanswered = traced.filter((e) => isSpan(e) && meta(e, "spanName") === "jsRpcCall" && src(e, "jsrpc.target_kind") === "fetcher" && src(e, "jsrpc.method") !== "send" && !answered.has(meta(e, "spanId")));
  const callerRay = new Map(unanswered.map((e) => [meta(e, "spanId"), rayOf(e)] as const));
  const adopted = await queryIn({ window: w, key: "jsrpc.caller_span_id", values: [...callerRay.keys()], size: 60, extra: [] });
  const adoptedRay = new Map(adopted.map((e) => [meta(e, "spanId"), getOr(option(callerRay.get(src(e, "jsrpc.caller_span_id"))), "")] as const));
  const said = await queryIn({ window: w, key: "$metadata.spanId", values: [...adoptedRay.keys()], size: 60, extra: [f("$metadata.type", "eq", "cf-worker")] });
  const callee = traced.filter((e) => isSpan(e) && DO_CLASSES.includes(entrypoint(e)) && meta(e, "spanName") === "jsRpcCall" && src(e, "jsrpc.target_kind") !== "fetcher");
  const spanRay = new Map([...callee.map((e) => [meta(e, "spanId"), rayOf(e)] as const), ...adoptedRay]);
  const linked = await queryIn({ window: w, key: "$metadata.spanId", values: callee.map((e) => meta(e, "spanId")), size: 60, extra: [f("span", "eq", "stream.send")] });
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
    return grows.length === 0 ? [] : queryIn({ window: w, key: "$metadata.traceId", values: unique(grows.map((g) => meta(g, "traceId"))).slice(0, CANDIDATES), size: CANDIDATES, extra: [f("$metadata.type", "eq", "span")] });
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
        rest: { ...e.rest, request: requestOf(SEND({ method: "PUT", path: `/v1/namespaces/${BURST}/issues/${c.key}`, body: { title: `Burst ${c.key.slice(2)}` }, headers: { "idempotency-key": run_id }, auth: "admin" })), response: { status: c.status, headers: { etag: "", "x-indexed": c.indexed, "x-read-token": true, link: "", "cf-cache-status": "" }, body: "(not kept: one of the burst's creates, see burst.json)", fields: {} } },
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
const collect = async ({ window: w, entries, creates, deadline, round, before, stalled }: Readonly<{ window: Window; entries: readonly Entry[]; creates: readonly Create[]; deadline: number; round: number; before: readonly Collected[]; stalled: number }>): Promise<readonly Collected[]> => {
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
  return stop ? merged : collect({ window: w, entries, creates, deadline, round: round + 1, before: merged, stalled: idle });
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
  // The burst is a deliberate overload (about 1,500 creates in 8 s). On 2026-12-05 these bursts produced 33 of
  // the week's 46 503s. It runs only when asked for by name: LOAD=yes.
  const growing = (filter === "" || filter.startsWith("growth")) && process.env["LOAD"] === "yes";
  const rows = growing ? table : table.filter((p) => p.group !== "growth");
  const cut = rows.findIndex((p) => p.id === "namespace-patch-invalid-400");
  const first = await sendAll(rows.slice(0, cut), { vars: {}, entries: [], resending: false });
  const early = await collect({ window, entries: first.entries, creates: [], deadline: Date.now() + 120_000, round: 1, before: [], stalled: 0 });
  const thin = rows.slice(0, cut).filter((p) => p.within_ms === 0 && Number(p.expect["status"]) >= 400 && early.some((c) => c.entry.id === p.id && !c.complete));
  const second = await sendAll(thin, { vars: first.vars, entries: [], resending: true });
  const third = await sendAll(rows.slice(cut), { vars: first.vars, entries: [], resending: false });
  const sent_at = Date.now();
  const late = await collect({ window, entries: [...second.entries, ...third.entries], creates: [], deadline: Date.now() + 180_000, round: 1, before: [], stalled: 0 });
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
  const grown = growing ? await collect({ window, entries: [...after.entries, ...picked], creates, deadline: Date.now() + 300_000, round: 1, before: [], stalled: 0 }) : [];
  return { done: [...ordinary, ...grown], creates, burst_ms, sending_ms: sent_at - started + burst_ms };
};
const again = async (): Promise<Phase> => ({ done: await collect({ window, entries: getOr(map(previous, (p) => p.paths), []).map(restated), creates: previousBurst, deadline: Date.now() + 30_000, round: 1, before: [], stalled: 0 }), creates: previousBurst, burst_ms: 0, sending_ms: 0 });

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
