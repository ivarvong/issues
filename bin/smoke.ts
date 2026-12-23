// Smoke the API end to end and print one line per call: status, time, what it touched.
//   node --env-file=.env bin/smoke.ts [--base <url>] [--version <id>]
//   --base     the service (default: ISSUES_URL from .env)
//   --version  send every request to this Worker version (the Cloudflare-Workers-Version-Overrides header), and
//              fail any answer from another version (its `x-build`, which an operator's and an internal account's
//              answers carry; a request with no valid token is answered without it). bin/release.ts smokes a version this way
//              while it serves no other traffic.
// Every call is bounded (CALL_MS). Any answer that carries `x-ship-drill` fails: the ship drill (src/settings.ts).
import { array, int, json, object, str } from "../src/core/decode.ts";
import { andThen, getOr, map, none, option, some } from "../src/core/option.ts";
import type { Option } from "../src/core/option.ts";
import { deployment } from "../ops/deployment.ts";
import { fromAnother } from "./steady.ts";

const WORKER = deployment(process.env).worker;
const argv = process.argv.slice(2);
const argument = (name: string): Option<string> => (argv.includes(`--${name}`) ? option(argv[argv.indexOf(`--${name}`) + 1]) : none);
const base = getOr(argument("base"), getOr(option(process.env["ISSUES_URL"]), "http://localhost:8787"));
const CALL_MS = 15_000;
const pinnedVersion = argument("version");
const override: Readonly<Record<string, string>> = getOr(map(pinnedVersion, (id): Readonly<Record<string, string>> => ({ "cloudflare-workers-version-overrides": `${WORKER}="${id}"` })), {});
const magic = getOr(option(process.env["MAGIC_TOKEN"]), "");
const run = `smoke-${Date.now().toString(36)}`;

type Got = Readonly<{ status: number; body: Option<unknown>; headers: Headers; ms: number }>;
let failures = 0;

const call = async ({ token, method, path, body, headers, want }: Readonly<{ token: string; method: string; path: string; body: Option<unknown>; headers: Readonly<Record<string, string>>; want: number }>): Promise<Got> => {
  const started = performance.now();
  const init = { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...override, ...headers }, signal: AbortSignal.timeout(CALL_MS) };
  // A call that is not answered within CALL_MS, or not at all, is status 0: a failure like any other.
  const res = await fetch(`${base}${path}`, body.t === "some" ? { ...init, body: JSON.stringify(body.value) } : init).catch((e: unknown) => new Response(`no answer: ${e instanceof Error ? e.name : "unknown"}`, { status: 599 }));
  const status = res.status === 599 ? 0 : res.status;
  const text = await res.text();
  const ms = Math.round(performance.now() - started);
  const build = getOr(option(res.headers.get("x-build")), "");
  const wrongBuild = getOr(map(pinnedVersion, (version) => fromAnother({ version, status, build })), false);
  const drill = option(res.headers.get("x-ship-drill"));
  const ok = status === want && !wrongBuild && drill.t === "none";
  failures += ok ? 0 : 1;
  const why = [status === want ? "" : `wanted ${want}`, wrongBuild ? `answered by ${build === "" ? "no build" : build}, not ${getOr(pinnedVersion, "")}` : "", getOr(map(drill, (d) => `x-ship-drill: ${d}`), "")].filter((w) => w !== "");
  const extra = ["x-indexed", "etag", "x-request-id"].flatMap((h) => getOr(map(option(res.headers.get(h)), (v) => [`${h}=${v}`]), []));
  console.log(`${ok ? "ok  " : "FAIL"} ${String(status).padEnd(4)} ${String(ms).padStart(5)}ms ${method.padEnd(6)} ${path} ${extra.join(" ")}${ok ? "" : ` (${why.join("; ")}) ${status === want ? "" : text.slice(0, 300)}`}`);
  return { status, body: json(text), headers: res.headers, ms };
};

