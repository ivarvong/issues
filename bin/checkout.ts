// The full checkout: every endpoint, and every answer each one can give, asked for over HTTP.
//   node --env-file=.env bin/checkout.ts [--base <url>] [--all]
//   --base   the service (default: ISSUES_URL)
//   --all    print every check, not only the ones that failed
// bin/checkout.sh runs it against this code, or any branch of it, served locally with imports on.
//
// EXPECTED (below) says which answers each endpoint has. The run fails when a check fails, when an endpoint of the
// route table (src/entry/route.ts) is not in EXPECTED, and when an answer in EXPECTED was never seen. What cannot be
// asked for from outside is in UNREACHABLE, by name and with the reason, and is printed.
//
// It writes only to `internal-` accounts, except that each run creates one empty account (a 201 needs a new one).
// Its 503s are real: fault rules, attached by name to its own requests, or aimed at accounts that exist for one run.
// It does not start while anybody else's fault rules are in force, and removes its own however it ends.
//
// No token is ever printed.
// Exit status: 0 everything passed; 1 something did not; 2 it did not start.
import http from "node:http";
import https from "node:https";
import { parseArgs } from "node:util";
import { anything, array, canonical, int, json, object, record, str } from "../src/core/decode.ts";
import type { Option } from "../src/core/option.ts";
import { andThen, getOr, head, lookup, map, none, nullable, option, some } from "../src/core/option.ts";
import { table } from "../src/entry/route.ts";
import { pooled } from "./transfer.ts";

const { values: given } = parseArgs({ options: { base: { type: "string" }, all: { type: "boolean" } } });
const base = getOr(option(given.base), getOr(option(process.env["ISSUES_URL"]), "http://localhost:8787"));
const OPERATOR = getOr(option(process.env["MAGIC_TOKEN"]), "");
const run = `checkout-${Date.now().toString(36)}`;
const ACCOUNT = "internal-checkout";
const PROBE = "internal-ratelimit-checkout"; // internal, and held to a customer's rate limits (src/core/rate.ts)
const FULL = "internal-checkout-full"; // holds the most single-token revocations an account can
const NOBODY = "internal-checkout-nobody"; // what the fault rules are aimed at, so that only X-Fault attaches them
const DARK = Array.from({ length: 16 }, (_, n) => `internal-dark-${run}-${n}`); // accounts whose revocations cannot be read
const AT_ONCE = 24;
const SPREAD_MS = 31_000; // an archive or a revocation is in force everywhere within about 30 seconds (README)
const LISTED_MS = 10_000; // a write is in every list sent 10 seconds or more after its answer (README)
const MIB = 1_048_576;
const NULL = nullable(none); // JSON's null, as the API shows a field that is not set
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

// ---- a request ---------------------------------------------------------------------------------------------
// Node's own client and not fetch: fetch refuses to send a body with a GET, and that is one of the checks.
type Headers_ = Readonly<Record<string, string>>;
type Ask = Readonly<{ method: string; path: string; token: string; body: Option<string | Uint8Array>; headers: Headers_; chunked: boolean }>;
// `status` 0: no answer.
type Got = Readonly<{ status: number; code: string; message: string; body: Option<unknown>; text: string; headers: Headers_; ms: number }>;
const at = new URL(base);
const wire = at.protocol === "https:" ? https : http;
const agent = new wire.Agent({ keepAlive: true, maxSockets: 64 });
const errorOf = object({ error: object({ code: str, message: str }) });
const sent = (ask: Ask): Promise<Got> =>
  new Promise((done) => {
    const started = performance.now();
    const bytes = getOr<string | Uint8Array>(ask.body, "");
    const length: Headers_ = ask.body.t === "some" && !ask.chunked ? { "content-length": String(Buffer.byteLength(bytes)) } : {};
    const lost = (why: string): void => done({ status: 0, code: "", message: why, body: none, text: "", headers: {}, ms: performance.now() - started });
    const request = wire.request(
      `${at.origin}${ask.path}`,
      { method: ask.method, agent, headers: { ...(ask.token === "" ? {} : { authorization: `Bearer ${ask.token}` }), ...length, ...ask.headers }, signal: AbortSignal.timeout(20_000) },
      (response) => {
        const parts: Buffer[] = [];
        response.on("data", (part: Buffer) => parts.push(part));
        response.on("error", (e) => lost(e.name));
        response.on("end", () => {
          const text = Buffer.concat(parts).toString("utf8");
          const body = json(text);
          const error = andThen(body, errorOf);
          done({
            status: getOr(option(response.statusCode), 0),
            code: getOr(map(error, (e) => e.error.code), ""),
            message: getOr(map(error, (e) => e.error.message), ""),
            body,
            text,
            headers: Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name, [value].flat().join(", ")])),
            ms: performance.now() - started,
          });
        });
      },
    );
    request.on("error", (e) => lost(e.name));
    // Written in two parts with no Content-Length: a length nobody declared.
    (ask.chunked ? [bytes.slice(0, 1_000)] : []).forEach((first) => request.write(first));
    request.end(ask.chunked ? bytes.slice(1_000) : bytes);
  });
const text = (value: unknown): Option<string> => some(JSON.stringify(value));
const asking = (method: string, path: string, token: string, rest: Partial<Ask> = {}): Ask => ({ method, path, token, body: none, headers: {}, chunked: false, ...rest });
const idem = (key: string): Headers_ => ({ "idempotency-key": key });
const header = (got: Got, name: string): string => getOr(lookup(got.headers, name), "");
const read = <T>(got: Got, decoder: (u: unknown) => Option<T>, fallback: T): T => getOr(andThen(got.body, decoder), fallback);
const field = (got: Got, name: string): Option<unknown> => andThen(andThen(got.body, record(anything)), (b) => lookup(b, name));
const textOf = (got: Got, name: string): string => getOr(andThen(field(got, name), str), "");

// ---- which endpoint a request is for -----------------------------------------------------------------------
const NAMES: Readonly<Record<string, string>> = { ":namespace": "{ns}", ":key": "{key}", ":seq": "{seq}", ":account_id": "{account}" };
const shown = (pattern: string): string => pattern.split("/").map((part) => getOr(lookup(NAMES, part), part)).join("/");
const fits = (pattern: string, path: string): boolean => {
  const [want, has] = [pattern.split("/"), path.split("?").slice(0, 1).join("").split("/")];
  return want.length === has.length && want.every((part, n) => (part.startsWith(":") ? has[n] !== "" : part === has[n]));
};
const endpointOf = (method: string, path: string): string => {
  const rows = table.filter((row) => fits(row.pattern, path));
  return getOr(map(head(rows.filter((row) => row.method === method)), (row) => `${row.method} ${shown(row.pattern)}`), getOr(map(head(rows), (row) => `other methods ${shown(row.pattern)}`), "no such path"));
};

// ---- one check ---------------------------------------------------------------------------------------------
// What must be true of every answer, whatever was asked.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const builds = new Set<string>();
const always = (ask: Ask, got: Got): readonly string[] => {
  const [cache, scheme, retry] = [header(got, "cache-control"), header(got, "www-authenticate"), header(got, "retry-after")];
  const challenge = got.code !== "invalid_token" || ask.token !== "" ? 'Bearer realm="issues", error="invalid_token"' : 'Bearer realm="issues"';
  (header(got, "x-build") === "" ? [] : [header(got, "x-build")]).forEach((build) => builds.add(build));
  return [
    ...(UUID.test(header(got, "x-request-id")) ? [] : ["no X-Request-Id"]),
    ...(cache === "private, no-cache" || cache === "no-store" ? [] : [`Cache-Control is "${cache}"`]),
    ...(got.status === 401 && scheme !== challenge ? [`WWW-Authenticate is "${scheme}"`] : []),
    ...(got.status === 503 && retry !== "1" ? [`Retry-After is "${retry}"`] : []),
    ...(got.status === 429 && retry !== "60" ? [`Retry-After is "${retry}"`] : []),
    ...(got.status === 405 && header(got, "allow") === "" ? ["no Allow"] : []),
    ...((got.status === 304 || got.status === 204) && got.text !== "" ? ["it has a body"] : []),
    ...(got.status >= 400 && ask.method !== "HEAD" && got.code === "" ? ["not the service's error shape"] : []),
    ...(header(got, "x-ship-drill") === "" ? [] : ["it carries x-ship-drill"]),
  ];
};
type Result = Readonly<{ endpoint: string; outcome: string; why: string; problems: readonly string[]; ms: number }>;
const results: Result[] = [];
const outcomeOf = (got: Got): string => [String(got.status), got.code].filter((part) => part !== "").join(" ");
// `want`: "200", or "400 invalid_request". `facts`: what else must be true of the answer; each string is a complaint.
type Facts = (got: Got) => readonly string[];
const judge = ({ ask, got, want, why, facts }: Readonly<{ ask: Ask; got: Got; want: string; why: string; facts: Facts }>): Got => {
  const right = outcomeOf(got) === want || (ask.method === "HEAD" && String(got.status) === want.slice(0, 3));
  const problems = right ? [...always(ask, got), ...facts(got)] : [`wanted ${want}, got ${got.status === 0 ? `no answer (${got.message})` : `${outcomeOf(got)} ${got.message}`}`];
  results.push({ endpoint: endpointOf(ask.method, ask.path), outcome: want, why, problems, ms: got.ms });
  return got;
};
const nothing: Facts = () => [];
const check = async (ask: Ask, want: string, why: string, facts: Facts = nothing): Promise<Got> => judge({ ask, got: await sent(ask), want, why, facts });
// Fields of the answer's body, compared as JSON values.
const has =
  (wanted: Readonly<Record<string, unknown>>): Facts =>
  (got) =>
    Object.entries(wanted).flatMap(([name, value]) => {
      const fields = getOr(andThen(got.body, record(some)), {});
      const found = Object.hasOwn(fields, name) ? canonical(fields[name]) : "missing";
      return found === canonical(value) ? [] : [`${name} is ${found.slice(0, 80)}, not ${canonical(value).slice(0, 80)}`];
    });
