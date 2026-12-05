// Smoke the API end to end and print one line per call: status, time, what it touched.
//   node --env-file=.env bin/smoke.ts [base-url]       (default: ISSUES_URL from .env)
import { array, int, json, object, str } from "../src/core/decode.ts";
import { andThen, getOr, map, none, option, some } from "../src/core/option.ts";
import type { Option } from "../src/core/option.ts";

const base = getOr(option(process.argv[2]), getOr(option(process.env["ISSUES_URL"]), "http://localhost:8787"));
const magic = getOr(option(process.env["MAGIC_TOKEN"]), "");
const run = `smoke-${Date.now().toString(36)}`;

type Got = Readonly<{ status: number; body: Option<unknown>; headers: Headers; ms: number }>;
let failures = 0;

const call = async (token: string, method: string, path: string, body: Option<unknown>, headers: Readonly<Record<string, string>>, want: number): Promise<Got> => {
  const started = performance.now();
  const init = { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers } };
  const res = await fetch(`${base}${path}`, body.t === "some" ? { ...init, body: JSON.stringify(body.value) } : init);
  const text = await res.text();
  const ms = Math.round(performance.now() - started);
  const ok = res.status === want;
  failures += ok ? 0 : 1;
  const extra = ["x-indexed", "etag", "x-touched"].flatMap((h) => getOr(map(option(res.headers.get(h)), (v) => [`${h}=${v}`]), []));
  console.log(`${ok ? "ok  " : "FAIL"} ${String(res.status).padEnd(4)} ${String(ms).padStart(5)}ms ${method.padEnd(6)} ${path} ${extra.join(" ")}${ok ? "" : ` (wanted ${want}) ${text.slice(0, 300)}`}`);
  return { status: res.status, body: json(text), headers: res.headers, ms };
};

const minted = await call(magic, "POST", "/v1/tokens", some({ account: "smoke", scope: "*", actions: ["read", "write", "admin", "mint"], ttl_seconds: 600 }), {}, 201);
const token = getOr(map(andThen(minted.body, object({ token: str })), (b) => b.token), "");
const namespace = `/v1/namespaces/${run}`;

// A namespace that is never created. Not `namespace`: a "missing" answer is remembered for up to 5 s per isolate
// (the stated bound), so probing `namespace` before creating it makes the writes below fail from other isolates.
const never = `/v1/namespaces/${run}-never`;
await call(token, "GET", `${never}/issues/nope`, none, {}, 404);
await call(token, "POST", `${never}/issues`, some({ title: "no namespace" }), { "idempotency-key": "x" }, 404);
await call(token, "PUT", namespace, none, { "idempotency-key": run }, 201);
await call(token, "PUT", namespace, none, { "idempotency-key": run }, 200);
await call(token, "PUT", namespace, none, { "idempotency-key": "another" }, 409);
const created = await call(token, "PUT", `${namespace}/issues/Fix-Login`, some({ title: "Fix login", labels: ["bug"], body: "It is broken." }), { "idempotency-key": run }, 201);
await call(token, "PUT", `${namespace}/issues/fix-login`, some({ title: "Fix login", labels: ["bug"], body: "It is broken." }), { "idempotency-key": run }, 200);
// The same key with a different body is not a retry: refused, nothing applied.
await call(token, "PUT", `${namespace}/issues/fix-login`, some({ title: "Something else" }), { "idempotency-key": run }, 422);
await call(token, "PUT", `${namespace}/issues/FIX-LOGIN`, some({ title: "Fix login" }), { "idempotency-key": "another" }, 409);
await call(token, "PUT", `${namespace}/issues/bad:name`, some({ title: "x" }), { "idempotency-key": run }, 400);
const got = await call(token, "GET", `${namespace}/issues/FIX-login`, none, {}, 200);
await call(token, "GET", `${namespace}/issues/fix-login`, none, { "if-none-match": getOr(option(got.headers.get("etag")), "") }, 304);
await call(token, "PATCH", `${namespace}/issues/fix-login`, some({ title: "Fix the login" }), { "if-match": '"1"' }, 200);
await call(token, "PATCH", `${namespace}/issues/fix-login`, some({ title: "stale" }), { "if-match": '"1"' }, 412);
await call(token, "PATCH", `${namespace}/issues/fix-login`, some({ body: "Body only." }), {}, 200);
await call(token, "POST", `${namespace}/issues/fix-login/comments`, some({ body: "first" }), {}, 201);
await call(token, "PATCH", `${namespace}/issues/fix-login/comments/1`, some({ body: "first, edited" }), {}, 200);
await call(token, "GET", `${namespace}/issues/fix-login/comments`, none, {}, 200);
const posted = await call(token, "POST", `${namespace}/issues`, some({ title: "Generated key" }), { "idempotency-key": `${run}-2` }, 201);
const read_token = getOr(option(posted.headers.get("x-read-token")), "");
const listed = await call(token, "GET", `${namespace}/issues?per_page=10`, none, { "x-read-token": read_token }, 200);
const keys = getOr(map(andThen(listed.body, object({ items: array(object({ key: str, revision: int })) })), (b) => b.items.map((i) => `${i.key}@${i.revision}`)), []);
console.log(`     listed: ${keys.join(", ")}`);
await call(token, "GET", `${namespace}/issues?per_page=0&state=all`, none, {}, 200);
await call(token, "GET", `${namespace}/issues?per_page=10`, none, { "if-none-match": getOr(option(listed.headers.get("etag")), "") }, 304);
await call(token, "DELETE", `${namespace}/issues/fix-login/comments/1`, none, {}, 204);
await call(token, "PATCH", `${namespace}/issues/fix-login`, some({ state: "closed" }), {}, 200);
await call(token, "GET", "/v1/namespaces", none, {}, 200);
await call(token, "PATCH", namespace, some({ list_max_age_seconds: 30 }), {}, 200);
await call(token, "PATCH", namespace, some({ list_max_age_seconds: 9999 }), {}, 400);
await call(token, "PATCH", namespace, some({ archived: true }), {}, 200);
// Not asserted here: a create right after the archive. Each gateway isolate remembers a namespace's status for
// up to 60 s (the stated bound), so the answer depends on which isolate serves it. test/api covers the refusal.
await call("garbage", "GET", `${namespace}/issues/fix-login`, none, {}, 401);
const narrow = await call(token, "POST", "/v1/tokens", some({ scope: `${run}/fix-login`, actions: ["read"], ttl_seconds: 60 }), {}, 201);
const narrowToken = getOr(map(andThen(narrow.body, object({ token: str })), (b) => b.token), "");
await call(narrowToken, "GET", `${namespace}/issues/fix-login`, none, {}, 200);
await call(narrowToken, "GET", `${namespace}/issues`, none, {}, 403);
await call(narrowToken, "PATCH", `${namespace}/issues/fix-login`, some({ title: "no" }), {}, 403);
await call(token, "POST", "/v1/tokens", some({ scope: "*", actions: ["read"], ttl_seconds: 6000 }), {}, 403);