// What a client does to list its own write (README, "Seeing your own write"): a write is in every list sent 10
// seconds or more after its response, so ask at once, then every 2 seconds, six asks at most. The last is sent 10
// seconds or more after the write and must have it. The exception README names, a write whose index was
// unreachable, says so to this internal account (`x-indexed: false`): it is printed, and is no failure.
type Listed = Readonly<{ got: Got; keys: readonly string[]; asks: number }>;
const listOf = object({ items: array(object({ key: str, revision: int })) });
const listUntil = async ({ token, path, after, has, ask }: Readonly<{ token: string; path: string; after: Got; has: (keys: readonly string[]) => boolean; ask: number }>): Promise<Listed> => {
  const got = await call({ token, method: "GET", path, body: none, headers: {}, want: 200 });
  const keys = getOr(map(andThen(got.body, listOf), (b) => b.items.map((i) => `${i.key}@${i.revision}`)), []);
  const indexed = after.headers.get("x-indexed") !== "false";
  console.log(indexed || ask > 1 ? "     asking the list" : "     NOTE the write was not indexed when it was answered (x-indexed: false): the list is not held to 10 seconds");
  const again = !has(keys) && indexed && ask < 6;
  await new Promise((done) => setTimeout(done, again ? 2_000 : 0));
  failures += !has(keys) && indexed && !again ? 1 : 0;
  return again ? listUntil({ token, path, after, has, ask: ask + 1 }) : { got, keys, asks: ask };
};

const minted = await call({ token: magic, method: "POST", path: "/v1/tokens", body: some({ account_id: "internal-smoke", scope: "*", actions: ["read", "write", "admin", "mint"], ttl_seconds: 600 }), headers: {}, want: 201 });
const token = getOr(map(andThen(minted.body, object({ token: str })), (b) => b.token), "");
const namespace = `/v1/namespaces/${run}`;