const says =
  (part: string): Facts =>
  (got) =>
    got.message.includes(part) ? [] : [`the message does not mention "${part}": ${got.message}`];
const headed =
  (name: string, value: string): Facts =>
  (got) =>
    header(got, name) === value ? [] : [`${name} is "${header(got, name)}", not "${value}"`];
const all =
  (...facts: readonly Facts[]): Facts =>
  (got) =>
    facts.flatMap((one) => one(got));
const itemsOf = (got: Got): readonly Readonly<Record<string, unknown>>[] => read(got, object({ items: array(record(anything)) }), { items: [] }).items;
const lists =
  (name: string, wanted: readonly unknown[]): Facts =>
  (got) => {
    const found = itemsOf(got).map((item) => item[name]);
    return canonical(found) === canonical(wanted) ? [] : [`its items' ${name} are ${canonical(found).slice(0, 200)}, not ${canonical(wanted).slice(0, 200)}`];
  };
const filled: Facts = (got) => (itemsOf(got).length > 0 ? [] : ["it is empty"]);
const nextOf = (got: Got): string => getOr(map(option(/^<https?:\/\/[^/]+([^>]+)>; rel="next"$/.exec(header(got, "link"))), (found) => String(found[1])), "");
// Every page of a list, from its first, by its Link headers alone.
const walk = async (path: string, token: string, name: string, pages: number): Promise<readonly unknown[]> => {
  const got = await check(asking("GET", path, token), "200", "a page of a walk");
  const next = nextOf(got);
  return [...itemsOf(got).map((item) => item[name]), ...(next === "" || pages <= 1 ? [] : await walk(next, token, name, pages - 1))];
};
const problem = (endpoint: string, outcome: string, why: string, problems: readonly string[]): number => results.push({ endpoint, outcome, why, problems, ms: 0 });
// Setting up, where the contract allows a wait: a new namespace may be 404 for up to 10 seconds. Not itself a check.
const until = async (ask: Ask, good: (got: Got) => boolean, tries: number, wait_ms: number): Promise<Got> => {
  const got = await sent(ask);
  const again = !good(got) && tries > 1;
  await pause(again ? wait_ms : 0);
  return again ? until(ask, good, tries - 1, wait_ms) : got;
};
type Task = () => Promise<unknown>;
const together = (tasks: readonly Task[]): Promise<unknown> => pooled({ items: tasks, at_once: AT_ONCE, work: (task) => task() });

// ---- what each endpoint can answer -------------------------------------------------------------------------
// Every endpoint checks the token, its limits, the body's size and the request's shape in one place, and is still
// asked for each of these itself.
const SHARED = ["400 invalid_request", "401 invalid_token", "401 token_expired", "401 token_revoked", "403 forbidden", "413 payload_too_large", "429 rate_limited", "503 unavailable"];
const but = (left_out: readonly string[], more: readonly string[]): readonly string[] => [...SHARED.filter((outcome) => !left_out.includes(outcome)), ...more];
const NS = "/v1/namespaces/{ns}";
const ISSUE = `${NS}/issues/{key}`;
const importing = { on: false }; // read from the service: whether this deploy has imports on
const EXPECTED = (): Readonly<Record<string, readonly string[]>> => ({
  "POST /v1/tokens": but([], ["201", "404 not_found"]),
  "POST /v1/tokens/revoke": but([], ["200", "409 revocation_limit"]),
  "GET /v1/tokens": but([], ["200"]),
  "GET /v1/tokens/self": but(["403 forbidden"], ["200"]),
  "GET /v1/flags": but([], ["200"]),
  "PUT /v1/flags": but([], ["200", "412 precondition_failed"]),
  "GET /v1/faults": but(["503 unavailable"], ["200"]),
  "PUT /v1/faults": but(["503 unavailable"], ["200", "409 conflict", "412 precondition_failed"]),
  "DELETE /v1/faults": but(["400 invalid_request", "503 unavailable"], ["200"]),
  "POST /v1/accounts": but([], ["200", "201", "422 key_reused"]),
  "GET /v1/accounts/{account}/flags": but([], ["200"]),
  "PUT /v1/accounts/{account}/flags": but([], ["200", "412 precondition_failed"]),
  "POST /v1/accounts/{account}/import": importing.on ? but([], ["200", "404 not_found", "409 conflict"]) : but(["503 unavailable"], []),
  "GET /v1/accounts/{account}/namespaces/{ns}/audit": but([], ["200", "400 invalid_name", "404 not_found"]),
  "GET /v1/export": but([], ["200"]),
  "GET /v1/namespaces": but([], ["200", "304"]),
  [`PUT ${NS}`]: but([], ["200", "201", "400 invalid_name", "409 conflict", "422 key_reused"]),
  [`GET ${NS}`]: but([], ["200", "304", "400 invalid_name", "404 not_found"]),
  [`PATCH ${NS}`]: but([], ["200", "400 invalid_name", "404 not_found", "412 precondition_failed", "422 key_reused"]),
  [`GET ${NS}/issues`]: but([], ["200", "304", "400 invalid_name", "404 not_found"]),
  [`POST ${NS}/issues`]: but([], ["200", "201", "400 invalid_name", "404 not_found", "409 archived", "422 key_reused"]),
  [`PUT ${ISSUE}`]: but([], ["200", "201", "400 invalid_name", "404 not_found", "409 archived", "409 conflict", "422 key_reused"]),
  [`GET ${ISSUE}`]: but([], ["200", "304", "400 invalid_name", "404 not_found"]),
  [`PATCH ${ISSUE}`]: but([], ["200", "400 invalid_name", "404 not_found", "409 archived", "412 precondition_failed", "422 key_reused"]),
  [`GET ${ISSUE}/comments`]: but([], ["200", "400 invalid_name", "404 not_found"]),
  [`POST ${ISSUE}/comments`]: but([], ["200", "201", "400 invalid_name", "404 not_found", "409 archived", "409 conflict", "422 key_reused"]),
  [`PATCH ${ISSUE}/comments/{seq}`]: but([], ["200", "400 invalid_name", "404 not_found", "409 archived"]),
  [`DELETE ${ISSUE}/comments/{seq}`]: but([], ["204", "400 invalid_name", "404 not_found", "409 archived"]),
  ...Object.fromEntries([...new Set(table.map((row) => row.pattern))].map((pattern) => [`other methods ${shown(pattern)}`, ["405 method_not_allowed"]])),
  "no such path": ["404 not_found"],
});
const UNREACHABLE = (): readonly (readonly [string, string])[] => [
  ["500 internal, every endpoint", "a bug by definition. No check answered it"],
  ["503 on GET, PUT and DELETE /v1/faults", "the fault endpoints are never faulted, by design: it takes two of the three flag replicas really being down"],
  ["409 conflict on PUT /v1/flags", "needs another write in the same instant: asked for as a race, and reported, not required"],
  ...(importing.on ? [] : [["200, 404, 409 and 503 on POST /v1/accounts/{account}/import", "imports are off on this deploy, so an operator gets the 403. bin/checkout.sh turns them on"] as const]),
];

