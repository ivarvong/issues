// Runs the README's examples against the live service and prints what came back, so the document quotes
// production and not memory.   node --env-file=.env bin/examples.ts
// Tokens are never printed: they are replaced by <token>.
import { json, object, str } from "../src/core/decode.ts";
import { andThen, getOr, map, option } from "../src/core/option.ts";

const base = getOr(option(process.env["ISSUES_URL"]), "http://localhost:8787");
const magic = getOr(option(process.env["MAGIC_TOKEN"]), "");
const SHOWN = ["etag", "link", "allow", "www-authenticate", "cache-control"];
type Got = Readonly<{ status: number; text: string; headers: Headers }>;

const call = async ({ token, method, path, body, headers, show }: Readonly<{ token: string; method: string; path: string; body: string; headers: Readonly<Record<string, string>>; show: boolean }>): Promise<Got> => {
  const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === "" ? {} : { "content-type": "application/json" }), ...headers }, ...(body === "" ? {} : { body }) });
  const text = await res.text();
  const scrub = (s: string): string => s.replaceAll(/"token":"[^"]+"/g, '"token":"<token>"');
  const sent = Object.entries(headers).map(([k, v]) => `${k}: ${scrub(v)}`);
  const back = SHOWN.flatMap((h) => getOr(map(option(res.headers.get(h)), (v) => [`${h}: ${scrub(v)}`]), []));
  const lines = [`${method} ${path}`, ...sent, ...(body === "" ? [] : [body]), "", String(res.status), ...back, ...(text === "" ? [] : [scrub(text)]), "----"];
  (show ? lines : []).forEach((l) => console.log(l));
  return { status: res.status, text, headers: res.headers };
};
const tokenOf = (g: Got): string => getOr(map(andThen(json(g.text), object({ token: str })), (b) => b.token), "");
const h = (g: Got, name: string): string => getOr(option(g.headers.get(name)), "");

const run = Date.now().toString(36);
const namespace = `/v1/namespaces/Docs-${run}`;
const J = JSON.stringify;

// The account of these examples: the same Idempotency-Key finds it again on every later run.
const account = await call({ token: magic, method: "POST", path: "/v1/accounts", body: J({ name: "readme" }), headers: { "idempotency-key": "readme" }, show: true });
const account_id = getOr(map(andThen(json(account.text), object({ account_id: str })), (b) => b.account_id), "");
const minted = await call({ token: magic, method: "POST", path: "/v1/tokens", body: J({ account_id, scope: "*", actions: ["read", "write", "admin", "mint"], ttl_seconds: 3600 }), headers: {}, show: true });
const t = tokenOf(minted);
await call({ token: magic, method: "GET", path: "/v1/namespaces", body: "", headers: {}, show: true });
await call({ token: magic, method: "POST", path: "/v1/tokens", body: J({ scope: "*", actions: ["read"], ttl_seconds: 60 }), headers: {}, show: true });

await call({ token: t, method: "PUT", path: namespace, body: "", headers: { "idempotency-key": "namespace-1" }, show: true });
const created = await call({ token: t, method: "PUT", path: `${namespace}/issues/Fix-Login`, body: J({ title: "Fix login", body: "It is broken.", labels: ["bug", "p1"], assignee: "sam" }), headers: { "idempotency-key": "k1" }, show: true });
await call({ token: t, method: "PUT", path: `${namespace}/issues/fix-login`, body: J({ title: "Fix login", body: "It is broken.", labels: ["bug", "p1"], assignee: "sam" }), headers: { "idempotency-key": "k1" }, show: true });
await call({ token: t, method: "PUT", path: `${namespace}/issues/fix-login`, body: J({ title: "Something else" }), headers: { "idempotency-key": "k1" }, show: true });
await call({ token: t, method: "PUT", path: `${namespace}/issues/fix-login`, body: J({ title: "Other" }), headers: { "idempotency-key": "k2" }, show: true });
await call({ token: t, method: "GET", path: `${namespace}/issues/fix-login`, body: "", headers: { "if-none-match": h(created, "etag") }, show: true });
await call({ token: t, method: "PATCH", path: `${namespace}/issues/fix-login`, body: J({ state: "closed", assignee: JSON.parse("null") as unknown }), headers: { "if-match": '"1"', "idempotency-key": "p1" }, show: true });
await call({ token: t, method: "PATCH", path: `${namespace}/issues/fix-login`, body: J({ title: "late" }), headers: { "if-match": '"1"' }, show: true });
await call({ token: t, method: "PATCH", path: `${namespace}/issues/fix-login`, body: J({ title: "A" }), headers: { "idempotency-key": "K1" }, show: true });
await call({ token: t, method: "PATCH", path: `${namespace}/issues/fix-login`, body: J({ title: "B" }), headers: { "idempotency-key": "K2" }, show: true });
await call({ token: t, method: "PATCH", path: `${namespace}/issues/fix-login`, body: J({ title: "A" }), headers: { "idempotency-key": "K1" }, show: true });