// ---- jurisdiction (only production can check it: the local runtime does not implement jurisdictions) ----
// One account name, minted twice: once in the EU with a hint, once with no place. They must be two separate
// accounts, and inside the EU one the issue, its shard, the pool record and the revocations must find each
// other: created, indexed, listed by label, archived, revoked.
const placed = (extra: Readonly<Record<string, string>>) =>
  call(magic, "POST", "/v1/tokens", some({ account: "smoke-resident", scope: "*", actions: ["read", "write", "admin", "mint"], ttl_seconds: 600, ...extra }), {}, 201);
const tokenIn = async (extra: Readonly<Record<string, string>>): Promise<string> => getOr(map(andThen((await placed(extra)).body, object({ token: str })), (b) => b.token), "");
const eu = await tokenIn({ jurisdiction: "eu", location_hint: "weur" });
const plain = await tokenIn({});
const home = `/v1/namespaces/${run}-eu`;
await call(eu, "PUT", home, none, { "idempotency-key": run }, 201);
const resident = await call(eu, "PUT", `${home}/issues/resident`, some({ title: "Lives in the EU", labels: ["eu"] }), { "idempotency-key": run }, 201);
const readEu = { "x-read-token": getOr(option(resident.headers.get("x-read-token")), "") };
const euList = await call(eu, "GET", `${home}/issues?labels=eu`, none, readEu, 200);
const euKeys = getOr(map(andThen(euList.body, object({ items: array(object({ key: str })) })), (b) => b.items.map((i) => i.key)), []);
failures += euKeys.join() === "resident" ? 0 : 1;
console.log(`     eu listed: ${euKeys.join(", ")}`);
await call(eu, "PATCH", `${home}/issues/resident`, some({ state: "closed" }), {}, 200);
await call(eu, "GET", `${home}/audit?shard=0`, none, {}, 200);
await call(plain, "GET", home, none, {}, 404);
await call(plain, "GET", `${home}/issues/resident`, none, {}, 404);
await call(eu, "POST", "/v1/tokens", some({ scope: "*", actions: ["read"], ttl_seconds: 60, jurisdiction: "us" }), {}, 403);
await call(eu, "PATCH", home, some({ archived: true }), {}, 200);
// A namespace with its own place, in an account that has none: its issue and shard live in the EU, while
// the namespace record and the account's namespace list stay where the account is.
const pinned = `/v1/namespaces/${run}-pinned`;
await call(plain, "PUT", pinned, some({ jurisdiction: "eu", location_hint: "weur" }), { "idempotency-key": run }, 201);
const pinnedIssue = await call(plain, "PUT", `${pinned}/issues/resident`, some({ title: "Namespace in the EU" }), { "idempotency-key": run }, 201);
const pinnedList = await call(plain, "GET", `${pinned}/issues`, none, { "x-read-token": getOr(option(pinnedIssue.headers.get("x-read-token")), "") }, 200);
const pinnedKeys = getOr(map(andThen(pinnedList.body, object({ items: array(object({ key: str })) })), (b) => b.items.map((i) => i.key)), []);
failures += pinnedKeys.join() === "resident" ? 0 : 1;
console.log(`     pinned namespace listed: ${pinnedKeys.join(", ")}`);
await call(plain, "GET", `${pinned}/issues/resident`, none, {}, 200);
await call(plain, "GET", `${pinned}/audit?shard=0`, none, {}, 200);
await call(plain, "PATCH", pinned, some({ jurisdiction: "us" }), {}, 400);

console.log(`${failures === 0 ? "PASS" : `FAILED ${failures}`} against ${base}; created=${created.status}`);
process.exitCode = failures === 0 ? 0 : 1;