// A namespace that is never created. Not `namespace`: a "missing" answer is remembered for up to 10 s (5 in the cache, 5 per isolate)
// (the stated bound), so probing `namespace` before creating it makes the writes below fail from other isolates.
const never = `/v1/namespaces/${run}-never`;
await call({ token, method: "GET", path: `${never}/issues/nope`, body: none, headers: {}, want: 404 });
await call({ token, method: "POST", path: `${never}/issues`, body: some({ title: "no namespace" }), headers: { "idempotency-key": "x" }, want: 404 });
await call({ token, method: "PUT", path: namespace, body: none, headers: { "idempotency-key": run }, want: 201 });
await call({ token, method: "PUT", path: namespace, body: none, headers: { "idempotency-key": run }, want: 200 });
await call({ token, method: "PUT", path: namespace, body: none, headers: { "idempotency-key": "another" }, want: 409 });
const created = await call({ token, method: "PUT", path: `${namespace}/issues/Fix-Login`, body: some({ title: "Fix login", labels: ["bug"], body: "It is broken." }), headers: { "idempotency-key": run }, want: 201 });
await call({ token, method: "PUT", path: `${namespace}/issues/fix-login`, body: some({ title: "Fix login", labels: ["bug"], body: "It is broken." }), headers: { "idempotency-key": run }, want: 200 });
// The same key with a different body is not a retry: refused, nothing applied.
await call({ token, method: "PUT", path: `${namespace}/issues/fix-login`, body: some({ title: "Something else" }), headers: { "idempotency-key": run }, want: 422 });
await call({ token, method: "PUT", path: `${namespace}/issues/FIX-LOGIN`, body: some({ title: "Fix login" }), headers: { "idempotency-key": "another" }, want: 409 });
await call({ token, method: "PUT", path: `${namespace}/issues/bad:name`, body: some({ title: "x" }), headers: { "idempotency-key": run }, want: 400 });
const got = await call({ token, method: "GET", path: `${namespace}/issues/FIX-login`, body: none, headers: {}, want: 200 });
await call({ token, method: "GET", path: `${namespace}/issues/fix-login`, body: none, headers: { "if-none-match": getOr(option(got.headers.get("etag")), "") }, want: 304 });
await call({ token, method: "PATCH", path: `${namespace}/issues/fix-login`, body: some({ title: "Fix the login" }), headers: { "if-match": '"1"' }, want: 200 });
await call({ token, method: "PATCH", path: `${namespace}/issues/fix-login`, body: some({ title: "stale" }), headers: { "if-match": '"1"' }, want: 412 });
await call({ token, method: "PATCH", path: `${namespace}/issues/fix-login`, body: some({ body: "Body only." }), headers: {}, want: 200 });
await call({ token, method: "POST", path: `${namespace}/issues/fix-login/comments`, body: some({ body: "first" }), headers: {}, want: 201 });
await call({ token, method: "PATCH", path: `${namespace}/issues/fix-login/comments/1`, body: some({ body: "first, edited" }), headers: {}, want: 200 });
await call({ token, method: "GET", path: `${namespace}/issues/fix-login/comments`, body: none, headers: {}, want: 200 });
const posted = await call({ token, method: "POST", path: `${namespace}/issues`, body: some({ title: "Generated key" }), headers: { "idempotency-key": `${run}-2` }, want: 201 });
const generated = getOr(map(andThen(posted.body, object({ key: str })), (b) => b.key), "");
const { got: listed, keys, asks } = await listUntil({ token, path: `${namespace}/issues?per_page=10`, after: posted, has: (found) => found.includes(`${generated}@1`), ask: 1 });
console.log(`     listed after ${asks} ask(s): ${keys.join(", ")}`);
await call({ token, method: "GET", path: `${namespace}/issues?per_page=0`, body: none, headers: {}, want: 400 });
await call({ token, method: "GET", path: `${namespace}/issues?per_page=10`, body: none, headers: { "if-none-match": getOr(option(listed.headers.get("etag")), "") }, want: 304 });
await call({ token, method: "DELETE", path: `${namespace}/issues/fix-login/comments/1`, body: none, headers: {}, want: 204 });
await call({ token, method: "PATCH", path: `${namespace}/issues/fix-login`, body: some({ state: "closed" }), headers: {}, want: 200 });
await call({ token, method: "GET", path: "/v1/namespaces", body: none, headers: {}, want: 200 });
await call({ token, method: "PATCH", path: namespace, body: some({ list_max_age_seconds: 30 }), headers: {}, want: 400 });
await call({ token, method: "PATCH", path: namespace, body: some({ archived: true }), headers: {}, want: 200 });
// Not asserted here: a create right after the archive. Each gateway isolate remembers a namespace's status for
// up to 30 s (the stated bound), so the answer depends on which isolate serves it. test/api covers the refusal.
await call({ token: "garbage", method: "GET", path: `${namespace}/issues/fix-login`, body: none, headers: {}, want: 401 });
const narrow = await call({ token, method: "POST", path: "/v1/tokens", body: some({ scope: `${run}/fix-login`, actions: ["read"], ttl_seconds: 60 }), headers: {}, want: 201 });
const narrowToken = getOr(map(andThen(narrow.body, object({ token: str })), (b) => b.token), "");
await call({ token: narrowToken, method: "GET", path: `${namespace}/issues/fix-login`, body: none, headers: {}, want: 200 });
await call({ token: narrowToken, method: "GET", path: `${namespace}/issues`, body: none, headers: {}, want: 403 });
await call({ token: narrowToken, method: "PATCH", path: `${namespace}/issues/fix-login`, body: some({ title: "no" }), headers: {}, want: 403 });
await call({ token, method: "POST", path: "/v1/tokens", body: some({ scope: "*", actions: ["read"], ttl_seconds: 6000 }), headers: {}, want: 403 });