// ---- every endpoint, with a request that would be accepted -------------------------------------------------
// `path`: of things that exist in this run. `lacks`: the actions of a token that does not cover it.
// `refuses`: the headers it does not take. `writes`: it reads a JSON body.
type Endpoint = Readonly<{ method: string; path: string; by: "operator" | "account"; lacks: readonly string[]; refuses: readonly string[]; writes: boolean; headers: Headers_; fault: string }>;
const [MATCH, NONE_MATCH, KEY] = ["If-Match", "If-None-Match", "Idempotency-Key"];
const main = `/v1/namespaces/${run}`;
const shelved = `/v1/namespaces/${run}-shelved`;
const issue = `${main}/issues/fix-login`;
const spare = `${main}/issues/spare`; // what the 503s write to: a write that got through changes nothing checked
const inAccount = `/v1/accounts/${ACCOUNT}`;
const row = (method: string, path: string, rest: Partial<Endpoint>): Endpoint => ({ method, path, by: "account", lacks: method === "GET" ? ["write", "admin", "mint"] : ["read"], refuses: [], writes: method !== "GET" && method !== "DELETE", headers: {}, fault: "entity", ...rest });
const operator = { by: "operator" } as const;
const ENDPOINTS: readonly Endpoint[] = [
  row("POST", "/v1/tokens", { refuses: [MATCH, NONE_MATCH, KEY], fault: "source" }),
  row("POST", "/v1/tokens/revoke", { refuses: [MATCH, NONE_MATCH, KEY], fault: "source" }),
  row("GET", "/v1/tokens", { lacks: ["read", "write", "mint"], refuses: [MATCH, NONE_MATCH, KEY], fault: "source" }),
  row("GET", "/v1/tokens/self", { lacks: [], refuses: [MATCH, NONE_MATCH, KEY], fault: "" }),
  row("GET", "/v1/flags", { ...operator, refuses: [MATCH, NONE_MATCH, KEY], fault: "replicas" }),
  row("PUT", "/v1/flags", { ...operator, refuses: [NONE_MATCH, KEY], headers: { "if-match": "999999" }, fault: "replicas" }),
  row("GET", "/v1/faults", { ...operator, refuses: [MATCH, NONE_MATCH, KEY], fault: "" }),
  row("PUT", "/v1/faults", { ...operator, refuses: [NONE_MATCH, KEY], headers: { "if-match": "999999" }, fault: "" }),
  row("DELETE", "/v1/faults", { ...operator, fault: "" }),
  row("POST", "/v1/accounts", { ...operator, refuses: [MATCH], headers: idem(run), fault: "source" }),
  row("GET", `${inAccount}/flags`, { ...operator, refuses: [MATCH, NONE_MATCH, KEY], fault: "source" }),
  row("PUT", `${inAccount}/flags`, { ...operator, refuses: [NONE_MATCH, KEY], headers: { "if-match": "999999" }, fault: "source" }),
  row("POST", `${inAccount}/import`, { ...operator, refuses: [MATCH, NONE_MATCH, KEY] }),
  row("GET", `${inAccount}/namespaces/${run}/audit`, { ...operator, refuses: [MATCH, NONE_MATCH, KEY], fault: "shard" }),
  row("GET", "/v1/export", { refuses: [MATCH, NONE_MATCH, KEY], fault: "shard" }),
  row("GET", "/v1/namespaces", { refuses: [MATCH, KEY], fault: "list" }),
  row("PUT", main, { lacks: ["read", "write", "mint"], refuses: [MATCH], headers: idem(run) }),
  row("GET", main, { refuses: [MATCH, KEY] }),
  row("PATCH", main, { lacks: ["read", "write", "mint"], refuses: [NONE_MATCH] }),
  row("GET", `${main}/issues`, { refuses: [MATCH, KEY], fault: "list" }),
  row("POST", `${main}/issues`, { refuses: [MATCH], headers: idem(run) }),
  row("PUT", issue, { refuses: [MATCH], headers: idem(run) }),
  row("GET", issue, { refuses: [MATCH, KEY] }),
  row("PATCH", issue, { refuses: [NONE_MATCH] }),
  row("GET", `${issue}/comments`, { refuses: [MATCH, KEY] }),
  row("POST", `${issue}/comments`, { refuses: [MATCH, NONE_MATCH] }),
  row("PATCH", `${issue}/comments/1`, { refuses: [MATCH, NONE_MATCH] }),
  row("DELETE", `${issue}/comments/1`, { refuses: [MATCH, NONE_MATCH] }),
];
const isImport = (e: Endpoint): boolean => endpointOf(e.method, e.path).endsWith("/import");

// ---- start -------------------------------------------------------------------------------------------------
const versionOf = (got: Got): number => read(got, object({ version: int }), { version: -1 }).version;
const faultsHeld = (got: Got): number => read(got, object({ faults: array(anything) }), { faults: [] }).faults.length;
const minting = (account_id: string, more: Readonly<Record<string, unknown>> = {}): Ask => asking("POST", "/v1/tokens", OPERATOR, { body: text({ account_id, scope: "*", actions: ["read", "write", "admin", "mint"], ttl_seconds: 1_800, ...more }) });
const child = (parent: string, more: Readonly<Record<string, unknown>> = {}): Ask => asking("POST", "/v1/tokens", parent, { body: text({ scope: "*", actions: ["read"], ttl_seconds: 900, ...more }) });
const tokenOf = (got: Got): string => textOf(got, "token");
const held = await sent(asking("GET", "/v1/faults", OPERATOR));
const injecting = textOf(held, "injection");
const ready = held.status === 200 && faultsHeld(held) === 0;

