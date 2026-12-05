// Runs the README's examples against the live service and prints what came back, so the document quotes
// production and not memory.   node --env-file=.env bin/examples.ts
// Tokens are never printed: they are replaced by <token>.
import { json, object, str } from "../src/core/decode.ts";
import { andThen, getOr, map, option } from "../src/core/option.ts";

const base = getOr(option(process.env["ISSUES_URL"]), "http://localhost:8787");
const magic = getOr(option(process.env["MAGIC_TOKEN"]), "");
const SHOWN = ["etag", "x-indexed", "x-read-token", "link", "allow", "www-authenticate", "cache-control"];
type Got = Readonly<{ status: number; text: string; headers: Headers }>;

const call = async (token: string, method: string, path: string, body: string, headers: Readonly<Record<string, string>>, show: boolean): Promise<Got> => {
  const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === "" ? {} : { "content-type": "application/json" }), ...headers }, ...(body === "" ? {} : { body }) });
  const text = await res.text();
  const scrub = (s: string): string => s.replaceAll(/"token":"[^"]+"/g, '"token":"<token>"').replaceAll(/[0-9a-f]{32}/g, "<32 hex>");
  const sent = Object.entries(headers).map(([k, v]) => `${k}: ${scrub(v)}`);
  const back = SHOWN.flatMap((h) => getOr(map(option(res.headers.get(h)), (v) => [`${h}: ${scrub(v)}`]), []));
  const lines = [`${method} ${path}`, ...sent, ...(body === "" ? [] : [body]), "", String(res.status), ...back, ...(text === "" ? [] : [scrub(text)]), "----"];
  (show ? lines : []).forEach((l) => console.log(l));
  return { status: res.status, text, headers: res.headers };
};
const tokenOf = (g: Got): string => getOr(map(andThen(json(g.text), object({ token: str })), (b) => b.token), "");
const h = (g: Got, name: string): string => getOr(option(g.headers.get(name)), "");

const account = "readme";
const run = Date.now().toString(36);
const namespace = `/v1/namespaces/Docs-${run}`;
const J = JSON.stringify;

const minted = await call(magic, "POST", "/v1/tokens", J({ account, scope: "*", actions: ["read", "write", "admin", "mint"], ttl_seconds: 3600 }), {}, true);
const t = tokenOf(minted);
await call(magic, "GET", "/v1/namespaces", "", {}, true);
await call(magic, "POST", "/v1/tokens", J({ scope: "*", actions: ["read"], ttl_seconds: 60 }), {}, true);

await call(t, "PUT", namespace, "", { "idempotency-key": "namespace-1" }, true);
const created = await call(t, "PUT", `${namespace}/issues/Fix-Login`, J({ title: "Fix login", body: "It is broken.", labels: ["bug", "p1"], assignee: "sam" }), { "idempotency-key": "k1" }, true);
await call(t, "PUT", `${namespace}/issues/fix-login`, J({ title: "Fix login", body: "It is broken.", labels: ["bug", "p1"], assignee: "sam" }), { "idempotency-key": "k1" }, true);
await call(t, "PUT", `${namespace}/issues/fix-login`, J({ title: "Something else" }), { "idempotency-key": "k1" }, true);
await call(t, "PUT", `${namespace}/issues/fix-login`, J({ title: "Other" }), { "idempotency-key": "k2" }, true);
await call(t, "GET", `${namespace}/issues/fix-login`, "", { "if-none-match": h(created, "etag") }, true);
await call(t, "PATCH", `${namespace}/issues/fix-login`, J({ state: "closed", assignee: JSON.parse("null") as unknown }), { "if-match": '"1"', "idempotency-key": "p1" }, true);
await call(t, "PATCH", `${namespace}/issues/fix-login`, J({ title: "late" }), { "if-match": '"1"' }, true);
await call(t, "PATCH", `${namespace}/issues/fix-login`, J({ title: "A" }), { "idempotency-key": "K1" }, true);
await call(t, "PATCH", `${namespace}/issues/fix-login`, J({ title: "B" }), { "idempotency-key": "K2" }, true);
await call(t, "PATCH", `${namespace}/issues/fix-login`, J({ title: "A" }), { "idempotency-key": "K1" }, true);

// refusals that name their cause
await call(t, "PUT", `${namespace}/issues/bad`, J({ title: "x".repeat(257) }), { "idempotency-key": "b" }, true);
await call(t, "PUT", `${namespace}/issues/bad`, J({ title: "x", colour: "red" }), { "idempotency-key": "b" }, true);
await call(t, "GET", `${namespace}/issues?label=bug`, "", {}, true);
await call(t, "DELETE", `${namespace}/issues/fix-login`, "", {}, true);

// comments
await call(t, "POST", `${namespace}/issues/fix-login/comments`, J({ body: "hello" }), { "idempotency-key": "c1" }, true);
await call(t, "POST", `${namespace}/issues/fix-login/comments`, J({ body: "hello" }), { "idempotency-key": "c1" }, true);
await call(t, "POST", `${namespace}/issues/fix-login/comments`, J({ body: "second" }), { "idempotency-key": "c2" }, false);
await call(t, "GET", `${namespace}/issues/fix-login/comments?per_page=1`, "", {}, true);
await call(t, "PATCH", `${namespace}/issues/fix-login/comments/1`, J({ body: "hello, edited" }), {}, true);
await call(t, "DELETE", `${namespace}/issues/fix-login/comments/2`, "", {}, true);

// lists
await call(t, "PUT", `${namespace}/issues/second`, J({ title: "Second", labels: ["bug"] }), { "idempotency-key": "s" }, false);
const third = await call(t, "PUT", `${namespace}/issues/third`, J({ title: "Third" }), { "idempotency-key": "t" }, false);
const fresh = { "x-read-token": h(third, "x-read-token") };
const page = await call(t, "GET", `${namespace}/issues?state=all&per_page=2`, "", fresh, true);
const link = h(page, "link");
const next = new URL(link.slice(1, link.indexOf(">")));
await call(t, "GET", `${next.pathname}${next.search}`, "", fresh, true);
const bug = await call(t, "GET", `${namespace}/issues?state=all&labels=bug`, "", fresh, true);
await call(t, "GET", `${namespace}/issues?state=all&labels=bug`, "", { ...fresh, "if-none-match": h(bug, "etag") }, true);
await call(t, "GET", `${namespace}/issues?state=closed`, "", { ...fresh, "if-none-match": h(bug, "etag") }, true);
await call(t, "GET", `${namespace}/issues?per_page=0`, "", fresh, true);

// namespaces
await call(t, "PATCH", namespace, J({ list_max_age_seconds: 30 }), {}, true);
await call(t, "GET", "/v1/namespaces?per_page=1", "", {}, true);

// tokens
const scoped = await call(t, "POST", "/v1/tokens", J({ scope: `docs-${run}`, actions: ["read", "mint"], ttl_seconds: 600 }), {}, true);
await call(tokenOf(scoped), "POST", "/v1/tokens", J({ scope: `docs-${run}/fix-login`, actions: ["read"], ttl_seconds: 60 }), {}, true);
await call(tokenOf(scoped), "POST", "/v1/tokens", J({ scope: "*", actions: ["read"], ttl_seconds: 60 }), {}, true);
await call(tokenOf(scoped), "PATCH", `${namespace}/issues/fix-login`, J({ title: "no" }), {}, true);
await call("not-a-token", "GET", namespace, "", {}, true);
await call(t, "POST", "/v1/tokens/revoke", J({ token_id: "00000000-0000-4000-8000-000000000000", expires_at: 1900000000 }), {}, true);