// refusals that name their cause
await call({ token: t, method: "PUT", path: `${namespace}/issues/bad`, body: J({ title: "x".repeat(257) }), headers: { "idempotency-key": "b" }, show: true });
await call({ token: t, method: "PUT", path: `${namespace}/issues/bad`, body: J({ title: "x", colour: "red" }), headers: { "idempotency-key": "b" }, show: true });
await call({ token: t, method: "GET", path: `${namespace}/issues?label=bug`, body: "", headers: {}, show: true });
await call({ token: t, method: "DELETE", path: `${namespace}/issues/fix-login`, body: "", headers: {}, show: true });

// comments
await call({ token: t, method: "POST", path: `${namespace}/issues/fix-login/comments`, body: J({ body: "hello" }), headers: { "idempotency-key": "c1" }, show: true });
await call({ token: t, method: "POST", path: `${namespace}/issues/fix-login/comments`, body: J({ body: "hello" }), headers: { "idempotency-key": "c1" }, show: true });
await call({ token: t, method: "POST", path: `${namespace}/issues/fix-login/comments`, body: J({ body: "second" }), headers: { "idempotency-key": "c2" }, show: false });
await call({ token: t, method: "GET", path: `${namespace}/issues/fix-login/comments?per_page=1`, body: "", headers: {}, show: true });
await call({ token: t, method: "PATCH", path: `${namespace}/issues/fix-login/comments/1`, body: J({ body: "hello, edited" }), headers: {}, show: true });
await call({ token: t, method: "DELETE", path: `${namespace}/issues/fix-login/comments/2`, body: "", headers: {}, show: true });

// lists
await call({ token: t, method: "PUT", path: `${namespace}/issues/second`, body: J({ title: "Second", labels: ["bug"] }), headers: { "idempotency-key": "s" }, show: false });
await call({ token: t, method: "PUT", path: `${namespace}/issues/third`, body: J({ title: "Third" }), headers: { "idempotency-key": "t" }, show: false });
// What a client does to list its own write: ask until the list has it, for at most the 10 seconds the README promises.
const settled = async (attempts: number): Promise<boolean> => {
  const seen = (await call({ token: t, method: "GET", path: `${namespace}/issues?state=all&per_page=2`, body: "", headers: {}, show: false })).text.includes('"key":"third"');
  const wait = !seen && attempts > 1;
  await new Promise((done) => setTimeout(done, wait ? 1_000 : 0));
  return wait ? settled(attempts - 1) : seen;
};
console.log(`(the list has the last write: ${String(await settled(11))})`);
const page = await call({ token: t, method: "GET", path: `${namespace}/issues?state=all&per_page=2`, body: "", headers: {}, show: true });
const link = h(page, "link");
const next = new URL(link.slice(1, link.indexOf(">")));
await call({ token: t, method: "GET", path: `${next.pathname}${next.search}`, body: "", headers: {}, show: true });
const bug = await call({ token: t, method: "GET", path: `${namespace}/issues?state=all&labels=bug`, body: "", headers: {}, show: true });
await call({ token: t, method: "GET", path: `${namespace}/issues?state=all&labels=bug`, body: "", headers: { "if-none-match": h(bug, "etag") }, show: true });
await call({ token: t, method: "GET", path: `${namespace}/issues?state=closed`, body: "", headers: { "if-none-match": h(bug, "etag") }, show: true });
await call({ token: t, method: "GET", path: `${namespace}/issues?per_page=0`, body: "", headers: {}, show: true });

// namespaces
await call({ token: t, method: "PATCH", path: namespace, body: J({ archived: false }), headers: {}, show: true });
await call({ token: t, method: "GET", path: "/v1/namespaces?per_page=1", body: "", headers: {}, show: true });

// tokens
const scoped = await call({ token: t, method: "POST", path: "/v1/tokens", body: J({ scope: `docs-${run}`, actions: ["read", "mint"], ttl_seconds: 600 }), headers: {}, show: true });
await call({ token: tokenOf(scoped), method: "POST", path: "/v1/tokens", body: J({ scope: `docs-${run}/fix-login`, actions: ["read"], ttl_seconds: 60 }), headers: {}, show: true });
await call({ token: tokenOf(scoped), method: "POST", path: "/v1/tokens", body: J({ scope: "*", actions: ["read"], ttl_seconds: 60 }), headers: {}, show: true });
await call({ token: tokenOf(scoped), method: "PATCH", path: `${namespace}/issues/fix-login`, body: J({ title: "no" }), headers: {}, show: true });
await call({ token: "not-a-token", method: "GET", path: namespace, body: "", headers: {}, show: true });
await call({ token: t, method: "POST", path: "/v1/tokens/revoke", body: J({ token_id: "00000000-0000-4000-8000-000000000000" }), headers: {}, show: true });