const checkout = async (): Promise<void> => {
  const started = performance.now();
  const step = (what: string): void => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(5)}s  ${what}`);
  step(`${run} against ${base}; fault injection: ${injecting}`);

  // ---- tokens and what they are used for ----
  const minted = await check(minting(ACCOUNT), "201", "the operator mints for an account", all(has({ account_id: ACCOUNT, scope: "*", actions: ["read", "write", "admin", "mint"] }), headed("cache-control", "no-store")));
  const T = tokenOf(minted);
  const [stranger, probe, full, doomed, old, brief] = (await Promise.all([minting(`${ACCOUNT}-other`), minting(PROBE), minting(FULL), minting(ACCOUNT), minting(`${ACCOUNT}-rotate`), minting(ACCOUNT, { ttl_seconds: 2 })].map((ask) => check(ask, "201", "the operator mints")))).map((got) => ({ token: tokenOf(got), id: textOf(got, "token_id"), issued_at: textOf(got, "issued_at") })) as [Minted, Minted, Minted, Minted, Minted, Minted];
  const doomedChild = tokenOf(await check(child(doomed.token), "201", "a token mints a narrower one", has({ scope: "*", actions: ["read"], account_id: ACCOUNT })));
  const kept = await check(minting(`${ACCOUNT}-rotate`), "201", "the replacement of a rotation");
  const revoking = (token: string, body: unknown): Ask => asking("POST", "/v1/tokens/revoke", token, { body: text(body) });
  await check(revoking(T, { token_id: doomed.id.toUpperCase() }), "200", "revoke one token and its children, its id in capitals", (got) => (read(got, object({ revoked: int }), { revoked: 0 }).revoked >= 1 ? [] : ["it counts no revocation"]));
  await check(revoking(tokenOf(kept), { before: textOf(kept, "issued_at") }), "200", "revoke every family older than the replacement", has({ revoked_before: textOf(kept, "issued_at") }));
  const imports = await sent(asking("POST", `${inAccount}/import`, OPERATOR, { body: text({}) }));
  importing.on = imports.status === 400;
  step(`imports are ${importing.on ? "on" : "off"} on this deploy`);

  // ---- the ruleset: flags and fault rules, which share a version ----
  const flags = await check(asking("GET", "/v1/flags", OPERATOR), "200", "read the flags", (got) => headed("etag", `"${versionOf(got)}"`)(got));
  const putFlags = (version: number): Ask => asking("PUT", "/v1/flags", OPERATOR, { headers: { "if-match": `"${version}"` }, body: text({ flags: getOr(field(flags, "flags"), {}) }) });
  const written = await check(putFlags(versionOf(flags)), "200", "write the flags back as they are", has({ flags: getOr(field(flags, "flags"), {}) }));
  await check(putFlags(versionOf(written) + 1_000), "412 precondition_failed", "a version that is not current", says("If-Match"));
  const rule = (id: string, where: Readonly<Record<string, unknown>>, accounts: readonly string[]) => ({ id: `${run}-${id}`, fault: { t: "fatal" }, where: { side: "client", ...where }, target: { accounts, percentage: 100 }, expires_at: new Date(Date.now() + 600_000).toISOString(), note_code: "verification" });
  const putFaults = (version: number, faults: unknown): Ask => asking("PUT", "/v1/faults", OPERATOR, { headers: { "if-match": `"${version}"` }, body: text({ faults }) });
  // Several writers at once, of different rules and of the flags, for one version: at most one is written. The rest are
  // told the version is stale (412) or, when they were already being written, that another change stands (409).
  const race = async (left: number, seen: readonly string[]): Promise<readonly string[]> => {
    const version = versionOf(await sent(asking("GET", "/v1/faults", OPERATOR)));
    const rivals = Array.from({ length: 5 }, (_, n) => putFaults(version, [rule(`race-${left}-${n}`, { site: "entity" }, [NOBODY])]));
    // The first one sent is the likeliest to be overtaken: the two endpoints take turns.
    const asks = left % 2 === 0 ? [putFlags(version), ...rivals] : [...rivals, putFlags(version)];
    const answers = await Promise.all(asks.map(async (ask) => ({ ask, got: await sent(ask) })));
    const won = answers.filter(({ ask, got }) => ask.path === "/v1/faults" && got.status === 200).length;
    problem("PUT /v1/faults", "200", "one of several writers at once, at most", won <= 1 ? [] : [`${won} different writes of version ${version} were each answered 200`]);
    const lost = answers.filter(({ got }) => got.status === 409);
    lost.forEach(({ ask, got }) => judge({ ask, got, want: "409 conflict", why: "a write overtaken by another", facts: says("read them again") }));
    const all_seen = [...seen, ...lost.map(({ ask }) => ask.path)];
    return left <= 1 || (all_seen.includes("/v1/faults") && all_seen.includes("/v1/flags")) ? all_seen : race(left - 1, all_seen);
  };
  await race(80, []); // on loopback most rounds do not overlap
  const current = versionOf(await sent(asking("GET", "/v1/faults", OPERATOR)));
  const rules = [
    rule("entity", { site: "entity" }, [NOBODY]),
    rule("source", { site: "config.source" }, [NOBODY]),
    rule("list", { site: "list" }, [NOBODY]),
    rule("shard", { site: "shard.read" }, [NOBODY]),
    rule("replicas", { object: "FlagReplicaDO" }, [NOBODY]),
    rule("dark", { site: "config", message_kind: "revocations" }, DARK),
  ];
  await check(putFaults(current + 1_000, rules), "412 precondition_failed", "a version that is not current");
  await check(putFaults(current, rules), "200", "write the rules this run uses", (got) => (faultsHeld(got) === rules.length ? [] : [`it holds ${faultsHeld(got)} rules`]));
  await check(asking("GET", "/v1/faults", OPERATOR), "200", "read them back", (got) => (faultsHeld(got) === rules.length ? [] : [`it holds ${faultsHeld(got)} rules`]));
  const ruled = performance.now();

  // ---- accounts and overrides ----
  const creating = (body: unknown, key: string): Ask => asking("POST", "/v1/accounts", OPERATOR, { headers: idem(key), body: text(body) });
  const account = await check(creating({ name: "checkout" }, run), "201", "a new account", has({ name: "checkout" }));
  await check(creating({ name: "checkout" }, run), "200", "the same request again", has({ account_id: textOf(account, "account_id"), created_at: textOf(account, "created_at") }));
  await check(creating({ name: "other" }, run), "422 key_reused", "the same key, another body");
  await check(minting(textOf(account, "account_id"), { actions: ["read"], ttl_seconds: 60 }), "201", "mint for the account just made");
  await check(minting(`acct_${"a".repeat(26)}`), "404 not_found", "mint for an account that was never made", says("no such account"));
  const overrides = `${inAccount}/flags`;
  const putOverrides = (version: number, value: unknown): Ask => asking("PUT", overrides, OPERATOR, { headers: { "if-match": `"${version}"` }, body: text({ flags: value }) });
  const before = await check(asking("GET", overrides, OPERATOR), "200", "read an account's overrides");
  const chosen = { hedge_entity_reads: { account: true, namespaces: {}, issues: {} } };
  const set = await check(putOverrides(versionOf(before), chosen), "200", "set one", (got) => (got.text.includes('"account":true') ? [] : ["the override is not in the answer"]));
  await check(putOverrides(versionOf(set) + 1_000, {}), "412 precondition_failed", "a version that is not current");
  await check(putOverrides(versionOf(set), {}), "200", "clear it", has({ flags: {}, version: versionOf(set) + 1 }));

  // ---- a namespace, an issue and its comments ----
  const put = (path: string, token: string, key: string, body: Option<string>): Ask => asking("PUT", path, token, { headers: idem(key), body });
  const patch = (path: string, body: unknown, headers: Headers_ = {}): Ask => asking("PATCH", path, T, { headers, body: text(body) });
  await check(put(main, T, run, none), "201", "a new namespace", all(has({ name: run, state: "active", revision: 1, jurisdiction: NULL, location_hint: NULL }), headed("etag", '"1"')));
  await check(put(main, T, run, none), "200", "the same request again", has({ revision: 1 }));
  await check(put(main, T, `${run}-2`, none), "409 conflict", "it exists, under another key");
  await check(put(main, T, run, text({ location_hint: "enam" })), "422 key_reused", "the same key, another body");
  await check(put(`${main}-placed`, T, run, text({ location_hint: "weur" })), "201", "a namespace with a location hint", has({ location_hint: "weur" }));
  const ns = await check(asking("GET", main, T), "200", "read it");
  await check(asking("GET", main, T, { headers: { "if-none-match": header(ns, "etag") } }), "304", "it has not changed");
  // A shelf: one issue with one comment, then archived. In force everywhere after SPREAD_MS.
  const found = (got: Got): boolean => got.status !== 404;
  await sent(put(shelved, T, run, none));
  await until(put(`${shelved}/issues/old`, T, run, text({ title: "Old" })), found, 12, 1_000);
  await sent(asking("POST", `${shelved}/issues/old/comments`, T, { body: text({ body: "kept" }) }));
  await check(patch(shelved, { archived: true }, { "if-match": '"9"' }), "412 precondition_failed", "a revision that is not current");
  await check(patch(shelved, { archived: true }, { "if-match": '"1"', ...idem("shelve") }), "200", "archive a namespace", has({ state: "archived", revision: 2 }));
  await check(patch(shelved, { archived: true }, idem("shelve")), "200", "the same patch again", has({ revision: 2 }));
  await check(patch(shelved, { archived: false }, idem("shelve")), "422 key_reused", "the same key, another body");
  await check(patch(`${main}-never`, { archived: true }), "404 not_found", "no such namespace", says("no such namespace"));
  const spreading = performance.now();

  const fresh = { title: "Fix login", body: "It is broken. ✓", labels: ["bug", "p1"], assignee: "sam", creator: "ada" };
  await until(put(`${main}/issues/Spare`, T, run, text({ title: "Spare", creator: "spare" })), found, 12, 1_000);
  await check(put(`${main}/issues/Fix-Login`, T, run, text(fresh)), "201", "a new issue", all(has({ ...fresh, key: "Fix-Login", namespace: run, state: "open", comment_count: 0, revision: 1 }), headed("etag", '"1"')));
  await check(put(issue, T, run, text(fresh)), "200", "the same request again, in other letters", has({ key: "Fix-Login", revision: 1 }));
  await check(put(issue, T, run, text({ title: "Other" })), "422 key_reused", "the same key, another body");
  await check(put(issue, T, `${run}-2`, text(fresh)), "409 conflict", "it exists, under another key", says("GET it"));
  const post = (key: string, body: unknown): Ask => asking("POST", `${main}/issues`, T, { headers: idem(key), body: text(body) });
  const posted = await check(post("posted", { title: "Second", creator: "ada" }), "201", "a new issue under a generated key", (got) => (UUID.test(textOf(got, "key")) ? [] : ["its key is no UUID"]));
  await check(post("posted", { title: "Second", creator: "ada" }), "200", "the same request again", has({ key: textOf(posted, "key"), revision: 1 }));
  await check(post("posted", { title: "Third" }), "422 key_reused", "the same key, another body");
  await check(patch(issue, { title: "Fix the login", assignee: NULL }, { "if-match": '"1"', ...idem("p1") }), "200", "change it at the revision it has", all(has({ title: "Fix the login", assignee: NULL, revision: 2 }), headed("etag", '"2"')));
  await check(patch(issue, { title: "Stale" }, { "if-match": '"1"' }), "412 precondition_failed", "a revision that is not current");
  await check(patch(issue, { title: "Fix the login", assignee: NULL }, { "if-match": '"1"', ...idem("p1") }), "200", "the same patch again changes nothing", has({ revision: 2 }));
  await check(patch(issue, { title: "Other" }, idem("p1")), "422 key_reused", "the same key, another body");
  await check(patch(issue, { title: "Fix the login" }), "200", "a patch that changes nothing raises no revision", has({ revision: 2 }));
  await check(patch(issue, { state: "closed", labels: ["bug"] }, { "if-match": "*" }), "200", "close it, whatever it is now", has({ state: "closed", labels: ["bug"], revision: 3 }));
  const comments = `${issue}/comments`;
  const comment = (key: string, body: unknown): Ask => asking("POST", comments, T, { headers: idem(key), body: text(body) });
  await check(comment("c1", { body: "first", author: "linus" }), "201", "a comment", has({ seq: 1, body: "first", author: "linus" }));
  await check(comment("c1", { body: "first", author: "linus" }), "200", "the same request again", has({ seq: 1 }));
  await check(comment("c1", { body: "other" }), "422 key_reused", "the same key, another body");
  await check(comment("c2", { body: "second" }), "201", "another comment", has({ seq: 2 }));
  await check(comment("c3", { body: "third" }), "201", "another comment", has({ seq: 3 }));
  await check(patch(`${comments}/1`, { body: "first, edited" }), "200", "edit a comment", has({ seq: 1, body: "first, edited", author: "linus" }));
  await check(asking("DELETE", `${comments}/2`, T), "204", "remove a comment");
  await check(asking("DELETE", `${comments}/2`, T), "204", "remove it again");
  await check(comment("c2", { body: "second" }), "409 conflict", "add it again, once removed", says("nothing was added"));
  await check(patch(`${comments}/2`, { body: "x" }), "404 not_found", "edit a removed comment");
  await check(asking("GET", comments, T), "200", "read the comments", lists("seq", [1, 3]));
  problem(`GET ${ISSUE}/comments`, "200", "page through them", canonical(await walk(`${comments}?per_page=1`, T, "seq", 5)) === "[1,3]" ? [] : ["the pages do not add up to comments 1 and 3"]);
  const whole = await check(asking("GET", issue, T), "200", "read the issue", has({ comment_count: 2, title: "Fix the login", body: fresh.body, creator: "ada", revision: 7 }));
  await check(asking("GET", issue, T, { headers: { "if-none-match": header(whole, "etag") } }), "304", "it has not changed");
  await check(asking("GET", issue, T, { headers: { "if-none-match": '"1"' } }), "200", "it has changed since");
  const settledAt = performance.now();
  step("the namespace, its issues and comments are made");

  // ---- what every endpoint refuses in one way ----
  const authorized = (e: Endpoint): string => (e.by === "operator" ? OPERATOR : T);
  const from = (e: Endpoint, token: string, rest: Partial<Ask> = {}): Ask => asking(e.method, e.path, token, { ...rest, headers: { ...e.headers, ...rest.headers } });
  const lacking = new Map<string, string>();
  const kinds = [...new Set(ENDPOINTS.map((e) => e.lacks.join()))].filter((kind) => kind !== "");
  await Promise.all(kinds.map(async (kind) => lacking.set(kind, tokenOf(await check(child(T, { actions: kind.split(",") }), "201", "a token with fewer actions")))));
  const narrow = tokenOf(await check(child(T, { scope: `${run}/fix-login`, actions: ["read", "write"] }), "201", "a token for one issue"));
  const refusals: readonly Task[] = ENDPOINTS.flatMap((e): readonly Task[] => {
    const token = authorized(e);
    const headers = e.refuses.map((name): Task => () => check(from(e, token, { headers: { [name.toLowerCase()]: '"1"' } }), "400 invalid_request", `it takes no ${name}`, says(name)));
    const killing = e.path === "/v1/faults" && e.method === "DELETE";
    // An operator's import says it is off before it looks at anything but headers.
    const shut = isImport(e) && !importing.on;
    const broken: readonly (readonly [string, string | Uint8Array])[] = [["not JSON", '{"title":'], ["a list", "[]"], ["an unknown field", '{"colour":"red"}'], ["not UTF-8", Uint8Array.from([123, 34, 255, 254, 34, 58, 49, 125])]];
    return [
      () => check(from(e, ""), "401 invalid_token", "no token"),
      () => check(from(e, "garbage"), "401 invalid_token", "no token of this service"),
      ...(e.lacks.length === 0 ? [] : [() => check(from(e, e.by === "operator" ? T : getOr(option(lacking.get(e.lacks.join())), ""), { body: e.path === "/v1/tokens" && e.writes ? text({ scope: "*", actions: ["read"], ttl_seconds: 60 }) : none }), "403 forbidden", e.by === "operator" ? "an account's token" : "a token without the action", headed("www-authenticate", 'Bearer realm="issues", error="insufficient_scope"'))]),
      ...(e.by === "operator" || e.path === "/v1/tokens" ? [] : [() => check(from(e, OPERATOR), "403 forbidden", "an operator's token")]),
      () => check(from(e, token, { body: some("x".repeat(MIB + 1)) }), "413 payload_too_large", "a body of 1 MiB and a byte"),
      ...headers,
      ...(killing || shut ? [] : [() => check({ ...from(e, token, { body: e.writes ? text({}) : none }), path: `${e.path}?nonsense=1` }, "400 invalid_request", "an unknown parameter", says("nonsense"))]),
      ...(e.method === "GET" || (e.method === "DELETE" && !killing) ? [() => check(from(e, token, { body: some("{}") }), "400 invalid_request", "a body where none belongs")] : []),
      ...(e.writes && !shut ? broken.map(([why, body]): Task => () => check(from(e, token, { body: some(body) }), "400 invalid_request", `a body that is ${why}`)) : []),
    ];
  });
  // Methods and paths the service does not have.
  const patterns = [...new Set(table.map((one) => one.pattern))].map((pattern) => ({ pattern, allow: table.filter((one) => one.pattern === pattern).map((one) => one.method), path: getOr(map(head(ENDPOINTS.filter((e) => fits(pattern, e.path))), (e) => e.path), "") }));
  const routing: readonly Task[] = patterns.flatMap(({ allow, path }): readonly Task[] => [
    ...["HEAD", "OPTIONS", "GET", "POST", "PUT", "PATCH", "DELETE"].filter((method) => !allow.includes(method)).map((method): Task => () => check(asking(method, path, T), "405 method_not_allowed", `${method} is not taken`, headed("allow", allow.join(", ")))),
    () => check(asking("GET", `${path}/`, T), "404 not_found", "a trailing slash", says("no such endpoint")),
  ]);
  const badNames: readonly Task[] = ENDPOINTS.filter((e) => e.path.includes(run)).flatMap((e) => {
    const inName = ["bad:name", "n".repeat(65), "..%2f"].map((name) => e.path.replace(run, name));
    const inKey = e.path.includes("fix-login") ? ["bad:key", "k".repeat(129)].map((name) => e.path.replace("fix-login", name)) : [];
    return [...inName, ...inKey].map((path): Task => () => check({ ...from(e, authorized(e)), path }, "400 invalid_name", "a name outside the rule"));
  });
  const missing: readonly Task[] = [
    ...ENDPOINTS.filter((e) => e.path.includes(run) && !(e.method === "PUT" && e.path === main) && !(e.method === "PATCH" && e.path === main)).map((e): Task => () => check({ ...from(e, authorized(e), { body: e.writes ? text(e.path.includes("comments") ? { body: "x" } : { title: "x" }) : none }), path: e.path.replace(run, `${run}-never`) }, "404 not_found", "no such namespace", says("no such namespace"))),
    ...ENDPOINTS.filter((e) => e.path.includes("fix-login") && e.method !== "PUT").map((e): Task => () => check({ ...from(e, T, { body: e.writes ? text(e.path.includes("comments") ? { body: "x" } : { title: "x" }) : none }), path: e.path.replace("fix-login", "never") }, "404 not_found", "no such issue", says("no such issue"))),
    () => check(asking("DELETE", `${comments}/99`, T), "404 not_found", "a comment that was never there"),
    () => check(asking("GET", main, stranger.token), "404 not_found", "another account's namespace"),
    () => check(asking("GET", issue, stranger.token), "404 not_found", "another account's issue"),
    () => check(asking("GET", "/v2/tokens", T), "404 not_found", "no such version"),
    () => check(asking("GET", "/", ""), "404 not_found", "the root"),
  ];

  // ---- what each endpoint refuses of its own ----
  const bad = (ask: Ask, why: string, part: string): Task => () => check(ask, "400 invalid_request", why, says(part));
  const long = (n: number): string => "x".repeat(n);
  const mintBad = (more: Readonly<Record<string, unknown>>, part: string): Task => bad(asking("POST", "/v1/tokens", OPERATOR, { body: text({ account_id: ACCOUNT, scope: "*", actions: ["read"], ttl_seconds: 60, ...more }) }), `a mint with ${JSON.stringify(more).slice(0, 60)}`, part);
  const issueBad = (more: Readonly<Record<string, unknown>>, part: string): readonly Task[] => [bad(put(`${main}/issues/refused`, T, run, text({ title: "x", ...more })), `a create with ${JSON.stringify(more).slice(0, 60)}`, part), ...("creator" in more ? [] : [bad(patch(issue, more), `a change with ${JSON.stringify(more).slice(0, 60)}`, part)])];
  const query = (path: string, token: string, part: string): Task => bad(asking("GET", path, token), `the query ${path.slice(path.indexOf("?")).slice(0, 60)}`, part);
  const listQueries = (path: string): readonly Task[] => [["per_page=0", "per_page"], ["per_page=101", "per_page"], ["per_page=ten", "per_page"], ["state=done", "state"], ["sort=name", "sort"], ["direction=up", "direction"], ["since=yesterday", "since"], ["after=bogus", "after"], ["state=open&state=open", "state"], ["creator=", "creator"]].map(([q, part]) => query(`${path}?${String(q)}`, T, String(part)));
  const faultBad = (more: Readonly<Record<string, unknown>>, part: string): Task => bad(putFaults(999_999, [{ ...rule("bad", { site: "entity" }, [NOBODY]), ...more }]), `a rule with ${JSON.stringify(more).slice(0, 60)}`, part);
  const particular: readonly Task[] = [
    mintBad({ account_id: "nobody" }, "account_id"),
    bad(asking("POST", "/v1/tokens", OPERATOR, { body: text({ scope: "*", actions: ["read"], ttl_seconds: 60 }) }), "an operator's mint with no account", "account_id"),
    mintBad({ scope: "Upper" }, "scope"),
    mintBad({ scope: "a/b/c" }, "scope"),
    mintBad({ actions: [] }, "actions"),
    mintBad({ actions: ["delete"] }, "actions"),
    mintBad({ ttl_seconds: 0 }, "ttl_seconds"),
    mintBad({ ttl_seconds: 7_776_001 }, "ttl_seconds"),
    mintBad({ jurisdiction: "mars" }, "jurisdiction"),
    mintBad({ location_hint: "moon" }, "location_hint"),
    ...[{ token_id: "x" }, { before: "yesterday" }, { before: 5 }, { before: new Date(Date.now() + 3_600_000).toISOString() }, { token_id: doomed.id, before: "2026-01-01T00:00:00Z" }].map((body) => bad(revoking(T, body), `a revocation with ${Object.keys(body).join(" and ")}`, "before" in body ? "before" : "token_id")),
    bad(creating({ name: "bad name" }, run), "an account name with a space", "name"),
    bad(asking("POST", "/v1/accounts", OPERATOR, { body: text({ name: "x" }) }), "a create with no key", "Idempotency-Key"),
    bad(put(`${main}-x`, T, run, text({ jurisdiction: NULL })), "a null place", "jurisdiction"),
    bad(put(`${main}-x`, T, run, text({ location_hint: "moon" })), "no such place", "location_hint"),
    bad(asking("PUT", `${main}-x`, T), "a create with no key", "Idempotency-Key"),
    bad(asking("PUT", `${main}/issues/refused`, T, { body: text({ title: "x" }) }), "a create with no key", "Idempotency-Key"),
    bad(asking("POST", `${main}/issues`, T, { body: text({ title: "x" }) }), "a create with no key", "Idempotency-Key"),
    ...[put(issue, T, long(129), text({ title: "x" })), post(long(129), { title: "x" }), patch(issue, { title: "x" }, idem(long(129))), comment(long(129), { body: "x" }), patch(`${comments}/1`, { body: "x" }, idem(long(129))), asking("DELETE", `${comments}/1`, T, { headers: idem(long(129)) })].map((ask) => bad(ask, "a key of 129 characters", "Idempotency-Key")),
    bad(patch(main, {}), "nothing to change", "archived"),
    bad(patch(main, { archived: "yes" }), "a state that is not true or false", "archived"),
    bad(patch(main, { jurisdiction: "us" }), "moving stored data", "jurisdiction"),
    bad(patch(main, { archived: false }, { "if-match": "abc" }), "no revision", "If-Match"),
    bad(patch(issue, { title: "x" }, { "if-match": "abc" }), "no revision", "If-Match"),
    bad(patch(issue, {}), "nothing to change", "at least one"),
    bad(patch(issue, { state: "done" }), "no such state", "state"),
    ...([[{ title: " " }, "title"], [{ title: long(257) }, "title"], [{ title: "a\u0000b" }, ""], [{ body: long(65_537) }, "body"], [{ labels: Array.from({ length: 21 }, (_, n) => `l${n}`) }, "labels"], [{ labels: ["a", "a"] }, "labels"], [{ labels: [long(65)] }, "labels"], [{ assignee: "" }, "assignee"], [{ assignee: long(129) }, "assignee"], [{ creator: long(129) }, "creator"]] as const).flatMap(([more, part]) => issueBad(more, part)),
    bad(put(`${main}/issues/refused`, T, run, text({ body: "x" })), "no title", "title"),
    bad(put(`${main}/issues/refused`, T, run, some(`{"title":${"[".repeat(17)}${"]".repeat(17)}}`)), "17 levels deep", ""),
    ...([[{}, "body"], [{ body: "" }, "body"], [{ body: long(65_537) }, "body"], [{ body: "x", author: long(129) }, "author"]] as const).map(([body, part]) => bad(comment("refused", body), `a comment with ${JSON.stringify(body).slice(0, 40)}`, part)),
    bad(patch(`${comments}/1`, { body: "" }), "an empty comment", "body"),
    bad(patch(`${comments}/1`, { body: "x", author: "me" }), "changing the author", "author"),
    ...["0", "01", "-1", "1.0", "1e0"].flatMap((seq) => [bad(patch(`${comments}/${seq}`, { body: "x" }), `comment ${seq}`, "seq"), bad(asking("DELETE", `${comments}/${seq}`, T), `comment ${seq}`, "seq")]),
    ...listQueries(`${main}/issues`),
    ...listQueries("/v1/namespaces"),
    query(`${main}/issues?label=bug`, T, "label"),
    ...["per_page=0", "after=bogus"].flatMap((q) => ["/v1/export", "/v1/tokens"].map((path) => query(`${path}?${q}`, T, String(q.split("=")[0])))),
    query(`${comments}?per_page=0`, T, "per_page"),
    query(`${comments}?after=-1`, T, "after"),
    ...[["shard=-1", "shard"], ["shard=999", "shard"], ["limit=0", "limit"], ["limit=101", "limit"], ["after=bogus", "next_after"], ["jurisdiction=mars", "jurisdiction"]].map(([q, part]) => query(`${inAccount}/namespaces/${run}/audit?${String(q)}`, OPERATOR, String(part))),
    ...[asking("GET", "/v1/accounts/nobody/flags", OPERATOR), asking("GET", `/v1/accounts/nobody/namespaces/${run}/audit`, OPERATOR), { ...putOverrides(0, {}), path: "/v1/accounts/nobody/flags" }].map((ask) => bad(ask, "no account ID", "account ID")),
    bad(asking("PUT", "/v1/flags", OPERATOR, { body: text({ flags: {} }) }), "no version", "If-Match"),
    bad(asking("PUT", "/v1/faults", OPERATOR, { body: text({ faults: [] }) }), "no version", "If-Match"),
    bad(asking("PUT", overrides, OPERATOR, { body: text({ flags: {} }) }), "no version", "If-Match"),
    bad({ ...putFlags(999_999), body: text({ flags: { no_such_flag: { percentage: 1 } } }) }, "no such flag", "no_such_flag"),
    bad(putOverrides(999_999, { no_such_flag: { account: true } }), "no such flag", "no_such_flag"),
    bad(putFaults(999_999, {}), "rules that are no list", "faults"),
    bad(putFaults(999_999, [rule("twice", { site: "entity" }, [NOBODY]), rule("twice", { site: "entity" }, [NOBODY])]), "one id twice", "id"),
    bad(putFaults(999_999, Array.from({ length: 17 }, (_, n) => rule(`many-${n}`, { site: "entity" }, [NOBODY]))), "17 rules", "16"),
    faultBad({ target: { accounts: [`acct_${"a".repeat(26)}`], percentage: 100 } }, "internal-"),
    faultBad({ expires_at: new Date(Date.now() + 7_200_000).toISOString() }, "expires_at"),
    faultBad({ expires_at: "2026-01-01T00:00:00Z" }, "expires_at"),
    faultBad({ where: { side: "client" } }, "where"),
    // What a mint cannot give, and what a narrow token does not cover.
    () => check(child(narrow, { scope: `${run}/fix-login` }), "403 forbidden", "a mint without the mint action"),
    () => check(child(T, { ttl_seconds: 7_776_000 }), "403 forbidden", "a mint that outlives its parent"),
    () => check(child(T, { jurisdiction: "us" }), "403 forbidden", "a mint in another place"),
    () => check(child(T, { account_id: `${ACCOUNT}-other` }), "403 forbidden", "a mint for another account"),
    () => check(asking("GET", issue, narrow), "200", "one issue's token reads it"),
    () => check(asking("GET", `${main}/issues`, narrow), "403 forbidden", "one issue's token lists nothing"),
    () => check(asking("GET", spare, narrow), "403 forbidden", "one issue's token reads no other"),
    () => check(asking("GET", "/v1/export", narrow), "403 forbidden", "one issue's token exports nothing"),
    () => check({ ...put(issue, T, run, some(long(MIB + 1))), chunked: true }, "413 payload_too_large", "a body over 1 MiB, its length not declared"),
    async () => {
      const mine = await check(asking("GET", "/v1/tokens/self", T), "200", "what a token is", has({ account_id: ACCOUNT, scope: "*", parent: NULL, ancestors: [] }));
      await check(asking("GET", "/v1/tokens/self", narrow), "200", "what a token's child is", has({ scope: `${run}/fix-login`, parent: textOf(mine, "token_id"), ancestors: [textOf(mine, "token_id")] }));
    },
    // A chain of mints ends at eight generations. Each lives a little less long than its parent: one that asked for as
    // long would end after it, by the time the mints took, and a second of that is refused.
    async () => {
      const last = await Array.from({ length: 8 }).reduce<Promise<string>>(async (parent, _, n) => tokenOf(await check(child(await parent, { actions: ["read", "mint"], ttl_seconds: 600 - 30 * n }), "201", "a mint from a mint")), Promise.resolve(T));
      await check(child(last, { ttl_seconds: 60 }), "403 forbidden", "a ninth generation", says("8 generations"));
    },
  ];
  await together([...routing, ...badNames, ...missing, ...particular, ...refusals]);
  step("the refusals are asked for");

  // ---- a full account of revocations, filled by the first run and held for 90 days ----
  const revokeAny = (): Ask => revoking(full.token, { token_id: crypto.randomUUID() });
  const holding = await sent(revokeAny());
  const room = holding.status === 200 ? 1_000 - read(holding, object({ revoked: int }), { revoked: 1_000 }).revoked : 0;
  await together(Array.from({ length: room }, (): Task => () => until(revokeAny(), (got) => got.status !== 503, 3, 1_000)));
  await check(revokeAny(), "409 revocation_limit", `the 1,001st single revocation (${room} were added to get there)`, says("before"));

  // ---- lists, once the contract says they hold every write ----
  await pause(Math.max(0, LISTED_MS - (performance.now() - settledAt)));
  const [list, second] = [`${main}/issues`, textOf(posted, "key")];
  await Promise.all([
    check(asking("GET", list, T), "200", "the open issues, newest first", lists("key", [second, "Spare"])),
    check(asking("GET", `${list}?state=closed`, T), "200", "the closed ones", lists("key", ["Fix-Login"])),
    check(asking("GET", `${list}?state=all&labels=bug`, T), "200", "by label", lists("key", ["Fix-Login"])),
    check(asking("GET", `${list}?state=all&labels=p1`, T), "200", "by a label it no longer has", lists("key", [])),
    check(asking("GET", `${list}?state=all&assignee=sam`, T), "200", "by an assignee it no longer has", lists("key", [])),
    check(asking("GET", `${list}?state=all&creator=ada&direction=asc`, T), "200", "by creator, oldest first", lists("key", ["Fix-Login", second])),
    check(asking("GET", `${list}?state=all&sort=updated`, T), "200", "last changed first", lists("key", ["Fix-Login", second, "Spare"])),
    check(asking("GET", `${list}?since=2099-01-01T00:00:00Z`, T), "200", "none since", lists("key", [])),
    check(asking("GET", `${shelved}/issues`, T), "200", "the issues of an archived namespace", lists("key", ["old"])),
    walk(`${list}?state=all&per_page=1&direction=asc`, T, "key", 9).then((keys) => problem(`GET ${NS}/issues`, "200", "page through them", canonical(keys) === canonical(["Spare", "Fix-Login", second]) ? [] : [`the pages hold ${canonical(keys)}`])),
    check(asking("GET", "/v1/namespaces?per_page=3", T), "200", "the newest namespaces", lists("name", [`${run}-shelved`, `${run}-placed`, run])),
    check(asking("GET", "/v1/tokens?per_page=1", T), "200", "the account's tokens, a page at a time", (got) => (itemsOf(got).length === 1 && nextOf(got) !== "" ? [] : ["it is not one token and a next page"])).then((got) => check(asking("GET", nextOf(got), T), "200", "its next page", filled)),
    check(asking("GET", "/v1/export?per_page=2", T), "200", "the export", (got) => (nextOf(got) === "" ? ["it has no next page"] : [])).then((got) => check(asking("GET", nextOf(got), T), "200", "its next page")),
    check(asking("GET", `${inAccount}/namespaces/${run}/audit?shard=0&limit=100`, OPERATOR), "200", "the index agrees with the issues", all(has({ mismatches: [], unreachable: 0 }), (got) => (read(got, object({ checked: int, ok: int }), { checked: -1, ok: 0 }).checked === read(got, object({ checked: int, ok: int }), { checked: 0, ok: -1 }).ok ? [] : ["not every row is ok"]))),
  ]);
  await Promise.all([list, "/v1/namespaces?state=active"].map(async (path) => check(asking("GET", path, T, { headers: { "if-none-match": header(await check(asking("GET", path, T), "200", "a list and its ETag"), "etag") } }), "304", "the list has not changed")));
  step("the lists hold what was written");

  // ---- imports, where they are on ----
  const lived = { creator: "grace", created_at: "2026-12-05T18:00:00.000Z", updated_at: "2026-12-06T18:00:00.000Z", revision: 7 };
  const importStep = (body: Readonly<Record<string, unknown>>, import_id = `import-${run}`): Ask => asking("POST", `${inAccount}/import`, OPERATOR, { body: text({ import_id, ...body }) });
  const moved = `${run}-moved`;
  const imported = { step: "issue", namespace: moved, key: "One", title: "Imported", body: "", state: "open", labels: [], comment_count: 1, next_comment_seq: 3, ...lived };
  const importedComment = (key: string): Readonly<Record<string, unknown>> => ({ step: "comments", namespace: moved, key, comments: [{ seq: 2, author: "ada", body: "hello", created_at: lived.created_at, updated_at: lived.updated_at }] });
  const importsOn = async (): Promise<void> => {
    await check(importStep(imported), "409 conflict", "an issue before its namespace");
    await check(importStep({ step: "namespace", name: moved, ...lived }), "200", "the namespace", has({ step: "namespace", finished: false }));
    await check(importStep({ step: "namespace", name: moved, ...lived }), "200", "the same step again");
    await check(importStep({ step: "namespace", name: moved, ...lived }, "import-other"), "409 conflict", "another import");
    await check(importStep(importedComment("two")), "404 not_found", "comments of an issue that is not there", says("send the step before it"));
    await check(importStep(imported), "200", "an issue", has({ step: "issue" }));
    await check(importStep(importedComment("One")), "200", "its comments", has({ step: "comments" }));
    await check(importStep({ step: "finish", namespace: moved, state: "active" }), "200", "the end", has({ step: "finish", finished: true }));
    await check(importStep(imported), "409 conflict", "a step after the end");
    await together([bad(importStep({ step: "everything" }), "no such step", "step"), bad(importStep({ step: "namespace", name: moved, ...lived }, "short"), "a short import id", "import_id"), bad(importStep({ step: "namespace", name: moved, ...lived, revision: 0 }), "revision 0", "revision"), bad({ ...importStep(imported), path: "/v1/accounts/nobody/import" }, "no account ID", "account ID")]);
    await check(asking("GET", `/v1/namespaces/${moved}/issues/one`, T), "200", "the issue as it was", has({ title: "Imported", creator: "grace", created_at: lived.created_at }));
  };
  await (importing.on ? importsOn() : check(importStep({ step: "namespace", name: moved, ...lived }), "403 forbidden", "imports are off", says("imports are off")));

  // ---- what takes about 30 seconds to be in force ----
  await pause(Math.max(0, SPREAD_MS - (performance.now() - Math.max(spreading, ruled))));
  const onShelf = `${shelved}/issues/old`;
  const writes = (path: string): readonly Ask[] => [put(`${path}/issues/new`, T, run, text({ title: "x" })), asking("POST", `${path}/issues`, T, { headers: idem(run), body: text({ title: "x" }) }), patch(onShelf, { title: "x" }), asking("POST", `${onShelf}/comments`, T, { body: text({ body: "x" }) }), patch(`${onShelf}/comments/1`, { body: "x" }), asking("DELETE", `${onShelf}/comments/1`, T)];
  await together([
    ...ENDPOINTS.map((e): Task => () => check(from(e, brief.token), "401 token_expired", "a token that lived 2 seconds")),
    ...ENDPOINTS.flatMap((e) => [doomed.token, doomedChild].map((token): Task => () => check(from(e, token), "401 token_revoked", token === doomedChild ? "the child of a revoked token" : "a revoked token"))),
    ...writes(shelved).map((ask): Task => () => check(ask, "409 archived", "the namespace is archived")),
    () => check(put(onShelf, T, run, text({ title: "Old" })), "200", "a create that succeeded, sent again once archived"),
    () => check(asking("GET", onShelf, T), "200", "an archived namespace is still read"),
    () => check(asking("GET", "/v1/tokens/self", old.token), "401 token_revoked", "a token older than the rotation"),
    () => check(asking("GET", "/v1/tokens/self", tokenOf(kept)), "200", "the token it was rotated to"),
  ]);
  await check(patch(shelved, { archived: false }), "200", "un-archive it", has({ state: "active" }));
  step("the archive and the revocations are in force");

  // ---- 503: a real one from every endpoint that depends on something ----
  // The request is sent until its answer says the rule was attached to it: a server may not have read the rules yet.
  const bodies: Readonly<Record<string, unknown>> = {
    "POST /v1/tokens": { scope: "*", actions: ["read"], ttl_seconds: 60 },
    "POST /v1/tokens/revoke": { token_id: doomed.id },
    "PUT /v1/flags": { flags: getOr(field(flags, "flags"), {}) },
    "POST /v1/accounts": { name: "checkout" },
    "PUT /v1/accounts/{account}/flags": { flags: {} },
    "POST /v1/accounts/{account}/import": { step: "namespace", import_id: `import-${run}`, name: moved, ...lived },
    [`PATCH ${NS}`]: { archived: false },
    [`POST ${NS}/issues`]: { title: "Second", creator: "ada" },
    [`PUT ${ISSUE}`]: { title: "Spare", creator: "spare" },
    [`PATCH ${ISSUE}`]: { title: "Spare" },
    [`POST ${ISSUE}/comments`]: { body: "spare" },
    [`PATCH ${ISSUE}/comments/{seq}`]: { body: "spare" },
  };
  const keyed: Readonly<Record<string, string>> = { [`POST ${NS}/issues`]: "posted", [`POST ${ISSUE}/comments`]: "spare" };
  await together(
    ENDPOINTS.filter((e) => e.fault !== "" && (importing.on || !isImport(e))).map((e): Task => async () => {
      const name = endpointOf(e.method, e.path);
      const key = getOr(map(lookup(keyed, name), idem), {});
      // A list that was never asked for has no earlier copy to answer from.
      const path = `${e.path.replace("fix-login", "spare")}${e.fault === "list" ? `?per_page=${7 + Math.floor(Math.random() * 90)}&creator=${run}` : ""}`;
      const ask = { ...from(e, authorized(e), { headers: { ...key, "x-fault": `${run}-${e.fault}` }, body: map(lookup(bodies, name), (body) => JSON.stringify(body)) }), path };
      const got = await until(ask, (one) => header(one, "x-fault-armed") !== "", 20, 2_000);
      judge({ ask, got, want: "503 unavailable", why: `with the fault "${e.fault}"`, facts: headed("x-fault-armed", `${run}-${e.fault}`) });
    }),
  );
  // Whether a token is revoked cannot be told: each of these accounts is asked for once, so no server holds an earlier copy.
  const dark = await DARK.reduce<Promise<Option<Got>>>(async (soFar, account_id) => {
    const seen = await soFar;
    const answered = seen.t === "some" && seen.value.status === 503;
    return answered ? seen : some(await sent(asking("GET", "/v1/tokens/self", tokenOf(await sent(minting(account_id))))));
  }, Promise.resolve(none));
  judge({ ask: asking("GET", "/v1/tokens/self", T), got: getOr(dark, held), want: "503 unavailable", why: "its account's revocations cannot be read", facts: nothing });
  step("every dependency has failed once");

  // ---- 429: a customer's limits, on an account that has them ----
  // First both allowances are passed, with requests that cost nothing. Then every endpoint is asked until it refuses.
  // Not every request over the limit is refused, and none is promised to be: Cloudflare counts per machine and shares
  // the counts behind the answers (src/core/rate.ts, issue #36). How many got through is printed, and is no failure;
  // an endpoint that never refuses is one.
  const flood = (ask: Ask, count: number): Promise<readonly Got[]> => pooled({ items: Array.from({ length: count }, () => ask), at_once: 32, work: sent });
  await Promise.all([flood(asking("GET", "/v1/tokens/self", probe.token), 1_300), flood(revoking(probe.token, {}), 400)]);
  const passed = await pooled({
    items: ENDPOINTS.map((e) => from(e, probe.token)),
    at_once: AT_ONCE,
    work: async (ask) => {
      const tries = { count: 0 };
      const got = await until(ask, (one) => { tries.count += 1; return one.status === 429; }, 100, 100);
      judge({ ask, got, want: "429 rate_limited", why: `over the account's allowance, after ${tries.count - 1} let through`, facts: says("a minute") });
      return tries.count - 1;
    },
  });
  step(`over the limit, ${passed.reduce((sum, n) => sum + n, 0)} requests were let through before ${ENDPOINTS.length} endpoints had each refused one`);
  await check(asking("GET", "/v1/tokens/self", T), "200", "another account is not held back");
};
type Minted = Readonly<{ token: string; id: string; issued_at: string }>;