// ---- jurisdiction (only production can check it: the local runtime does not implement jurisdictions) ----
// One account ID, minted twice: once in the EU with a hint, once with no place. They must be two separate
// accounts, and inside the EU one the issue, its shard, the pool record and the revocations must find each
// other: created, indexed, listed by label, archived, revoked.
const placed = (extra: Readonly<Record<string, string>>) =>
  call({ token: magic, method: "POST", path: "/v1/tokens", body: some({ account_id: "internal-smoke-resident", scope: "*", actions: ["read", "write", "admin", "mint"], ttl_seconds: 600, ...extra }), headers: {}, want: 201 });
const tokenIn = async (extra: Readonly<Record<string, string>>): Promise<string> => getOr(map(andThen((await placed(extra)).body, object({ token: str })), (b) => b.token), "");
const eu = await tokenIn({ jurisdiction: "eu", location_hint: "weur" });
const plain = await tokenIn({});
const home = `/v1/namespaces/${run}-eu`;
await call({ token: eu, method: "PUT", path: home, body: none, headers: { "idempotency-key": run }, want: 201 });
const resident = await call({ token: eu, method: "PUT", path: `${home}/issues/resident`, body: some({ title: "Lives in the EU", labels: ["eu"] }), headers: { "idempotency-key": run }, want: 201 });
const euKeys = (await listUntil({ token: eu, path: `${home}/issues?labels=eu`, after: resident, has: (found) => found.join() === "resident@1", ask: 1 })).keys;
console.log(`     eu listed: ${euKeys.join(", ")}`);
await call({ token: eu, method: "PATCH", path: `${home}/issues/resident`, body: some({ state: "closed" }), headers: {}, want: 200 });
// The audit is the operator's, and finds the account where it was placed.
const audited = "/v1/accounts/internal-smoke-resident/namespaces";
await call({ token: magic, method: "GET", path: `${audited}/${run}-eu/audit?shard=0&jurisdiction=eu&location_hint=weur`, body: none, headers: {}, want: 200 });
await call({ token: eu, method: "GET", path: `${audited}/${run}-eu/audit?shard=0`, body: none, headers: {}, want: 403 });
await call({ token: plain, method: "GET", path: home, body: none, headers: {}, want: 404 });
await call({ token: plain, method: "GET", path: `${home}/issues/resident`, body: none, headers: {}, want: 404 });
await call({ token: eu, method: "POST", path: "/v1/tokens", body: some({ scope: "*", actions: ["read"], ttl_seconds: 60, jurisdiction: "us" }), headers: {}, want: 403 });
await call({ token: eu, method: "PATCH", path: home, body: some({ archived: true }), headers: {}, want: 200 });
// A namespace with its own place, in an account that has none: its issue and shard live in the EU, while
// the namespace record and the account's namespace list stay where the account is.
const pinned = `/v1/namespaces/${run}-pinned`;
await call({ token: plain, method: "PUT", path: pinned, body: some({ jurisdiction: "eu", location_hint: "weur" }), headers: { "idempotency-key": run }, want: 201 });
const pinnedIssue = await call({ token: plain, method: "PUT", path: `${pinned}/issues/resident`, body: some({ title: "Namespace in the EU" }), headers: { "idempotency-key": run }, want: 201 });
const pinnedKeys = (await listUntil({ token: plain, path: `${pinned}/issues`, after: pinnedIssue, has: (found) => found.join() === "resident@1", ask: 1 })).keys;
console.log(`     pinned namespace listed: ${pinnedKeys.join(", ")}`);
await call({ token: plain, method: "GET", path: `${pinned}/issues/resident`, body: none, headers: {}, want: 200 });
await call({ token: magic, method: "GET", path: `${audited}/${run}-pinned/audit?shard=0`, body: none, headers: {}, want: 200 });
await call({ token: plain, method: "PATCH", path: pinned, body: some({ jurisdiction: "us" }), headers: {}, want: 400 });

console.log(`${failures === 0 ? "PASS" : `FAILED ${failures}`} against ${base}${getOr(map(pinnedVersion, (id) => ` (version ${id})`), "")}; created=${created.status}`);
process.exitCode = failures === 0 ? 0 : 1;