// ---- the end: the rules go, however the run went -----------------------------------------------------------
const cleared = async (): Promise<void> => {
  const kill = asking("DELETE", "/v1/faults", OPERATOR);
  const got = await until(kill, (one) => one.status === 200, 5, 1_000);
  judge({ ask: kill, got, want: "200", why: "the kill switch clears every rule", facts: has({ faults: [] }) });
  await check(asking("GET", "/v1/faults", OPERATOR), "200", "no rule is left", has({ faults: [] }));
};
process.once("SIGINT", () => void cleared().then(() => process.exit(1)));

const report = (): number => {
  const expected = EXPECTED();
  const failed = results.filter((r) => r.problems.length > 0);
  const seen = new Set(results.map((r) => `${r.endpoint} -> ${r.outcome}`));
  const unlisted = table.map((one) => `${one.method} ${shown(one.pattern)}`).filter((endpoint) => !Object.hasOwn(expected, endpoint));
  const unseen = Object.entries(expected).flatMap(([endpoint, outcomes]) => outcomes.map((outcome) => `${endpoint} -> ${outcome}`)).filter((one) => !seen.has(one));
  (given.all === true ? results : failed).forEach((r) => console.log(`${r.problems.length === 0 ? "ok  " : "FAIL"} ${r.outcome.padEnd(24)} ${r.endpoint}: ${r.why}${r.problems.length === 0 ? "" : `\n       ${r.problems.join("\n       ")}`}`));
  console.log("\nEvery endpoint, and how many checks of each answer passed (failed ones after a !)");
  Object.keys(expected).filter((endpoint) => !endpoint.startsWith("other methods")).forEach((endpoint) => {
    const mine = results.filter((r) => r.endpoint === endpoint);
    const outcomes = [...new Set(mine.map((r) => r.outcome))].toSorted();
    console.log(`  ${endpoint}\n    ${outcomes.map((outcome) => {
      const [passed, wrong] = [mine.filter((r) => r.outcome === outcome && r.problems.length === 0).length, mine.filter((r) => r.outcome === outcome && r.problems.length > 0).length];
      return `${outcome} x${passed}${wrong === 0 ? "" : ` !${wrong}`}`;
    }).join(" | ")}`);
  });
  const methods = results.filter((r) => r.endpoint.startsWith("other methods"));
  console.log(`  other methods, on ${new Set(methods.map((r) => r.endpoint)).size} paths\n    405 method_not_allowed x${methods.filter((r) => r.problems.length === 0).length}`);
  console.log("\nNot asked for:");
  UNREACHABLE().forEach(([what, why]) => console.log(`  ${what}: ${why}`));
  const raced = seen.has("PUT /v1/flags -> 409 conflict");
  console.log(`  (the race on PUT /v1/flags ${raced ? "did give its 409" : "did not give its 409 this time"})`);
  unlisted.forEach((endpoint) => console.log(`FAIL no answers are listed for ${endpoint}`));
  unseen.forEach((one) => console.log(`FAIL never asked for: ${one}`));
  const good = failed.length + unlisted.length + unseen.length === 0;
  console.log(`\n${good ? "PASS" : "FAILED"}: ${results.length - failed.length} of ${results.length} checks, ${table.length} endpoints, ${Object.values(expected).flat().length} endpoint answers; answered by build ${[...builds].join(", ")}`);
  return good ? 0 : 1;
};
const running = async (): Promise<number> => {
  await checkout().catch((e: unknown) => problem("no such path", "404 not_found", "the run itself", [`it stopped: ${e instanceof Error ? `${e.name}: ${e.message}` : "unknown"}`]));
  await cleared();
  return report();
};
const refusal = held.status === 200 ? `${faultsHeld(held)} fault rules are in force: this run writes its own over them. Look at GET /v1/faults, and clear them if they are nobody's` : `GET /v1/faults answered ${held.status === 0 ? "nothing" : held.status}: is ${base} up, and is MAGIC_TOKEN its operator token?`;
(ready ? [] : [`not started: ${refusal}`]).forEach((why) => console.log(why));
process.exitCode = ready ? await running() : 2;
agent.destroy();
