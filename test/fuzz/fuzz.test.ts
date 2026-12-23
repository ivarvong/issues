// Fuzz: a few thousand hostile requests through the gateway's fetch, in workerd, against real Durable Objects.
// The promise under test (README "Reliability"): a 500 is always a bug, and the service never answers one.
//
// For EVERY request:
//   - it finishes (no hang: each one races a timer);
//   - the status is one the README documents, never a 500, and never 5xx other than 503;
//   - at 400 and above the body is the documented JSON error shape, with a code documented for that status;
//   - below 400 the body is JSON (200, 201) or empty (204, 304);
//   - the service's telemetry does not say it stored something it cannot read, or asked itself something it cannot answer.
//
// Deterministic: shot number i is a pure function of (SEED, i) and the seeded world (`shotOf(world, i)`), and
// the shots are fired in order. A failure prints the seed, the shot number and the request.
// Six shots in ten are hostile; four are requests the service should accept, with values at the edge of what
// the README allows. Most carry a valid token, so both kinds get past authentication, into the handlers and the
// objects. Four tests: the shots one at a time, more of them twelve abreast, bodies that are streams, and a
// read-back of everything the run stored, after every object has been evicted.
//
// What this cannot see, because workerd does not have it: jurisdictions (an object addressed in one is
// unreachable here, and the service answers 503), and the storage limits of the real Durable Object SQLite.
//
// When it finds something: do not weaken the check. Shrink the request to the smallest one that still fails
// and add it to REGRESSIONS at the bottom, so it stays caught whatever the seed.
import { exports } from "cloudflare:workers";
import { evictAllDurableObjects } from "cloudflare:test";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { array, b64url, binaryOf, json, object, str } from "../../src/core/decode.ts";
import type { Option } from "../../src/core/option.ts";
import { andThen, getOr, isSome, lookup, map, match, none, option, some } from "../../src/core/option.ts";
import { accountId, get, header, idem, mint, narrow, send } from "../support/client.ts";
import { TEST_MAGIC_TOKEN, TEST_TOKEN_KEY } from "../support/fixtures.ts";

const SEED = 0x155e5;
const SHOTS = 4000;
// The service's own bounds are 5 s for a write and 10 s for a list. Past this a request counts as a hang.
const HANG_MS = 15_000;
const ORIGIN = "https://issues.test";

// ---- randomness --------------------------------------------------------------------------------------

type Rng = () => number;
const mulberry32 = (seed: number): Rng => {
  const state = { a: seed >>> 0 };
  return () => {
    state.a = (state.a + 0x6d2b79f5) >>> 0;
    const t = Math.imul(state.a ^ (state.a >>> 15), state.a | 1);
    const u = t ^ (t + Math.imul(t ^ (t >>> 7), t | 61));
    return ((u ^ (u >>> 14)) >>> 0) / 4_294_967_296;
  };
};
// Every shot has its own generator, so shot i does not depend on the shots before it.
const rngOf = (index: number): Rng => mulberry32(SEED ^ Math.imul(index + 1, 0x9e3779b1));
const below = (rng: Rng, n: number): number => Math.floor(rng() * n);
// xs is never empty where this is called: the index is always in range.
const pick = <T>(rng: Rng, xs: readonly T[]): T => xs[below(rng, xs.length)] as T;
const chance = (rng: Rng, p: number): boolean => rng() < p;
const range = (n: number): readonly number[] => [...Array(n).keys()];
type Weighted<T> = readonly (readonly [number, (rng: Rng) => T])[];
const weighted = <T>(rng: Rng, table: Weighted<T>): T => {
  const total = table.reduce((sum, [w]) => sum + w, 0);
  const at = rng() * total;
  const hit = table.reduce<Readonly<{ left: number; found: Option<(rng: Rng) => T> }>>(
    (state, [w, make]) => (state.found.t === "some" ? state : state.left < w ? { left: 0, found: some(make) } : { left: state.left - w, found: none }),
    { left: at, found: none },
  );
  // Rounding can leave `at` a hair past the end: the last row stands in.
  return getOr(hit.found, (table[table.length - 1] as Weighted<T>[number])[1])(rng);
};

// ---- a shot ------------------------------------------------------------------------------------------

type Bytes = Uint8Array<ArrayBuffer>;
// `note` says what the body is, in a few words: a 4 MB body is reported by its note, never printed.
type Payload = Readonly<{ note: string; data: Option<string | Bytes> }>;
type HeaderPair = readonly [string, string];
type Shot = Readonly<{ index: number; endpoint: string; notes: readonly string[]; method: string; path: string; headers: readonly HeaderPair[]; payload: Payload }>;

// Placeholders, filled in when the shot is fired. A shot stays a pure function of its number, and still uses
// what the run has produced so far: the service's own tokens, cursors and ETags, sent back where they do not belong.
const ACCOUNT = "@@account@@"; // the ID of the account the shots are fired into
const VICTIM = "@@victim-token@@"; // a token minted for this shot, in an account whose tokens may be revoked
const LOOT_TOKEN = "@@loot-token@@"; // a token an earlier shot minted (any account, any scope, maybe expired by now)
const LOOT_CURSOR = "@@loot-cursor@@"; // a cursor from the Link header of an earlier list, whatever its query
const LOOT_ETAG = "@@loot-etag@@"; // an ETag an earlier answer carried

const utf8 = new TextEncoder();
const sandwich = (before: string, middle: readonly number[], after: string): Bytes => Uint8Array.from([...utf8.encode(before), ...middle, ...utf8.encode(after)]);
const textBody = (note: string, data: string): Payload => ({ note, data: some(data) });
const byteBody = (note: string, data: Bytes): Payload => ({ note, data: some(data) });
const noPayload: Payload = { note: "no body", data: none };

// ---- hostile vocabulary ------------------------------------------------------------------------------

const NOW = Date.now(); // ms
const isoAt = (ms: number): string => JSON.stringify(new Date(ms).toISOString());
const MAX_TEXT = 65_536; // README "Limits": body and comment body, in characters
const quote = (s: string): string => JSON.stringify(s);
const nest = (open: string, close: string, depth: number): string => `${open.repeat(depth)}${close.repeat(depth)}`;
const nestObject = (depth: number): string => `${'{"a":'.repeat(depth)}1${"}".repeat(depth)}`;

// workerd does not implement jurisdictions ("Jurisdiction restrictions are not implemented in workerd"): an
// object addressed in one cannot be reached here, and the service answers 503. So a jurisdiction is sent only
// now and then (it is still a documented value), and everything stored by this run lives outside one.
const JURISDICTIONS = ["eu", "us", "fedramp"].map(quote);

// Path segments, as typed into a URL (the URL parser then does what it does to a real client's request).
const SEGMENTS: readonly string[] = [
  "", ".", "..", "%2e", "%2E%2E", ".%2e", "...", "a".repeat(300), "a".repeat(64), "a".repeat(65), "a".repeat(128), "a".repeat(129),
  "%00", "a%00b", "%2F", "a%2Fb", "%5C", "%ff", "%FF%FE", "%zz", "%", "%E0%80", "%ED%A0%80", "%C0%AF", "%25", "%2500",
  "é", "日本語", "😀", "\u202Eevil", "a\u0301", "\uFEFFa", "a b", "a%20b", "a+b", " ", "%09", "a;b", "a:b", "a@b", "a,b", "a=b", "a&b", "a$b", "a!b", "a'b", 'a"b', "a<b>", "a|b", "a\\b", "a~b", "a*b", "*",
  "__proto__", "constructor", "toString", "hasOwnProperty", "valueOf", "null", "undefined", "NaN", "true", "0", "-1", "-", "_", "a.", ".a", "A", "issues", "comments", "audit", "tokens", "revoke",
  "a?b", "a#b", "'; DROP TABLE issue;--", "${7*7}", "{{7*7}}", "../../etc/passwd", "..%2F..%2Fetc", "ns_a/0", "a#0", "fz/0",
];
// Comment seqs: the README refuses a sign, a leading zero, a fraction, an exponent and 0.
const SEQS: readonly string[] = [
  "0", "-1", "+1", "01", "1.0", "1e0", "1e3", "0x1", " 1", "1%20", "%31", "١", "１", "1,2", "1;2", "NaN", "Infinity", "null", "", "a", "1a", "-0",
  "9007199254740991", "9007199254740992", "9007199254740993", "18446744073709551616", "9223372036854775807", "9223372036854775808", "9".repeat(400), "4294967296", "2147483648",
];
const UNKNOWN_PATHS: readonly string[] = [
  "", "/", "//", "/v1", "/v1/", "/v2/namespaces", "/V1/namespaces", "/v1/Namespaces", "/v1/namespace", "/v1/tokens/", "/v1/tokens/revoke/", "/v1/tokens/revoke/x", "/v1/tokens/x", "/v1/issues", "/v1/namespaces/",
  "/v1//namespaces", "//v1/namespaces", "/v1/namespaces/fz/", "/v1/namespaces/fz/issues/", "/v1/namespaces/fz/issues/one/", "/v1/namespaces/fz/issues/one/comments/", "/v1/namespaces/fz/issues/one/comments/1/",
  "/v1/namespaces/fz/issues/one/comments/1/x", "/v1/namespaces/fz/issue/one", "/v1/namespaces/fz/audit", "/v1/namespaces/fz//issues/one", "/v1/namespaces//issues/one", "/v1/namespaces/fz/issues//comments",
  "/v1/./namespaces/fz", "/v1/namespaces/fz/../fz/issues/one", "/v1/namespaces/fz/issues/..", "/v1/namespaces/fz/issues/%2e%2e", "/v1/namespaces/fz/issues/one/..%2f..%2f..", "/v1\\namespaces\\fz", "/v1/namespaces/fz\\issues",
  "/list?pool=ns_aaaaaaaaaaaaaaaaaaaaaaaaaa&sort=created&direction=desc&per_page=1&max_age=0", "/config", "/favicon.ico", "/robots.txt", "/.env", "/.git/config", "/cdn-cgi/trace", "/v1/namespaces/fz;x=1", "/v1/namespaces/fz.json",
  `/${"a/".repeat(2000)}`, `/v1/namespaces/${"a".repeat(10_000)}`, "/v1/namespaces/fz/issues/one/comments/1/2/3/4/5/6/7/8", "/%", "/%00", "/%ff", "/\u0000", "/v1/namespaces/fz%2Fissues%2Fone", "/v1%2Fnamespaces",
];
const METHODS: readonly string[] = ["GET", "PUT", "POST", "PATCH", "DELETE", "HEAD", "OPTIONS", "TRACE", "CONNECT", "PROPFIND", "QUERY", "LINK", "get", "Patch", "FOO", "G E T", ""];

// Values for a field, as raw JSON text: text is how a number like 1e400 or a lone surrogate reaches the parser.
const BAD_VALUES: readonly string[] = [
  "null", "true", "false", "0", "-0", "1", "-1", "1.5", "1e400", "-1e400", "1e-400", "123456789012345678901234567890", "0.1e1", "1E2", "9007199254740993", "4294967296", "-9223372036854775809", "7776001", "0.0",
  '""', '" "', '"   "', '"\\t\\n"', '"\\u0000"', '"a\\u0000b"', '"\\ud800"', '"a\\udc00b"', '"\\udc00\\ud800"', '"\\ud83d\\ude00"', '"\\u202e"', '"\\ufeff"', '"\\ufffd"', '"*"', '"."', '".."', '"/"', '"a/b/c"', '"fz/"', '"/one"', '"FZ"', '"fz/One"', '"fz/*"',
  '"open"', '"closed"', '"all"', '"OPEN"', ...JURISDICTIONS, '"EU"', '"weur"', '"read"', '"null"', '"true"', '"1"', '"__proto__"', '"constructor"',
  "[]", "{}", "[1]", '[""]', "[null]", "[[]]", "[{}]", '["a","a"]', '["a",1]', '["read","read"]', '["read","write","admin","mint","root"]', '["READ"]', '{"a":1}', '{"t":"some","value":"x"}', '{"t":"none"}', '{"length":1,"0":"a"}', '{"__proto__":[]}',
  quote("a".repeat(64)), quote("a".repeat(65)), quote("a".repeat(128)), quote("a".repeat(129)), quote("a".repeat(256)), quote("a".repeat(257)), quote("😀".repeat(64)), quote("😀".repeat(65)), quote("😀".repeat(128)), quote("😀".repeat(129)),
  quote("😀".repeat(256)), quote("😀".repeat(257)), quote("e\u0301".repeat(128)), quote("\u00a0".repeat(8)), quote("\u3000"), quote("a".repeat(10_000)),
  JSON.stringify(range(20).map((i) => `l${i}`)), JSON.stringify(range(21).map((i) => `l${i}`)), JSON.stringify(["a".repeat(64)]), JSON.stringify(["a".repeat(65)]), JSON.stringify(["😀".repeat(64)]),
  nest("[", "]", 15), nest("[", "]", 16), nest("[", "]", 17), nestObject(15), nestObject(16), nestObject(17),
];
// Heavy values, built once. Each is named, so a report can say which one without printing it.
const HEAVY: readonly (readonly [string, string])[] = [
  ["twice the limit of 'a'", quote("a".repeat(2 * MAX_TEXT))],
  ["past the request bound of 'a'", quote("a".repeat(17 * MAX_TEXT))],
  [`${MAX_TEXT} x 'a'`, quote("a".repeat(MAX_TEXT))],
  [`${MAX_TEXT + 1} x 'a'`, quote("a".repeat(MAX_TEXT + 1))],
  [`${MAX_TEXT} x U+00E9 (2 bytes each)`, quote("é".repeat(MAX_TEXT))],
  [`${MAX_TEXT} x U+65E5 (3 bytes each)`, quote("日".repeat(MAX_TEXT))],
  [`${MAX_TEXT} x U+1F600 (4 bytes each)`, quote("😀".repeat(MAX_TEXT))],
  [`${MAX_TEXT + 1} x U+1F600`, quote("😀".repeat(MAX_TEXT + 1))],
  [`${MAX_TEXT} x '\\\\n' escapes`, `"${"\\n".repeat(MAX_TEXT)}"`],
  ["100,000 strings", JSON.stringify(range(100_000).map((i) => `l${i}`))],
  ["100,000 zeros", `[${"0,".repeat(99_999)}0]`],
  ["100,000 empty arrays", `[${"[],".repeat(99_999)}[]]`],
  ["object of 100,000 keys", `{${range(100_000).map((i) => `"k${i}":${i}`).join(",")}}`],
  ["arrays 1,000 deep", nest("[", "]", 1000)],
  ["arrays 10,000 deep", nest("[", "]", 10_000)],
  ["arrays 100,000 deep", nest("[", "]", 100_000)],
  ["objects 1,000 deep", nestObject(1000)],
  ["objects 10,000 deep", nestObject(10_000)],
  ["objects 100,000 deep", nestObject(100_000)],
  ["100,000 '[' and no ']'", "[".repeat(100_000)],
];

// ---- the documented surface ----------------------------------------------------------------------------

type BodyKind = "issue_create" | "issue_patch" | "comment" | "comment_edit" | "namespace_create" | "namespace_patch" | "mint" | "revoke" | "flags" | "overrides" | "account" | "import" | "none";
type QueryKind = "none" | "issue_list" | "namespace_list" | "comment_list" | "audit" | "place";
type Field = Readonly<{ key: string; required: boolean; good: readonly string[] }>;
const LOCATIONS = ["wnam", "enam", "sam", "weur", "eeur", "apac", "apac-ne", "apac-se", "oc", "afr", "me"].map(quote);
// Values the README allows, at the edge of what it allows: they are stored, indexed, listed and read back.
const EXTREME_TITLES = [quote("😀".repeat(256)), quote("e\u0301".repeat(128)), quote("\u202Eright to left\u202C"), quote("a\uFEFFb\u200Bc\u00AD"), quote("'; DROP TABLE issue;--"), quote('"quoted" \\ \u2028 \u2029 \u0001 \u007f'), quote("\uFFFD\uFFFE\uFFFF"), quote("\u{10FFFF}\u{1F469}\u200D\u{1F469}\u200D\u{1F467}"), quote("%00 %ff %E0%80 &amp; <script>"), quote("\t\r\n x")];
const EXTREME_PEOPLE = [quote("😀".repeat(128)), quote(" "), quote("\u0001"), quote("null"), quote("'; DROP TABLE row;--"), quote("a%00b"), quote("\uFFFD")];
const LABELS = ["[]", '["bug"]', '["bug","p1"]', '["P1","p1","😀"]', JSON.stringify(range(20).map((i) => `label-${i}`)), JSON.stringify(range(20).map((i) => `${"😀".repeat(63)}${String.fromCodePoint(0x1f600 + i)}`)), '[" ","  ","\\u0001","%","_","\'","\\"","null"]', '["bug","Bug","BUG","bug "]'];
const field = (key: string, required: boolean, good: readonly string[]): Field => ({ key, required, good });
const FIELDS: Readonly<Record<BodyKind, readonly Field[]>> = {
  issue_create: [
    field("title", true, ['"Fix login"', '"😀 unicode ✓"', quote("t".repeat(256)), '" padded "', ...EXTREME_TITLES]),
    field("body", false, ['""', '"It is broken."', quote("line\n".repeat(2000)), ...EXTREME_TITLES]),
    field("labels", false, LABELS),
    field("assignee", false, ['"sam"', "null", quote("s".repeat(128)), ...EXTREME_PEOPLE]),
    field("creator", false, ['"fuzzer"', quote("c".repeat(128)), ...EXTREME_PEOPLE]),
  ],
  issue_patch: [
    field("title", false, ['"Renamed"', '"Fix login"', ...EXTREME_TITLES]),
    field("body", false, ['""', '"Edited."', ...EXTREME_TITLES]),
    field("state", false, ['"open"', '"closed"']),
    field("labels", false, LABELS),
    field("assignee", false, ['"sam"', '"alex"', "null", ...EXTREME_PEOPLE]),
  ],
  comment: [field("body", true, ['"hello"', '"😀"', quote("c".repeat(5000)), ...EXTREME_TITLES]), field("author", false, ['"sam"', quote("a".repeat(128)), ...EXTREME_PEOPLE])],
  comment_edit: [field("body", true, ['"edited"', '"again"'])],
  namespace_create: [field("location_hint", false, LOCATIONS)],
  namespace_patch: [field("archived", false, ["true", "false"])],
  mint: [
    field("scope", true, ['"*"', '"fz"', '"fz/one"', '"nope"', '"fz-arch/one"']),
    field("actions", true, ['["read"]', '["read","write"]', '["read","write","admin","mint"]', '["mint"]']),
    field("ttl_seconds", true, ["60", "1", "7776000", "600"]),
    field("account_id", false, ['"internal-fuzz"', '"acct_aaaaaaaaaaaaaaaaaaaaaaaaaa"', '"brand-new"']),
    field("location_hint", false, LOCATIONS),
  ],
  revoke: [
    field("token_id", false, ['"0f8fad5b-d9cb-469f-a165-70867728950e"', '"0F8FAD5B-D9CB-469F-A165-70867728950E"', '"7c9e6679-7425-40de-944b-e07fc1f90ae7"', '"3d6f4e1a-0b7c-4f1e-9a55-1c2d3e4f5a6b"']),
    field("before", false, [isoAt(NOW), isoAt(0), isoAt(1), isoAt(NOW + 30_000), isoAt(NOW - 86_400_000)]),
  ],
  // The operator's feature-flag documents (docs/flags.md, not in the README: operators only).
  flags: [field("flags", true, ["{}", '{"index_await_put":{"percentage":0}}', '{"hedge_entity_reads":{"percentage":50,"salt":"s1"}}', '{"index_await_put":{"percentage":12.34},"hedge_entity_reads":{"percentage":100}}'])],
  overrides: [field("flags", true, ["{}", '{"index_await_put":{"account":false}}', '{"index_await_put":{"namespaces":{"fz":false},"issues":{"fz/one":true}}}', '{"hedge_entity_reads":{"account":false,"namespaces":{},"issues":{}}}'])],
  account: [field("name", true, ['"Fuzz"', '"brand-new"', quote("n".repeat(64))]), field("location_hint", false, LOCATIONS)],
  // A step of an operator's import (docs/production.md). The four steps share their fields' names, not their fields.
  import: [
    field("step", true, ['"namespace"', '"issue"', '"comments"', '"finish"']),
    field("import_id", true, ['"fuzz-import"', '"another-one"']),
    field("namespace", false, ['"fz"', '"imported"']),
    field("name", false, ['"imported"', '"Imported"']),
    field("key", false, ['"one"', '"Fix-Login"']),
    field("title", false, ['"Imported"', ...EXTREME_TITLES]),
    field("body", false, ['""', '"b"']),
    field("state", false, ['"open"', '"active"', '"archived"']),
    field("labels", false, LABELS),
    field("creator", false, ['"fuzzer"']),
    field("created_at", false, [isoAt(NOW - 86_400_000)]),
    field("updated_at", false, [isoAt(NOW - 3_600_000)]),
    field("revision", false, ["1", "7"]),
    field("comment_count", false, ["0", "2"]),
    field("next_comment_seq", false, ["1", "3"]),
    field("comments", false, ["[]", `[{"seq":1,"author":"sam","body":"c","created_at":${isoAt(0)},"updated_at":${isoAt(1)}}]`]),
  ],
  none: [],
};
// A route with no body of its own is still sent one now and then: the fields of an issue stand in.
const fieldsOf = (kind: BodyKind): readonly Field[] => (kind === "none" ? FIELDS.issue_create : FIELDS[kind]);

type Target = Readonly<{ namespace: string; key: string; seq: string }>;
type Endpoint = Readonly<{ name: string; method: string; path: (t: Target) => string; body: BodyKind; query: QueryKind; idempotency: "required" | "optional" | "refused"; weight: number }>;
const NS = (t: Target): string => `/v1/namespaces/${t.namespace}`;
const ISSUE = (t: Target): string => `${NS(t)}/issues/${t.key}`;
// The account an operator's request names: the fuzz's own account, or whatever the shot aims at.
const ACCOUNT_AT = (t: Target): string => `/v1/accounts/${t.namespace === "fz" ? ACCOUNT : t.namespace}`;
const ACCOUNT_FLAGS = (t: Target): string => `${ACCOUNT_AT(t)}/flags`;
const OPERATOR_ONLY = ["flags_get", "flags_put", "overrides_get", "overrides_put", "account_create", "account_import", "namespace_audit"];
// Every row of the README's endpoint table, and the operator-only endpoints of docs/flags.md and docs/production.md.
const ENDPOINTS: readonly Endpoint[] = [
  { name: "namespace_create", method: "PUT", path: NS, body: "namespace_create", query: "none", idempotency: "required", weight: 5 },
  { name: "namespace_get", method: "GET", path: NS, body: "none", query: "none", idempotency: "refused", weight: 4 },
  { name: "namespace_audit", method: "GET", path: (t) => `/v1/accounts/${ACCOUNT}/namespaces/${t.namespace}/audit`, body: "none", query: "audit", idempotency: "refused", weight: 5 },
  { name: "namespace_patch", method: "PATCH", path: NS, body: "namespace_patch", query: "none", idempotency: "optional", weight: 5 },
  { name: "namespace_list", method: "GET", path: () => "/v1/namespaces", body: "none", query: "namespace_list", idempotency: "refused", weight: 7 },
  { name: "issue_put", method: "PUT", path: ISSUE, body: "issue_create", query: "none", idempotency: "required", weight: 14 },
  { name: "issue_post", method: "POST", path: (t) => `${NS(t)}/issues`, body: "issue_create", query: "none", idempotency: "required", weight: 8 },
  { name: "issue_get", method: "GET", path: ISSUE, body: "none", query: "none", idempotency: "refused", weight: 6 },
  { name: "issue_patch", method: "PATCH", path: ISSUE, body: "issue_patch", query: "none", idempotency: "optional", weight: 14 },
  { name: "issue_list", method: "GET", path: (t) => `${NS(t)}/issues`, body: "none", query: "issue_list", idempotency: "refused", weight: 12 },
  { name: "comment_add", method: "POST", path: (t) => `${ISSUE(t)}/comments`, body: "comment", query: "none", idempotency: "optional", weight: 9 },
  { name: "comment_list", method: "GET", path: (t) => `${ISSUE(t)}/comments`, body: "none", query: "comment_list", idempotency: "refused", weight: 7 },
  { name: "comment_edit", method: "PATCH", path: (t) => `${ISSUE(t)}/comments/${t.seq}`, body: "comment_edit", query: "none", idempotency: "optional", weight: 7 },
  { name: "comment_remove", method: "DELETE", path: (t) => `${ISSUE(t)}/comments/${t.seq}`, body: "none", query: "none", idempotency: "optional", weight: 5 },
  { name: "token_mint", method: "POST", path: () => "/v1/tokens", body: "mint", query: "none", idempotency: "refused", weight: 8 },
  { name: "token_revoke", method: "POST", path: () => "/v1/tokens/revoke", body: "revoke", query: "none", idempotency: "refused", weight: 5 },
  { name: "flags_get", method: "GET", path: () => "/v1/flags", body: "none", query: "none", idempotency: "refused", weight: 1 },
  { name: "flags_put", method: "PUT", path: () => "/v1/flags", body: "flags", query: "none", idempotency: "refused", weight: 2 },
  { name: "overrides_get", method: "GET", path: ACCOUNT_FLAGS, body: "none", query: "place", idempotency: "refused", weight: 1 },
  { name: "overrides_put", method: "PUT", path: ACCOUNT_FLAGS, body: "overrides", query: "place", idempotency: "refused", weight: 2 },
  { name: "account_create", method: "POST", path: () => "/v1/accounts", body: "account", query: "none", idempotency: "required", weight: 2 },
  { name: "account_import", method: "POST", path: (t) => `${ACCOUNT_AT(t)}/import`, body: "import", query: "place", idempotency: "refused", weight: 4 },
];

// ---- the world the shots land in -----------------------------------------------------------------------

type Tokens = Readonly<{ full: string; reader: string; writer: string; issue: string; admin: string; minter: string; expired: string; other: string; placed: string; signed: readonly string[] }>;
type World = Readonly<{ account_id: string; tokens: Tokens; issue_cursor: string; namespace_cursor: string }>;

// ---- bodies --------------------------------------------------------------------------------------------

type Entry = readonly [string, string]; // a key and its value as raw JSON text
const objectText = (entries: readonly Entry[]): string => `{${entries.map(([k, v]) => `${quote(k)}:${v}`).join(",")}}`;
const withField = (entries: readonly Entry[], key: string, value: string): readonly Entry[] => [...entries.filter(([k]) => k !== key), [key, value]];
const required = (rng: Rng, kind: BodyKind): readonly Entry[] => fieldsOf(kind).filter((f) => f.required).map((f): Entry => [f.key, pick(rng, f.good)]);
// A body the endpoint accepts: the required fields and some of the others, and never none at all.
const valid = (rng: Rng, kind: BodyKind): readonly Entry[] => {
  const fields = fieldsOf(kind);
  const chosen = fields.filter((f) => f.required || chance(rng, kind === "revoke" ? 0.5 : 0.35));
  const first = pick(rng, fields);
  return (chosen.length > 0 ? chosen : [first]).map((f): Entry => [f.key, pick(rng, f.good)]);
};
const someField = (rng: Rng, kind: BodyKind): string => pick(rng, fieldsOf(kind)).key;

const NOT_JSON: readonly string[] = [
  "hello", "<xml/>", "title=x&body=y", "{", "}", "[", '{"title":', '{"title":"x"', '{"title":"x",}', '{"title":"x"}}', '[1,2', '"abc', "{'title':'x'}", "{title:\"x\"}", "NaN", "Infinity", "-Infinity", "undefined", "0x10", "01", "+1", ".5", "1.",
  '// comment\n{"title":"x"}', '/* c */{"title":"x"}', '{"title":"x"}{"title":"y"}', '{"title":"x"} trailing', '{"title":"x"}\n{"title":"y"}', '{"title":"x"}\u0000', '{"title":"\\x41"}', '{"title":"\\u12"}', '{"title":"\\"}', '{"title":"a\nb"}', '{"title":"a\tb"}',
  '{"title" "x"}', '{"title":"x" "body":"y"}', "{,}", "[,]", '{"":}', "nul", "tru", "--1", "1e", "1e+", '{"title":"x"}//', "\u00a0{}", "{}\u2028", "%7B%22title%22%3A%22x%22%7D", "eyJ0aXRsZSI6IngifQ==",
];
const TOP_LEVEL: readonly string[] = ["null", "true", "false", "0", "-0", "1", "1.5", "1e400", "-1e400", "1e-400", "123456789012345678901234567890", '""', '"title"', "[]", "{}", "[{}]", '[{"title":"x"}]', "[null]", '{"":""}', " {} ", "\n\t{}\r\n", '{"":{"":{"":{}}}}'];
const PROTO_KEYS: readonly string[] = ["__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty", "__defineGetter__", "then", "length", "t", "value", "", " ", "0", "title ", "Title", "TITLE", "tit\\u006ce", "\u0000", "😀"];

const bodyFor = (rng: Rng, kind: BodyKind): Payload =>
  weighted<Payload>(rng, [
    [36, (r) => textBody("valid body", objectText(valid(r, kind)))],
    [5, (r) => pick(r, [textBody("empty body", ""), textBody("one space", " "), textBody("a newline", "\n"), textBody("{}", "{}"), noPayload])],
    [7, (r) => ((t) => textBody(`not JSON: ${t.slice(0, 40)}`, t))(pick(r, NOT_JSON))],
    [5, (r) => ((t) => textBody(`top level ${t.slice(0, 40)}`, t))(pick(r, TOP_LEVEL))],
    // A valid body cut short, at a random byte.
    [4, (r) => ((t) => ((cut) => textBody(`valid body truncated at ${cut}`, t.slice(0, cut)))(below(r, t.length)))(objectText(valid(r, kind)))],
    // Deep and wide, bare and inside a documented field.
    [10, (r) => ((h, key) => chance(r, 0.4) ? textBody(`top level ${h[0]}`, h[1]) : textBody(`\`${key}\` = ${h[0]}`, objectText(withField(required(r, kind), key, h[1]))))(pick(r, HEAVY.slice(9)), someField(r, kind))],
    [7, (r) => ((h, key) => textBody(`\`${key}\` = ${h[0]}`, objectText(withField(required(r, kind), key, h[1]))))(pick(r, HEAVY.slice(0, 9)), someField(r, kind))],
    [3, (r) => ((depth) => textBody(`\`${someField(r, kind)}\` nested ${depth} deep`, objectText(withField(required(r, kind), someField(r, kind), chance(r, 0.5) ? nest("[", "]", depth) : nestObject(depth)))))(pick(r, [14, 15, 16, 17, 18, 1000]))],
    [14, (r) => ((key, bad) => textBody(`\`${key}\` = ${bad.slice(0, 48)}`, objectText(withField(required(r, kind), key, bad))))(someField(r, kind), pick(r, BAD_VALUES))],
    // Every field at once, each with a wrong value.
    [3, (r) => textBody("every field wrong", objectText(fieldsOf(kind).map((f): Entry => [f.key, pick(r, BAD_VALUES)])))],
    [3, () => textBody("every field null", objectText(fieldsOf(kind).map((f): Entry => [f.key, "null"])))],
    [4, (r) => ((key) => textBody(`duplicate key \`${key}\``, objectText([...valid(r, kind), [key, pick(r, BAD_VALUES)], [key, pick(r, [...BAD_VALUES, ...fieldsOf(kind).flatMap((f) => (f.key === key ? f.good : []))])]])))(someField(r, kind))],
    [5, (r) => ((key) => textBody(`extra key ${quote(key).slice(0, 24)}`, `{${[...valid(r, kind).map(([k, v]) => `${quote(k)}:${v}`), `"${key}":${pick(r, BAD_VALUES)}`].join(",")}}`))(pick(r, PROTO_KEYS))],
    [2, (r) => textBody("a key of 100,000 chars", objectText([...valid(r, kind), ["k".repeat(100_000), "1"]]))],
    [2, (r) => textBody("unknown fields", objectText([...valid(r, kind), ["colour", '"red"'], ["state", '"closed"'], ["revision", "99"], ["key", '"other"'], ["namespace", '"other"']]))],
    // Bytes that are not UTF-8, NUL, surrogates, byte order marks.
    [
      8,
      (r) =>
        ((key, rest) =>
          pick(r, [
            byteBody(`\`${key}\` holds bytes FF FE`, sandwich(`{${rest}"${key}":"a`, [0xff, 0xfe], 'b"}')),
            byteBody(`\`${key}\` holds overlong C0 80`, sandwich(`{${rest}"${key}":"a`, [0xc0, 0x80], 'b"}')),
            byteBody(`\`${key}\` holds a raw surrogate ED A0 80`, sandwich(`{${rest}"${key}":"a`, [0xed, 0xa0, 0x80], 'b"}')),
            byteBody(`\`${key}\` holds a cut-off sequence E6 97`, sandwich(`{${rest}"${key}":"a`, [0xe6, 0x97], '"}')),
            byteBody(`\`${key}\` holds a raw NUL byte`, sandwich(`{${rest}"${key}":"a`, [0x00], 'b"}')),
            byteBody(`\`${key}\` holds F4 90 80 80 (past U+10FFFF)`, sandwich(`{${rest}"${key}":"a`, [0xf4, 0x90, 0x80, 0x80], 'b"}')),
            byteBody("a key holds bytes FF", sandwich(`{${rest}"a`, [0xff], '":1}')),
            byteBody("valid body after a UTF-8 BOM", sandwich("", [0xef, 0xbb, 0xbf], objectText(valid(r, kind)))),
            byteBody("valid body after two BOMs", sandwich("", [0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf], objectText(valid(r, kind)))),
            byteBody("valid body as UTF-16LE with BOM", Uint8Array.from([0xff, 0xfe, ...Array.from(objectText(valid(r, kind)), (ch) => [ch.charCodeAt(0) % 256, Math.floor(ch.charCodeAt(0) / 256)]).flat()])),
            byteBody("gzip magic bytes", Uint8Array.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00])),
            byteBody("256 random bytes", Uint8Array.from({ length: 256 }, () => below(r, 256))),
            textBody(`\`${key}\` = "\\u0000"`, `{${rest}"${key}":"\\u0000"}`),
            textBody(`\`${key}\` = "a\\ud800b" (lone high surrogate)`, `{${rest}"${key}":"a\\ud800b"}`),
            textBody(`\`${key}\` = "\\udc00" (lone low surrogate)`, `{${rest}"${key}":"\\udc00"}`),
            textBody("a key is \\u0000", `{${rest}"\\u0000":1}`),
            textBody("a key is a lone surrogate", `{${rest}"\\ud800":1}`),
          ]))(someField(r, kind), valid(r, kind).filter(() => chance(r, 0.5)).map(([k, v]) => `${quote(k)}:${v},`).join("")),
    ],
  ]);

// ---- paths and queries ---------------------------------------------------------------------------------

const targetFor = (rng: Rng, index: number, endpoint: Endpoint): Target => ({
  namespace: weighted<string>(rng, [
    [endpoint.name === "namespace_create" ? 20 : 60, () => "fz"],
    [4, () => "FZ"],
    [8, () => "fz-arch"],
    [4, () => "nope"],
    [endpoint.name === "namespace_create" ? 40 : 3, () => `ns-${index % 40}`],
    [9, (r) => pick(r, SEGMENTS)],
  ]),
  key: weighted<string>(rng, [
    [42, () => "one"],
    [10, () => "two"],
    [5, () => "ONE"],
    [14, (r) => `k${below(r, 60)}`],
    [4, () => "nope"],
    [2, () => "k".repeat(128)],
    [11, (r) => pick(r, SEGMENTS)],
  ]),
  seq: weighted<string>(rng, [
    [40, () => "1"],
    [15, () => "2"],
    [8, (r) => String(3 + below(r, 6))],
    [5, () => "999"],
    [22, (r) => pick(r, SEQS)],
  ]),
});

const mangle = (rng: Rng, path: string): Readonly<{ note: string; path: string }> =>
  weighted<Readonly<{ note: string; path: string }>>(rng, [
    [5, () => ({ note: "trailing slash", path: `${path}/` })],
    [3, (r) => ((parts, at) => ({ note: "doubled slash", path: parts.map((p, i) => (i === at ? `/${p}` : p)).join("/") }))(path.split("/"), 1 + below(r, Math.max(1, path.split("/").length - 1)))],
    [2, () => ({ note: "upper-case path", path: path.toUpperCase() })],
    [2, () => ({ note: "extra segment", path: `${path}/extra` })],
    [2, () => ({ note: "dot segments", path: path.replace("/v1/", "/v1/./x/../") })],
    [2, () => ({ note: "an encoded slash", path: path.replace(/\/(?=[^/]*$)/, "%2F") })],
    [2, () => ({ note: "a backslash", path: path.replace(/\/(?=[^/]*$)/, "\\") })],
    [1, () => ({ note: "no leading slash", path: path.slice(1) })],
    [1, () => ({ note: "matrix parameter", path: `${path};x=1` })],
    [1, () => ({ note: "a fragment", path: `${path}#/v1/tokens` })],
    [1, () => ({ note: "version 2", path: path.replace("/v1/", "/v2/") })],
  ]);

const b64 = (s: string): string => b64url(binaryOf(utf8.encode(s)));
const RANDOM_B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const randomB64 = (rng: Rng, length: number): string => Array.from({ length }, () => RANDOM_B64.charAt(below(rng, 64))).join("");
// The position half of a cursor: base64url of JSON. The service expects [number, string].
const POSITIONS: readonly string[] = [
  "[0,\"\"]", "[1e308,\"x\"]", "[-1e308,\"x\"]", "[1e400,\"x\"]", "[9007199254740993,\"a\"]", "[-9223372036854775809,\"a\"]", "[1.5,\"a\"]", "[-0,\"a\"]", "[1,\"\\u0000\"]", "[1,\"a\\u0000b\"]", "[1,\"\\ud800\"]", "[1,\"😀\"]", "[\"a\",1]", "[1,\"a\",2]",
  "[1]", "[]", "{}", "null", "0", "\"x\"", "[null,null]", "[1,null]", "[true,\"a\"]", "[[1],\"a\"]", `[1,${quote("a".repeat(300))}]`, "[1,\"'; DROP TABLE row;--\"]", "[1,\"issue:8/fuzz/fz/one\"]", "[1796499505084,\"issue:8/fuzz/fz/one\"]",
  nest("[", "]", 100), "[1,\"a\"] ", "[1,\"a\"]x", "{\"0\":1,\"1\":\"a\",\"length\":2}",
];
const cursorFor = (rng: Rng, real: string): string =>
  weighted<string>(rng, [
    [3, () => real],
    [3, () => LOOT_CURSOR],
    [3, (r) => `${real.split(".").slice(0, 1).join("")}.${b64(pick(r, POSITIONS))}`],
    [2, (r) => `${real.split(".").slice(0, 1).join("")}.${randomB64(r, 1 + below(r, 80))}`],
    [2, (r) => `${randomB64(r, 8)}.${real.split(".").slice(1).join(".")}`],
    [2, (r) => randomB64(r, 1 + below(r, 120))],
    [1, (r) => b64(pick(r, POSITIONS))],
    [3, (r) => pick(r, ["", ".", "..", "a.b.c", `${real}.`, `.${real}`, `${real}${real}`, real.slice(0, -1), real.toUpperCase(), "%00", "====", "a".repeat(512), "a".repeat(513), `${real.split(".").slice(0, 1).join("")}.${"A".repeat(600)}`, "00000000.W10", "__proto__.W10"])],
  ]);

const PER_PAGE: readonly string[] = ["0", "1", "2", "30", "100", "101", "-1", "-0", "+1", "01", "1e2", "1.5", "", "abc", "99999999999999999999", "9007199254740993", " 1", "1 ", "0x10", "١", "NaN", "Infinity", "null", "1,2", "%31"];
const SINCE: readonly string[] = [
  "2026-12-05T18:00:00Z", "2020-01-01", "1970-01-01T00:00:00.000Z", "2099-01-01T00:00:00Z", "yesterday", "now", "0", "1", "-1", "1796499505084", "275760-09-13T00:00:00Z", "%2B275760-09-13T00:00:00.000Z", "%2B275760-09-13T00:00:00.001Z",
  "-271821-04-20T00:00:00Z", "-271821-04-19T23:59:59Z", "2026-13-45", "2026-02-30T00:00:00Z", "2026-12-05T18:00:00%2B99:99", "2026-12-05T18:00:00.123456789Z", "2026-12-05T18:00:00-00:00", "Dec%205%202026", "Sat,%2005%20Dec%202026%2018:00:00%20GMT",
  "12/05/2026", "2026", "0000-01-01T00:00:00Z", "-000000-01-01T00:00:00Z", "9".repeat(400), "", "T", "2026-12-05T25:00:00Z", "2026-12-05%2018:00", "1e3", "Infinity", "%00", "%ff", "٢٠٢٦-١٢-٠٥",
];
const TEXT_FILTERS: readonly string[] = ["sam", "bug", "fuzzer", "p1", "", "a".repeat(64), "a".repeat(65), "a".repeat(128), "a".repeat(129), "%F0%9F%98%80".repeat(64), "%F0%9F%98%80".repeat(129), "%00", "a%00b", "%ED%A0%80", "%ff", "%E0%80", "%", "%zz", "_", "%25", "*", "';--", "bug,p1", "bug%2Cp1", "a".repeat(10_000), "%20", "null", "__proto__"];
const ENUMS: readonly string[] = ["open", "closed", "all", "active", "archived", "created", "updated", "asc", "desc", "OPEN", "Open", " open", "open ", "", "any", "1", "null", "open,closed", "%00", "%ff", "__proto__", "constructor", "a".repeat(10_000)];
const WILD_QUERIES: readonly string[] = [
  "x=1", "label=bug", "page=2", "limit=10", "per_page=1&per_page=2", "state=open&state=open", "state=", "state", "=", "=x", "&&&", "&", "?", "%ff=1", "a=%ff", "%00=1", "a=%00", "a=%E0%80", "a=%zz", "%zz=1", "+=+", "a[]=1", "a[b]=1", "per_page[]=1",
  "__proto__=1", "__proto__[x]=1", "constructor=x", "toString=1", "hasOwnProperty=1", "valueOf=1", `q=${"a".repeat(10_000)}`, `${"k".repeat(10_000)}=1`, range(2000).map((i) => `p${i}=1`).join("&"), "token=x", "access_token=x",
  "authorization=Bearer%20x", "Per_Page=1", "PER_PAGE=1", "per%5Fpage=1", "per_page=1%26state=all", "after=", "after", "after=%00", "state=all;per_page=1", "\u00e9=1", "😀=😀", "a=\u0000",
];

type Param = readonly [string, readonly string[]];
const listParams = (states: readonly string[], cursor: string, rng: Rng): readonly Param[] => [
  ["state", [...states, ...ENUMS]],
  ["sort", ["created", "updated", ...ENUMS]],
  ["direction", ["asc", "desc", ...ENUMS]],
  ["per_page", PER_PAGE],
  ["since", SINCE],
  ["creator", TEXT_FILTERS],
  ["after", [cursor, cursorFor(rng, cursor), cursorFor(rng, cursor), cursorFor(rng, cursor)]],
];
const paramsFor = (rng: Rng, kind: QueryKind, world: World): readonly Param[] => {
  switch (kind) {
    case "none":
      return [];
    case "issue_list":
      return [...listParams(["open", "closed", "all"], world.issue_cursor, rng), ["labels", TEXT_FILTERS], ["assignee", TEXT_FILTERS]];
    case "namespace_list":
      return listParams(["active", "archived", "all"], world.namespace_cursor, rng);
    case "comment_list":
      return [["per_page", PER_PAGE], ["after", [...PER_PAGE, "5", "2", world.issue_cursor]]];
    case "audit":
      return [["shard", [...PER_PAGE, "7", "8"]], ["limit", [...PER_PAGE, "1000"]], ["after", [...POSITIONS.map(b64), cursorFor(rng, world.issue_cursor), "", "%00", "a".repeat(10_000)]]];
    case "place":
      return [["jurisdiction", ["eu", "us", "fedramp", ...ENUMS]], ["location_hint", ["weur", "wnam", "apac", ...ENUMS]]];
  }
};
const queryFor = (rng: Rng, kind: QueryKind, world: World): Readonly<{ note: string; query: string }> => {
  const known = paramsFor(rng, kind, world);
  const some_known = (r: Rng): string => known.filter(() => chance(r, 0.3)).map(([name, values]) => `${name}=${pick(r, values)}`).join("&");
  const wild = (r: Rng): string => pick(r, WILD_QUERIES);
  return weighted<Readonly<{ note: string; query: string }>>(rng, known.length === 0
    ? [
        [94, () => ({ note: "", query: "" })],
        [6, (r) => ({ note: "a query where none is taken", query: `?${chance(r, 0.5) ? wild(r) : some_known(r)}` })],
      ]
    : [
        [22, () => ({ note: "", query: "" })],
        // The real cursor with the query it came from, and with another one.
        [10, (r) => ({ note: "real cursor", query: `?per_page=${pick(r, ["1", "2", "100"])}&after=${pick(r, known.flatMap(([name, values]) => (name === "after" ? values.slice(0, 1) : [])))}` })],
        [8, (r) => ({ note: "real cursor, other query", query: `?sort=updated&state=${pick(r, ["all", "closed"])}&after=${pick(r, known.flatMap(([name, values]) => (name === "after" ? values.slice(0, 1) : [])))}` })],
        [12, (r) => ({ note: "crafted cursor", query: `?after=${pick(r, known.flatMap(([name, values]) => (name === "after" ? values.slice(1) : [])))}` })],
        [34, (r) => ({ note: "known parameters, hostile values", query: `?${some_known(r)}` })],
        [14, (r) => ({ note: "unknown or malformed parameters", query: `?${[some_known(r), wild(r)].filter((part) => part !== "").join("&")}` })],
      ]);
};

// ---- headers -------------------------------------------------------------------------------------------

const forged = (rng: Rng, world: World): string => {
  const real = world.tokens.full.split(".");
  const part = (i: number): string => getOr(option(real[i]), "");
  const claims = pick(rng, [
    '{"token_id":"x","ancestors":[],"account_id":"internal-fuzz","jurisdiction":"","location_hint":"","scope":"*","actions":["read","write","admin","mint"],"issued_at":1,"root_issued_at":1,"expires_at":99}',
    `{"token_id":"x","ancestors":[],"account_id":"internal-fuzz","jurisdiction":"","location_hint":"","scope":"*","actions":["read","write","admin","mint"],"issued_at":${NOW},"root_issued_at":${NOW},"expires_at":${NOW + 600_000}}`,
    `{"token_id":"x","ancestors":[],"account_id":"internal-fuzz","scope":"*","actions":["admin"],"issued_at":${NOW},"root_issued_at":${NOW},"expires_at":${NOW + 600_000}}`,
    `{"token_id":1,"ancestors":"none","account_id":["fuzz"],"scope":{},"actions":"all","issued_at":"now","expires_at":null}`,
    `{"token_id":"x","ancestors":${JSON.stringify(Array.from({ length: 100_000 }, () => "a"))},"account_id":"internal-fuzz","scope":"*","actions":["read"],"issued_at":${NOW},"root_issued_at":${NOW},"expires_at":${NOW + 600_000}}`,
    `{"token_id":"x","ancestors":[],"account_id":"internal-fuzz","scope":"*","actions":${JSON.stringify(Array.from({ length: 100_000 }, () => "read"))},"issued_at":${NOW},"root_issued_at":${NOW},"expires_at":${NOW + 600_000}}`,
    `{"token_id":"x","ancestors":[],"account_id":"internal-fuzz","scope":"*","actions":["read"],"issued_at":-1e400,"root_issued_at":-1e400,"expires_at":1e400}`,
    `{"token_id":"x","ancestors":[],"account_id":"__proto__","scope":"constructor","actions":["read"],"issued_at":${NOW},"root_issued_at":${NOW},"expires_at":${NOW + 600_000}}`,
    `{"__proto__":{"account_id":"internal-fuzz"},"constructor":{"prototype":{"account_id":"internal-fuzz"}}}`,
    nest("[", "]", 100_000), nestObject(100_000), nest("[", "]", 17), "[]", "{}", "null", "true", "0", "1e400", '"fuzz"', "", "{", "not json", quote("a".repeat(100_000)),
  ]);
  const body = pick(rng, [b64(claims), b64(claims), b64(claims), part(2), "!!!", "", "====", `${b64(claims)}=`, b64("\u00ff\u00fe"), randomB64(rng, 200)]);
  const mac = pick(rng, [randomB64(rng, 43), randomB64(rng, 43), part(3), "", "!!!", randomB64(rng, 10_000), randomB64(rng, 1), "AAAA", `${part(3)}A`, part(3).slice(0, -1), part(3).toLowerCase()]);
  const kid = pick(rng, ["k1", "k1", "k1", "k2", "", "k".repeat(32), "k".repeat(33), "constructor", "__proto__", "k-1", "K1", "k1 "]);
  const prefix = pick(rng, ["iss_v6", "iss_v6", "iss_v6", "iss_v5", "ISS_V6", "", "iss_v7"]);
  return pick(rng, [`${prefix}.${kid}.${body}.${mac}`, `${prefix}.${kid}.${body}.${mac}`, `${prefix}.${kid}.${body}.${mac}`, `${prefix}.${kid}.${body}`, `${prefix}.${kid}.${body}.${mac}.${mac}`, `${prefix}.${kid}..${mac}`, `${prefix}..${body}.${mac}`]);
};

type Auth = Readonly<{ note: string; headers: readonly HeaderPair[] }>;
const bearer = (note: string, token: string): Auth => ({ note, headers: [["authorization", `Bearer ${token}`]] });
const authFor = (rng: Rng, world: World, endpoint: Endpoint): Auth => {
  const t = world.tokens;
  // Revoking with the main account's token would end the run at the auth wall: revocations use a token of
  // their own account, minted for the shot.
  const main = endpoint.name === "token_revoke" ? bearer("victim account token", VICTIM) : bearer("account token", t.full);
  return weighted<Auth>(rng, [
    [70, () => main],
    [5, () => (endpoint.name === "token_revoke" ? main : bearer("token scoped to namespace fz", t.writer))],
    [4, () => (endpoint.name === "token_revoke" ? main : bearer("token scoped to issue fz/one", t.issue))],
    [2, () => bearer("read-only token", t.reader)],
    [2, () => (endpoint.name === "token_revoke" ? main : bearer("admin-only token", t.admin))],
    [1, () => bearer("mint-only token", t.minter)],
    [1, () => bearer("expired token", t.expired)],
    [2, () => bearer("another account's token", t.other)],
    [5, () => (endpoint.name === "token_revoke" ? main : bearer("a token minted earlier in the run", LOOT_TOKEN))],
    [4, () => (endpoint.name === "token_revoke" ? main : bearer("token of an account with a location hint", t.placed))],
    [2, (r) => (endpoint.name === "token_revoke" ? main : bearer("validly signed token with unusual claims", pick(r, t.signed)))],
    [endpoint.name === "token_mint" ? 14 : OPERATOR_ONLY.includes(endpoint.name) ? 120 : 2, () => bearer("operator token", TEST_MAGIC_TOKEN)],
    [4, (r) => bearer("forged token", forged(r, world))],
    [
      6,
      (r) =>
        pick<Auth>(r, [
          { note: "no Authorization", headers: [] },
          { note: "Authorization: Bearer", headers: [["authorization", "Bearer"]] },
          { note: "Authorization: Bearer and a space", headers: [["authorization", "Bearer "]] },
          { note: "Authorization empty", headers: [["authorization", ""]] },
          { note: "Basic scheme", headers: [["authorization", "Basic dXNlcjpwYXNz"]] },
          { note: "token with no scheme", headers: [["authorization", t.full]] },
          { note: "lower-case scheme", headers: [["authorization", `bearer ${t.full}`]] },
          { note: "padded token", headers: [["authorization", `BEARER    ${t.full}   `]] },
          { note: "Bearer and a tab", headers: [["authorization", `Bearer\t${t.full}`]] },
          { note: "two Authorization headers", headers: [["authorization", `Bearer ${t.full}`], ["authorization", `Bearer ${t.full}`]] },
          { note: "two tokens in one header", headers: [["authorization", `Bearer ${t.full}, Bearer ${t.reader}`]] },
          { note: "token with a byte changed", headers: [["authorization", `Bearer ${t.full.slice(0, -2)}xx`]] },
          { note: "token cut short", headers: [["authorization", `Bearer ${t.full.slice(0, Math.floor(t.full.length / 2))}`]] },
          { note: "token with a fifth part", headers: [["authorization", `Bearer ${t.full}.x`]] },
          { note: "token of 100,000 chars", headers: [["authorization", `Bearer ${"a".repeat(100_000)}`]] },
          { note: "token of 1,000,000 dots", headers: [["authorization", `Bearer ${".".repeat(1_000_000)}`]] },
          { note: "non-ASCII token", headers: [["authorization", "Bearer ключ-😀"]] },
          { note: "latin-1 token", headers: [["authorization", "Bearer caf\u00e9"]] },
          { note: "token in a query-style header", headers: [["x-authorization", `Bearer ${t.full}`]] },
          { note: "magic token, wrong case", headers: [["authorization", `Bearer ${TEST_MAGIC_TOKEN.toUpperCase()}`]] },
          { note: "Bearer null", headers: [["authorization", "Bearer null"]] },
        ]),
    ],
  ]);
};

const ETAGS: readonly string[] = [
  LOOT_ETAG, LOOT_ETAG, LOOT_ETAG, `W/${LOOT_ETAG}`, `${LOOT_ETAG}, ${LOOT_ETAG}`,
  '"1"', '"2"', 'W/"1"', "1", "*", '"*"', "", " ", '"', '""', 'W/', 'W/""', '"1', '1"', '"1", "2"', '"1","2","3"', ",".repeat(5000), '"1",'.repeat(2000), '"'.repeat(9999), "a".repeat(100_000), "-1", "+1", "1.0", "1e0", "0x1", "0", "01", '"0"',
  "99999999999999999999999999", "9007199254740993", '"9007199254740991"', "١", "１", '"abc"', "null", "W/W/\"1\"", 'w/"1"', '"1" ', "\t\"1\"", '"00000000.00000000"', '"deadbeef.deadbeef"', "é", "😀", '"1"\u0000',
];
const IDEMPOTENCY: readonly string[] = ["", " ", "k".repeat(127), "😀".repeat(32), "a".repeat(128), "a".repeat(129), "a".repeat(100_000), "ключ", "キー", "😀", "caf\u00e9", "a b", "a\tb", "seed-one", "seed-comment", "k,k", "__proto__", "constructor", "null", "%00", "a\u0000b", "'; DROP TABLE op;--", "0", "😀".repeat(64)];

const extrasFor = ({ rng, index, world, endpoint }: Readonly<{ rng: Rng; index: number; world: World; endpoint: Endpoint }>): readonly Auth[] => {
  const idempotency = endpoint.idempotency === "required" ? 0.93 : endpoint.idempotency === "optional" ? 0.5 : 0.03;
  const patch = endpoint.name === "issue_patch" || endpoint.name === "namespace_patch";
  const maybe = (p: number, make: (r: Rng) => Auth): readonly Auth[] => (chance(rng, p) ? [make(rng)] : []);
  return [
    ...maybe(idempotency, (r) =>
      weighted<Auth>(r, [
        [60, () => ({ note: "", headers: [["idempotency-key", `shot-${index}`]] })],
        [20, (q) => ((key) => ({ note: `replayed Idempotency-Key ${key}`, headers: [["idempotency-key", key]] }))(pick(q, ["seed-one", "seed-comment", "replay-1", "replay-2", "replay-3"]))],
        [20, (q) => ((key) => ({ note: `Idempotency-Key ${quote(key).slice(0, 24)} (${key.length} chars)`, headers: [["idempotency-key", key]] }))(pick(q, IDEMPOTENCY))],
      ]),
    ),
    ...maybe(patch ? 0.45 : 0.03, (r) => ((value) => ({ note: `If-Match ${quote(value).slice(0, 24)} (${value.length} chars)`, headers: [["if-match", value]] }))(pick(r, ETAGS))),
    ...maybe(endpoint.method === "GET" ? 0.25 : 0.03, (r) => ((value) => ({ note: `If-None-Match ${quote(value).slice(0, 24)} (${value.length} chars)`, headers: [["if-none-match", value]] }))(pick(r, ETAGS))),
    ...maybe(0.07, (r) => ((value) => ({ note: `Content-Length: ${value}`, headers: [["content-length", value]] }))(pick(r, ["0", "1", "5", "-1", "abc", "99999999999", "16777216", "16777217", "1e3", "", "0, 0", "+0", "0x0", " 0"]))),
    ...maybe(0.08, (r) => ((value) => ({ note: `Content-Type: ${value}`, headers: [["content-type", value]] }))(pick(r, ["text/plain", "application/x-www-form-urlencoded", "application/json; charset=utf-16", "application/json;charset=latin1", "multipart/form-data; boundary=x", "", "a".repeat(10_000), "application/merge-patch+json", "*/*"]))),
    ...maybe(0.04, (r) => ((pair) => ({ note: `${pair[0]}: ${pair[1].slice(0, 24)}`, headers: [pair] }))(pick<HeaderPair>(r, [["content-encoding", "gzip"], ["content-encoding", "br"], ["transfer-encoding", "chunked"], ["x-http-method-override", "DELETE"], ["x-touched", "[]"], ["x-indexed", "true"], ["cf-connecting-ip", "::1"], ["x-forwarded-for", "a".repeat(10_000)], ["accept", "text/html"], ["accept-encoding", "gzip"], ["range", "bytes=0-1"], ["expect", "100-continue"], ["upgrade", "websocket"], ["cookie", `token=${world.tokens.full}`], ["host", "evil.example"], ["cf-worker", "x"], ["x-fuzz", "a\u0000b"], ["x-fuzz", "line\r\nx-injected: 1"]]))),
    ...maybe(0.01, () => ({ note: "500 extra headers", headers: range(500).map((i): HeaderPair => [`x-fuzz-${i}`, "a".repeat(100)]) })),
  ];
};

// ---- one shot from its number ----------------------------------------------------------------------------

// ---- calm shots --------------------------------------------------------------------------------------------
// Four shots in ten are requests the service should ACCEPT, with values at the edge of what the README allows:
// a hostile body is refused by the handler before anything is stored, so these are the shots that put odd
// text, long keys and old cursors into the objects, their SQLite tables and the index.
const CALM_QUERIES: Readonly<Record<QueryKind, readonly string[]>> = {
  none: [""],
  issue_list: [
    "", "?state=all", "?state=closed&sort=updated&direction=asc", "?per_page=1", "?per_page=100&state=all&sort=updated", "?labels=bug", "?labels=p1&sort=updated", "?labels=%F0%9F%98%80", "?labels=%25&state=all", "?labels=_",
    "?assignee=sam&state=all", `?assignee=${"%F0%9F%98%80".repeat(128)}`, "?assignee=%20", "?creator=fuzzer", "?creator=%27%3B%20DROP%20TABLE%20row%3B--", "?since=1970-01-01T00:00:00Z", "?since=2099-01-01T00:00:00.123456789%2B14:00",
    "?since=0000-01-01T00:00:00Z&state=all", "?since=9999-12-31T23:59:59Z", "?state=all&direction=asc&per_page=2", "?labels=bug&assignee=sam&creator=x&since=2026-01-01T00:00:00Z&sort=updated&direction=asc&state=closed&per_page=3",
  ],
  namespace_list: ["", "?state=archived", "?state=active&sort=updated&direction=asc", "?per_page=1", "?per_page=100", "?creator=fuzzer", "?since=1970-01-01T00:00:00Z", "?state=all&direction=asc&per_page=2"],
  comment_list: ["", "?per_page=1", "?per_page=100", "?after=0", "?after=1&per_page=1", "?after=9007199254740991", "?after=99999999999999999999"],
  audit: ["", "?shard=0", "?shard=1", "?shard=0&limit=1", "?limit=100", `?after=${b64('[0,""]')}`, `?shard=1&after=${b64('[1e308,"x"]')}`],
  place: ["", "?location_hint=weur"],
};
const calmShot = (world: World, index: number, rng: Rng): Shot => {
  const endpoint = weighted<Endpoint>(rng, ENDPOINTS.map((e): Weighted<Endpoint>[number] => [e.weight, () => e]));
  const creating = endpoint.name === "namespace_create";
  const target: Target = {
    namespace: weighted<string>(rng, [[creating ? 20 : 70, () => "fz"], [5, () => "FZ"], [creating ? 15 : 15, () => "fz-arch"], [creating ? 60 : 10, () => `ns-${index % 40}`]]),
    key: weighted<string>(rng, [[35, () => "one"], [10, () => "two"], [5, () => "three"], [5, () => "ONE"], [35, (r) => `k${below(r, 60)}`], [5, (r) => `K${below(r, 60)}`], [3, () => "k".repeat(128)], [2, () => "a.b_c-D"]]),
    seq: weighted<string>(rng, [[40, () => "1"], [20, () => "2"], [25, (r) => String(3 + below(r, 8))], [10, () => "999"], [5, () => "9007199254740991"]]),
  };
  const cursor = endpoint.query === "issue_list" ? world.issue_cursor : endpoint.query === "namespace_list" ? world.namespace_cursor : "";
  const query = cursor !== "" && chance(rng, 0.3) ? `${pick(rng, ["?per_page=1", "?per_page=2", "?per_page=100", "?state=all&per_page=1", "?sort=updated&direction=asc&state=all&per_page=2", "?labels=bug&per_page=1"])}&after=${pick(rng, [cursor, LOOT_CURSOR, LOOT_CURSOR])}` : pick(rng, CALM_QUERIES[endpoint.query]);
  const t = world.tokens;
  const operator = OPERATOR_ONLY.includes(endpoint.name);
  const token = endpoint.name === "token_revoke" ? VICTIM : (endpoint.name === "token_mint" && chance(rng, 0.4)) || (operator && chance(rng, 0.9)) ? TEST_MAGIC_TOKEN : weighted<string>(rng, [[77, () => t.full], [5, () => t.writer], [5, () => t.issue], [5, () => t.placed], [8, () => LOOT_TOKEN]]);
  const keyed = endpoint.idempotency === "required" || (endpoint.idempotency === "optional" && chance(rng, 0.6));
  const key = weighted<string>(rng, [[65, () => `shot-${index}`], [25, (r) => pick(r, ["seed-one", "seed-comment", "replay-1", "replay-2", "replay-3"])], [10, (r) => pick(r, ["k".repeat(128), "a b", "0", "'; DROP TABLE op;--", "%00", "__proto__"])]]);
  const patch = endpoint.name === "issue_patch" || endpoint.name === "namespace_patch";
  const headers: readonly HeaderPair[] = [
    ["authorization", `Bearer ${token}`],
    ...(keyed ? [["idempotency-key", key] as const] : []),
    ...(patch && chance(rng, 0.35) ? [["if-match", pick(rng, ['"1"', '"2"', 'W/"3"', "4", "*", '"0"', '"9007199254740991"', LOOT_ETAG, LOOT_ETAG])] as const] : []),
    // A flag write names the version it replaces: low versions, so some of these land.
    ...(operator && endpoint.method === "PUT" ? [["if-match", pick(rng, ['"0"', '"0"', '"1"', '"2"', "3", 'W/"4"', LOOT_ETAG])] as const] : []),
    ...(endpoint.method === "GET" && !operator && chance(rng, 0.25) ? [["if-none-match", pick(rng, ['"1"', 'W/"1"', "*", '"2"', '"deadbeef.deadbeef"', LOOT_ETAG, LOOT_ETAG, LOOT_ETAG])] as const] : []),
  ];
  return {
    index,
    endpoint: endpoint.name,
    notes: ["calm: a request the service should accept"],
    method: endpoint.method,
    path: `${endpoint.path(target)}${query}`,
    headers,
    payload: endpoint.body === "none" ? noPayload : textBody("valid body", objectText(valid(rng, endpoint.body))),
  };
};

const wildShot = (world: World, index: number, rng: Rng): Shot => {
  // One shot in twenty aims at a path the table does not have.
  const stray = chance(rng, 0.05);
  const endpoint = weighted<Endpoint>(rng, ENDPOINTS.map((e): Weighted<Endpoint>[number] => [e.weight, () => e]));
  const mangled = chance(rng, 0.06) ? mangle(rng, endpoint.path(targetFor(rng, index, endpoint))) : { note: "", path: endpoint.path(targetFor(rng, index, endpoint)) };
  const path = stray ? { note: "a path outside the table", path: pick(rng, UNKNOWN_PATHS) } : mangled;
  const method = chance(rng, 0.07) ? pick(rng, METHODS) : endpoint.method;
  const query = stray && path.path.includes("?") ? { note: "", query: "" } : queryFor(rng, endpoint.query, world);
  const auth = authFor(rng, world, endpoint);
  const extras = extrasFor({ rng, index, world, endpoint });
  // A route with no body is sent one now and then (a comment DELETE says it takes none).
  const payload = endpoint.body === "none" && !chance(rng, 0.15) ? noPayload : bodyFor(rng, endpoint.body);
  // The fetch API cannot build a GET or HEAD with a body, so those go without (Content-Length may still lie).
  const carried = method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD" ? noPayload : payload;
  return {
    index,
    endpoint: endpoint.name,
    notes: [auth.note, path.note, method === endpoint.method ? "" : `method ${quote(method)}`, query.note, ...extras.map((e) => e.note)].filter((n) => n !== ""),
    method,
    path: `${path.path}${query.query}`,
    headers: [...auth.headers, ...extras.flatMap((e) => e.headers)],
    payload: carried,
  };
};

const shotOf = (world: World, index: number): Shot => ((rng) => (chance(rng, 0.4) ? calmShot(world, index, rng) : wildShot(world, index, rng)))(rngOf(index));

// ---- firing and judging --------------------------------------------------------------------------------

// What the README's error table allows at each status.
const CODES: Readonly<Record<string, readonly string[]>> = {
  "400": ["invalid_request", "invalid_name"],
  "401": ["invalid_token", "token_expired", "token_revoked"],
  "403": ["forbidden"],
  "404": ["not_found"],
  "405": ["method_not_allowed"],
  "409": ["conflict", "archived", "revocation_limit"],
  "412": ["precondition_failed"],
  "413": ["payload_too_large"],
  "422": ["key_reused"],
  "503": ["unavailable"],
};
const errorShape = object({ error: object({ code: str, message: str }) });

type Landed =
  | Readonly<{ t: "unsendable"; why: string }> // the fetch API refused to build the request: it never left the client
  | Readonly<{ t: "threw"; why: string }> // the Worker let an exception out
  | Readonly<{ t: "hung" }>
  | Readonly<{ t: "answered"; status: number; text: string; headers: Headers }>;

// What a throwing call made, or none. The fetch API throws on a header or a method it will not send.
const attempt = <T>(make: () => T): Option<T> => {
  const out: { made: Option<T> } = { made: none };
  try {
    out.made = some(make());
  } catch {
    out.made = none;
  }
  return out.made;
};

// What the run has collected from the service's own answers.
const loot: { tokens: string[]; cursors: string[]; etags: string[] } = { tokens: [], cursors: [], etags: [] };
const lootAt = (held: readonly string[], index: number, fallback: string): string => getOr(option(held[index % Math.max(1, held.length)]), fallback);
const filler = (shot: Shot, world: World, victim: string) => (text: string): string =>
  text
    .replaceAll(ACCOUNT, world.account_id)
    .replaceAll(VICTIM, victim)
    .replaceAll(LOOT_TOKEN, lootAt(loot.tokens, shot.index, world.tokens.full))
    .replaceAll(LOOT_CURSOR, lootAt(loot.cursors, shot.index, world.issue_cursor))
    .replaceAll(LOOT_ETAG, lootAt(loot.etags, shot.index, '"1"'));

const build = (shot: Shot, world: World, victim: string): Option<Request> =>
  attempt(() => {
    const fill = filler(shot, world, victim);
    const headers = new Headers({ "content-type": "application/json" });
    const repeated = new Set(shot.headers.map(([name]) => name).filter((name, i, all) => all.indexOf(name) !== i));
    shot.headers.forEach(([name, value]) => (repeated.has(name) ? headers.append(name, fill(value)) : headers.set(name, fill(value))));
    return new Request(`${ORIGIN}${fill(shot.path)}`, { method: shot.method, headers, ...match(shot.payload.data, { some: (body) => ({ body }), none: () => ({}) }) });
  });

// Keep what an answer gives away: a minted token, a next-page cursor, an ETag. At most 64 of each, the newest.
const cursorIn = (link: string): string => getOr(andThen(option(/<([^>]+)>/.exec(link)), (m) => option(new URL(String(m[1])).searchParams.get("after"))), "");
const keep = (held: string[], found: string): void => {
  held.push(...(found === "" || held.includes(found) ? [] : [found]));
  held.splice(0, Math.max(0, held.length - 64));
};
const collect = (landed: Landed): void => {
  const answered = landed.t === "answered" ? some(landed) : none;
  keep(loot.tokens, getOr(andThen(andThen(andThen(answered, (a) => (a.status === 201 ? json(a.text) : none)), object({ token: str })), (b) => some(b.token)), ""));
  keep(loot.cursors, getOr(andThen(answered, (a) => attempt(() => cursorIn(getOr(option(a.headers.get("link")), "")))), ""));
  keep(loot.etags, getOr(andThen(answered, (a) => option(a.headers.get("etag"))), ""));
};

const land = async (request: Request): Promise<Landed> => {
  const timer = Promise.withResolvers<Landed>();
  const handle = setTimeout(() => timer.resolve({ t: "hung" }), HANG_MS);
  const answer = Promise.resolve()
    .then(() => exports.default.fetch(request))
    .then(async (res): Promise<Landed> => ({ t: "answered", status: res.status, text: await res.text(), headers: res.headers }))
    .catch((e: unknown): Landed => ({ t: "threw", why: e instanceof Error ? `${e.name}: ${e.message}` : "not an Error" }));
  const landed = await Promise.race([answer, timer.promise]);
  clearTimeout(handle);
  return landed;
};

// none: the answer keeps every promise. some: the one it broke.
const verdict = (landed: Landed, method: string): Option<string> => {
  // The answer to a HEAD has no body: the runtime drops it. Only the status can be judged.
  const bodiless = method.toUpperCase() === "HEAD";
  switch (landed.t) {
    case "unsendable":
      return none;
    case "threw":
      return some(`the Worker threw: ${landed.why}`);
    case "hung":
      return some(`no answer within ${HANG_MS} ms`);
    case "answered": {
      const { status, text, headers } = landed;
      const type = getOr(option(headers.get("content-type")), "");
      const parsed = json(text);
      const shaped = andThen(parsed, errorShape);
      const codes = getOr(lookup(CODES, String(status)), []);
      return status === 500
        ? some(`500 ${getOr(map(shaped, (b) => b.error.code), "with a body that is not the error shape")}`)
        : status >= 500 && status !== 503
          ? some(`status ${status}`)
          : bodiless
            ? getOr(lookup(CODES, String(status)), ["ok"]).length > 0 && (status >= 400 || [200, 201, 204, 304].includes(status))
              ? none
              : some(`status ${status} is not in the README's status table`)
          : status >= 400
            ? !type.startsWith("application/json")
              ? some(`status ${status} with Content-Type ${quote(type)}`)
              : shaped.t === "none"
                ? some(`status ${status} with a body that is not {"error":{"code","message"}}`)
                : codes.length === 0
                  ? some(`status ${status} is not in the README's error table`)
                  : !codes.includes(shaped.value.error.code)
                    ? some(`status ${status} with undocumented code ${quote(shaped.value.error.code)}`)
                    : shaped.value.error.message === ""
                      ? some(`status ${status} with an empty message`)
                      : none
            : status === 200 || status === 201
              ? parsed.t === "none" || !type.startsWith("application/json")
                ? some(`status ${status} with a body that is not JSON`)
                : none
              : status === 204 || status === 304
                ? text === ""
                  ? none
                  : some(`status ${status} with a body`)
                : some(`status ${status} is not in the README's status table`);
    }
  }
};

// ---- telemetry, overheard ------------------------------------------------------------------------------
// The Worker and its objects run in this isolate, and every telemetry line goes through console.log
// (src/telemetry.ts). The run listens: it names the error behind a 500, it shows how deep a shot went, and two
// lines are failures by themselves, because the source says they must never pass quietly:
//   storage.undecodable   an object stored something its own decoder cannot read back
//   list.bad_path         the gateway built a list request the list entrypoint refused
//   config.bad_path       the same, for a read of a namespace, pool or revocation record
const ear: { lines: string[] } = { lines: [] };
const say = console.log.bind(console);
const LOUD = ["storage.undecodable", "list.bad_path", "config.bad_path"];
const spanOf = (line: string): string => getOr(andThen(option(/^\{"span":"([^"]+)"/.exec(line)), (m) => option(m[1])), "");
const unhandled = (lines: readonly string[]): string => getOr(andThen(option(/"error\.unhandled":"([^"]*)"/.exec(lines.join("\n"))), (m) => option(m[1])), "");
const overheard = (lines: readonly string[]): Option<string> => map(option(lines.find((line) => LOUD.includes(spanOf(line)))), (line) => `telemetry: ${line}`);

const KEPT = 400;
type Fired = Readonly<{ shot: Shot; landed: Landed; broke: Option<string>; ms: number; lines: readonly string[] }>;

const victimToken = (shot: Shot): Promise<string> => (shot.headers.some(([, value]) => value.includes(VICTIM)) ? mint("fuzz-victim") : Promise.resolve(""));

// `alone`: nothing else is in flight, so the telemetry lines written meanwhile belong to this shot.
const fire = async (world: World, shot: Shot, alone: boolean): Promise<Fired> => {
  const request = build(shot, world, await victimToken(shot));
  const from = ear.lines.length;
  const started = Date.now();
  const landed: Landed = request.t === "some" ? await land(request.value) : { t: "unsendable", why: "the fetch API refused the request" };
  collect(landed);
  const lines = alone ? ear.lines.slice(from) : [];
  const error = unhandled(lines);
  const judged = map(verdict(landed, shot.method), (why) => (error === "" ? why : `${why} (error.unhandled: ${error})`));
  // Judged on the whole answer, kept by its first few hundred characters: an issue with a 4 MB body answers
  // with it on every read, and thousands of those do not fit in the isolate.
  const kept: Landed = landed.t === "answered" ? { ...landed, text: landed.text.slice(0, KEPT) } : landed;
  // The same for what was sent: the body is dropped once fired (its note keeps its size), and long headers are clipped.
  const spent: Shot = { ...shot, headers: shot.headers.map(([name, value]): HeaderPair => [name, clip(value, 200)]), payload: { note: `${shot.payload.note}${getOr(map(shot.payload.data, (d) => ` (${d.length} ${d instanceof Uint8Array ? "bytes" : "chars"})`), "")}`, data: none } };
  return { shot: spent, landed: kept, broke: judged.t === "some" ? judged : overheard(lines), ms: Date.now() - started, lines };
};

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}… (${s.length} chars)` : s);
const describe = (f: Fired): string =>
  [
    `shot ${f.shot.index} (seed 0x${SEED.toString(16)}, ${f.shot.endpoint}): ${getOr(f.broke, "ok")}`,
    `  ${f.shot.method} ${clip(f.shot.path, 300)}`,
    ...f.shot.headers.slice(0, 8).map(([name, value]) => `  ${name}: ${clip(value, 80)}`),
    ...(f.shot.headers.length > 8 ? [`  ... and ${f.shot.headers.length - 8} more headers`] : []),
    `  body: ${f.shot.payload.note}`,
    `  notes: ${f.shot.notes.map((n) => clip(n, 80)).join("; ")}`,
    f.landed.t === "answered" ? `  -> ${f.landed.status} ${clip(f.landed.text, 200)}` : `  -> ${f.landed.t}`,
  ].join("\n");

// ---- seeding -------------------------------------------------------------------------------------------

// A namespace with issues and comments, and an archived-able twin, so reads, writes and lists hit real state.
const seedAccount = async (token: string): Promise<readonly number[]> => {
  const namespaces = [await send(token, "PUT", "/v1/namespaces/fz", {}, idem("seed-fz")), await send(token, "PUT", "/v1/namespaces/fz-arch", {}, idem("seed-fz-arch"))];
  const issues = [
    await send(token, "PUT", "/v1/namespaces/fz/issues/one", { title: "One", body: "The first.", labels: ["bug", "p1"], assignee: "sam" }, idem("seed-one")),
    await send(token, "PUT", "/v1/namespaces/fz/issues/two", { title: "Two", labels: ["bug"] }, idem("seed-two")),
    await send(token, "PUT", "/v1/namespaces/fz/issues/three", { title: "Three" }, idem("seed-three")),
    await send(token, "PATCH", "/v1/namespaces/fz/issues/three", { state: "closed" }, idem("seed-three-closed")),
    await send(token, "PUT", "/v1/namespaces/fz-arch/issues/one", { title: "One, in the other namespace" }, idem("seed-one")),
  ];
  const comments = [
    await send(token, "POST", "/v1/namespaces/fz/issues/one/comments", { body: "first" }, idem("seed-comment")),
    await send(token, "POST", "/v1/namespaces/fz/issues/one/comments", { body: "second" }, idem("seed-comment-2")),
    await send(token, "POST", "/v1/namespaces/fz/issues/one/comments", { body: "third" }, idem("seed-comment-3")),
    await send(token, "POST", "/v1/namespaces/fz-arch/issues/one/comments", { body: "first" }, idem("seed-comment")),
  ];
  return [...namespaces, ...issues, ...comments].map((got) => got.status);
};

// A token nobody could mint through the API, signed with the test key: the claims are well formed and odd.
const signed = async (claims: Readonly<Record<string, unknown>>): Promise<string> => {
  const key = await crypto.subtle.importKey("raw", utf8.encode(TEST_TOKEN_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const input = `iss_v6.k1.${b64url(JSON.stringify(claims))}`;
  return `${input}.${b64url(binaryOf(new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8.encode(input)))))}`;
};
const claimsOf = (over: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> => ({
  token_id: "5b0e3a52-6a40-4f0c-9a52-0d0a5c3f7e11",
  ancestors: [],
  account_id: "internal-fuzz",
  jurisdiction: "",
  location_hint: "",
  scope: "*",
  actions: ["read", "write", "admin", "mint"],
  issued_at: NOW,
  root_issued_at: NOW,
  expires_at: NOW + 3_600_000,
  ...over,
});

const prepare = async (): Promise<World> => {
  const full = await mint("fuzz");
  const seeded = await seedAccount(full);
  expect(seeded, "seeding the main account").toEqual([201, 201, 201, 201, 201, 200, 201, 201, 201, 201, 201]);
  // An account with a location hint, through the documented API (a jurisdiction cannot run in workerd).
  const placed = getOr(
    map(andThen((await send(TEST_MAGIC_TOKEN, "POST", "/v1/tokens", { account_id: await accountId("fuzz-placed"), scope: "*", actions: ["read", "write", "admin", "mint"], ttl_seconds: 600, location_hint: "weur" })).body, object({ token: str })), (b) => b.token),
    "",
  );
  expect(placed, "minting for a placed account").not.toBe("");
  await seedAccount(placed);
  await send(full, "PATCH", "/v1/namespaces/fz/issues/two", { assignee: "alex" }, idem("seed-two-assigned"));
  const issue_page = await get(full, "/v1/namespaces/fz/issues?per_page=1");
  const namespace_page = await get(full, "/v1/namespaces?per_page=1");
  const cursors = [cursorIn(header(issue_page, "link")), cursorIn(header(namespace_page, "link"))];
  expect(cursors.every((c) => c.includes(".")), "a real cursor for each list").toBe(true);
  const tokens: Tokens = {
    full,
    reader: await narrow(full, "*", ["read"]),
    writer: await narrow(full, "fz", ["read", "write"]),
    issue: await narrow(full, "fz/one", ["read", "write"]),
    admin: await narrow(full, "*", ["admin"]),
    minter: await narrow(full, "*", ["mint"]),
    expired: await signed(claimsOf({ issued_at: NOW - 7_200_000, root_issued_at: NOW - 7_200_000, expires_at: NOW - 3_600_000 })),
    other: await mint("fuzz-other"),
    placed,
    signed: await Promise.all(
      [
        { jurisdiction: "us" },
        { jurisdiction: "fedramp", location_hint: "me" },
        { location_hint: "afr" },
        { account_id: ".." },
        { account_id: "." },
        { account_id: "a".repeat(64) },
        { account_id: "__proto__" },
        { scope: "nope/nothing" },
        { scope: `${"a".repeat(64)}/${"b".repeat(128)}` },
        { actions: [] },
        { actions: ["read", "read", "read"] },
        { ancestors: Array.from({ length: 8 }, () => "a".repeat(10_000)) },
        { token_id: "" },
        { token_id: "t".repeat(100_000) },
        { token_id: "a\u0000b" },
        { issued_at: NOW + 1_000_000_000, root_issued_at: NOW + 1_000_000_000, expires_at: NOW + 1_000_100_000 },
        { issued_at: -9_007_199_254_740_991, root_issued_at: -9_007_199_254_740_991, expires_at: -9_007_199_254_740_990 },
        { issued_at: NOW, expires_at: NOW + 7_776_000_000 },
        { ancestors: ["5b0e3a52-6a40-4f0c-9a52-0d0a5c3f7e12"], issued_at: NOW, root_issued_at: 0 },
        { root_issued_at: NOW + 1 },
      ].map((over) => signed(claimsOf(over))),
    ),
  };
  expect(Object.values(tokens).flat().every((t) => t !== ""), "every token minted").toBe(true);
  return { account_id: await accountId("fuzz"), tokens, issue_cursor: getOr(option(cursors[0]), ""), namespace_cursor: getOr(option(cursors[1]), "") };
};

// The fuzz archives namespaces. `fz` is put back so that later shots still reach its issues; `fz-arch` is
// left as the shots leave it, so both states are exercised.
const restore = async (world: World, fired: Fired): Promise<void> => {
  const archived = fired.shot.method === "PATCH" && fired.landed.t === "answered" && fired.landed.status === 200 && fired.landed.text.includes('"state":"archived"') && /^\/v1\/namespaces\/fz$/i.test(fired.shot.path);
  await (archived ? send(world.tokens.full, "PATCH", "/v1/namespaces/fz", { archived: false }) : Promise.resolve(none));
};

// ---- the run -------------------------------------------------------------------------------------------

const holder: { world: Option<World> } = { world: none };
beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation((...args: readonly unknown[]) => {
    ear.lines.push(String(args[0]).slice(0, 2000));
  });
  holder.world = some(await prepare());
}, 60_000);
afterAll(() => {
  vi.restoreAllMocks();
});
const theWorld = (): World => match(holder.world, { some: (w) => w, none: () => expect.fail("the world was not prepared") });

// Every so often every object is evicted: what the shots stored is then read back from storage by its decoder.
const EVICT_EVERY = 500;
type Run = Readonly<{ world: World; from: number; to: number; done: readonly Fired[] }>;
const volley = async ({ world, from, to, done }: Run): Promise<readonly Fired[]> => {
  const fired = from < to ? some(await fire(world, shotOf(world, from), true)) : none;
  await match(fired, { some: (f) => restore(world, f), none: () => Promise.resolve() });
  await (fired.t === "some" && from % EVICT_EVERY === EVICT_EVERY - 1 ? evictAllDurableObjects() : Promise.resolve());
  return fired.t === "some" ? volley({ world, from: from + 1, to, done: [...done, fired.value] }) : done;
};
// The same shots, several in flight at once: hostile requests racing each other into the same objects.
const BURST = 600;
const ABREAST = 12;
const salvo = async ({ world, from, to, done }: Run): Promise<readonly Fired[]> => {
  const fired = await Promise.all(range(Math.max(0, Math.min(ABREAST, to - from))).map((i) => fire(world, shotOf(world, from + i), false)));
  await Promise.all(fired.map((f) => restore(world, f)));
  return fired.length > 0 ? salvo({ world, from: from + ABREAST, to, done: [...done, ...fired] }) : done;
};

const tally = (keys: readonly string[]): Readonly<Record<string, number>> =>
  Object.fromEntries([...new Set(keys)].toSorted().map((k) => [k, keys.filter((x) => x === k).length]));
// How far a shot went, from its telemetry: past authentication (the gateway line names the account, or the
// operator minted), and into an object (an entity or a shard did something, or a list fanned out).
const gatewayLine = (f: Fired): string => getOr(option(f.lines.find((line) => spanOf(line) === "gateway")), "");
const OPERATOR_OPS = ['"op":"token.mint"', '"op":"flags.get"', '"op":"flags.put"', '"op":"overrides.get"', '"op":"overrides.put"', '"op":"account.create"', '"op":"account.import"', '"op":"namespace.audit"'];
const authenticated = (f: Fired): boolean => gatewayLine(f).includes('"token.id":"') || (OPERATOR_OPS.some((op) => gatewayLine(f).includes(op)) && !gatewayLine(f).includes('"status":401'));
const DEEP = ["issue.transition", "namespace.transition", "config.transition", "shard.put", "list", "revocations.write"];
const inObjects = (f: Fired): boolean => f.lines.some((line) => DEEP.includes(spanOf(line))) || (f.landed.t === "answered" && getOr(map(andThen(andThen(option(f.landed.headers.get("x-touched")), json), array(object({ cls: str }))), (t) => t.length > 0), false));
const answers = (all: readonly Fired[]): readonly Extract<Landed, { t: "answered" }>[] => all.flatMap((f) => (f.landed.t === "answered" ? [f.landed] : []));
// One entry per distinct failure (what broke, on which endpoint), with the first shot that showed it.
const kindOf = (f: Fired): string => `${getOr(f.broke, "")} [${f.shot.endpoint}]`;
const distinct = (all: readonly Fired[]): readonly Fired[] => {
  const broken = all.filter((f) => isSome(f.broke));
  return [...new Set(broken.map(kindOf))].flatMap((kind) => broken.filter((f) => kindOf(f) === kind).slice(0, 1));
};
const report = (name: string, all: readonly Fired[], took_ms: number): Readonly<Record<string, unknown>> => ({
  fuzz: name,
  seed: `0x${SEED.toString(16)}`,
  shots: all.length,
  took_ms,
  slowest_ms: Math.max(0, ...all.map((f) => f.ms)),
  unsendable: all.filter((f) => f.landed.t === "unsendable").length,
  // Counted from telemetry, which is only attributed to a shot fired alone.
  ...(all.some((f) => f.lines.length > 0) ? { authenticated: all.filter(authenticated).length, in_objects: all.filter(inObjects).length } : {}),
  calm: all.filter((f) => f.shot.notes.some((n) => n.startsWith("calm"))).length,
  statuses: tally(answers(all).map((a) => String(a.status))),
  endpoints: tally(all.map((f) => f.shot.endpoint)),
  broken: all.filter((f) => isSome(f.broke)).length,
  // A 503 is allowed, and worth a look: here every one should trace to a jurisdiction, which workerd cannot run.
  unavailable: tally(all.flatMap((f) => (f.landed.t === "answered" && f.landed.status === 503 ? [`${f.shot.endpoint}: ${getOr(map(andThen(json(f.landed.text), errorShape), (b) => b.error.code), "?")}`] : []))),
});

test(`fuzz: ${SHOTS} hostile requests, one at a time, never get a 500, a hang or an undocumented answer (seed 0x${SEED.toString(16)})`, async () => {
  const world = theWorld();
  const started = Date.now();
  const all = await volley({ world, from: 0, to: SHOTS, done: [] });
  const summary = report("one at a time", all, Date.now() - started);
  say(`FUZZ ${JSON.stringify(summary)}`);
  const failures = distinct(all);
  expect(failures.map(describe).join("\n\n"), `${String(summary["broken"])} of ${all.length} shots broke a promise, ${failures.length} distinct (seed 0x${SEED.toString(16)})`).toBe("");
  // The fuzz is only worth its name if it gets past the front door and covers the documented answers.
  expect(all.filter(authenticated).length / all.length, "share of shots that got past authentication").toBeGreaterThan(0.65);
  expect(all.filter(inObjects).length / all.length, "share of shots that reached a Durable Object").toBeGreaterThan(0.3);
  expect(Object.keys(tally(answers(all).map((a) => String(a.status))))).toEqual(expect.arrayContaining(["200", "201", "204", "304", "400", "401", "403", "404", "405", "409", "412", "422"]));
}, 180_000);

test(`fuzz: ${BURST} more, ${ABREAST} abreast, never get a 500, a hang or an undocumented answer`, async () => {
  const world = theWorld();
  const from = ear.lines.length;
  const started = Date.now();
  const all = await salvo({ world, from: SHOTS, to: SHOTS + BURST, done: [] });
  const summary = report(`${ABREAST} abreast`, all, Date.now() - started);
  say(`FUZZ ${JSON.stringify(summary)}`);
  const failures = distinct(all);
  expect(failures.map(describe).join("\n\n"), `${String(summary["broken"])} of ${all.length} shots broke a promise, ${failures.length} distinct (seed 0x${SEED.toString(16)})`).toBe("");
  const lines = ear.lines.slice(from);
  expect([unhandled(lines), getOr(overheard(lines), "")], "telemetry during the burst").toEqual(["", ""]);
}, 120_000);

// Bodies that are streams: one that stalls, one that breaks off, one that never ends, one that drips. The fetch
// API builds these only from a stream, so the generator above cannot. The service bounds every body read, so
// each must be answered well inside HANG_MS, with a documented answer.
const stalled = (): ReadableStream<Uint8Array> => new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(utf8.encode('{"title":"never finished')) });
const cutOff = (): ReadableStream<Uint8Array> => new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(utf8.encode('{"title":"cut')), pull: (c) => c.error(new Error("the client went away")) });
const CHUNK = utf8.encode(" ".repeat(MAX_TEXT));
const endless = (): ReadableStream<Uint8Array> => new ReadableStream<Uint8Array>({ pull: (c) => c.enqueue(CHUNK) });
const dripping = (): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({ pull: (c) => new Promise<void>((done) => setTimeout(done, 100)).then(() => c.enqueue(utf8.encode(" "))) });
const STREAMS: readonly (readonly [string, () => ReadableStream<Uint8Array>])[] = [["a body that stalls", stalled], ["a body that breaks off", cutOff], ["a body that never ends", endless], ["a body that drips one byte at a time", dripping]];
const STREAMED: readonly (readonly [string, string])[] = [
  ["PUT", "/v1/namespaces/fz/issues/streamed"],
  ["PATCH", "/v1/namespaces/fz/issues/one"],
  ["POST", "/v1/namespaces/fz/issues/one/comments"],
  ["PATCH", "/v1/namespaces/fz/issues/one/comments/1"],
  ["DELETE", "/v1/namespaces/fz/issues/one/comments/1"],
  ["PUT", "/v1/namespaces/streamed"],
  ["PATCH", "/v1/namespaces/fz-arch"],
  ["POST", "/v1/tokens"],
  ["POST", "/v1/tokens/revoke"],
  ["PUT", "/v1/flags"],
  ["PUT", "/v1/accounts/internal-fuzz/flags"],
  ["POST", "/v1/accounts"],
  ["POST", "/v1/accounts/internal-fuzz/import"],
];

test("fuzz: a body that stalls, breaks off, never ends or drips is answered, never left hanging", async () => {
  const world = theWorld();
  const victim = await mint("fuzz-victim");
  const started = Date.now();
  const fired = await Promise.all(
    STREAMED.flatMap(([method, path]) =>
      STREAMS.map(async ([note, make]) => {
        const token = path === "/v1/tokens/revoke" ? victim : path.endsWith("/flags") || path.startsWith("/v1/accounts") ? TEST_MAGIC_TOKEN : world.tokens.full;
        const landed = await land(new Request(`${ORIGIN}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "streamed" }, body: make() }));
        return { line: `${method} ${path} with ${note} -> ${landed.t === "answered" ? `${landed.status} ${clip(landed.text, 120)}` : landed.t}`, broke: verdict(landed, method), status: landed.t === "answered" ? landed.status : 0 };
      }),
    ),
  );
  say(`FUZZ ${JSON.stringify({ fuzz: "streamed bodies", shots: fired.length, took_ms: Date.now() - started, statuses: tally(fired.map((f) => String(f.status))), accepted: fired.filter((f) => f.status < 400).map((f) => f.line) })}`);
  expect(fired.flatMap((f) => (f.broke.t === "some" ? [`${f.line}: ${f.broke.value}`] : [])).join("\n")).toBe("");
}, 60_000);

// What the shots stored must still be there, and readable, once every object has been evicted: each issue the
// list names is read from storage by a fresh object.
test("after the fuzz, everything stored reads back", async () => {
  const world = theWorld();
  const token = world.tokens.full;
  await evictAllDurableObjects();
  const from = ear.lines.length;
  const keysOf = object({ items: array(object({ key: str })) });
  const pages = async (path: string, seen: readonly string[], left: number): Promise<readonly string[]> => {
    const page = await get(token, path);
    expect(page.status, `GET ${path}`).toBe(200);
    const listed = [...seen, ...getOr(map(andThen(page.body, keysOf), (b) => b.items.map((i) => i.key)), [])];
    const next = getOr(andThen(option(/<([^>]+)>/.exec(header(page, "link"))), (m) => map(option(m[1]), (link) => link.replace(ORIGIN, ""))), "");
    return next !== "" && left > 0 ? pages(next, listed, left - 1) : listed;
  };
  const keys = await pages("/v1/namespaces/fz/issues?state=all&per_page=100", [], 40);
  expect(keys).toEqual(expect.arrayContaining(["one", "two", "three"]));
  const reads = await keys.reduce<Promise<readonly string[]>>(async (sum, key) => {
    const done = await sum;
    const issue = await get(token, `/v1/namespaces/fz/issues/${key}`);
    const comments = await get(token, `/v1/namespaces/fz/issues/${key}/comments?per_page=100`);
    return issue.status === 200 && comments.status === 200 ? done : [...done, `${key}: issue ${issue.status}, comments ${comments.status}`];
  }, Promise.resolve([]));
  const others = await Promise.all(["/v1/namespaces/fz", "/v1/namespaces/fz-arch", "/v1/namespaces?per_page=100", "/v1/namespaces/fz-arch/issues?state=all"].map(async (path) => `${path}: ${(await get(token, path)).status}`));
  say(`FUZZ ${JSON.stringify({ fuzz: "aftermath", issues_read_back: keys.length, unreadable: reads })}`);
  expect(reads, "issues that were listed and could not be read").toEqual([]);
  expect(others.filter((line) => !line.endsWith(": 200"))).toEqual([]);
  const lines = ear.lines.slice(from);
  expect([unhandled(lines), getOr(overheard(lines), "")], "telemetry while reading back").toEqual(["", ""]);
}, 120_000);

// ---- named cases ---------------------------------------------------------------------------------------
// REGRESSIONS: requests that once broke the promise, each shrunk to the smallest one that did. DENSE: bodies
// too slow to draw thousands of times, just under the largest body the service reads (1 MiB) and packed with
// as many values as fit. All are fired at the seeded world and judged exactly as a shot is.
type Named = Readonly<{ name: string; method: string; path: string; headers: readonly HeaderPair[]; payload: Payload }>;
const REGRESSIONS: readonly Named[] = [
  {
    // 2026-12-05: a customer got 24 responses of 500 (RangeError: the stack overflowed walking the value).
    name: "a body nested 10,000 levels deep",
    method: "PUT",
    path: "/v1/namespaces/fz/issues/deep",
    headers: [["idempotency-key", "deep"]],
    payload: textBody("arrays 10,000 deep", nest("[", "]", 10_000)),
  },
  {
    // The same walk, reached through a documented field, at a depth that overflows whatever the stack size.
    name: "a field nested 100,000 levels deep",
    method: "PATCH",
    path: "/v1/namespaces/fz/issues/one",
    headers: [],
    payload: textBody("`labels` = objects 100,000 deep", `{"labels":${nestObject(100_000)}}`),
  },
];
const CAP = 1024 * 1024;
const packed = (unit: string, open: string, close: string): string => `${open}${`${unit},`.repeat(Math.floor((CAP - open.length - close.length - unit.length - 64) / (unit.length + 1)))}${unit}${close}`;
const DENSE: readonly Named[] = [
  { name: "1 MiB of empty arrays", method: "PUT", path: "/v1/namespaces/fz/issues/dense", headers: [["idempotency-key", "dense"]], payload: textBody("[[],[],...] just under 1 MiB", packed("[]", "[", "]")) },
  { name: "1 MiB of empty arrays in `labels`", method: "PATCH", path: "/v1/namespaces/fz/issues/one", headers: [], payload: textBody("`labels` = [[],[],...] just under 1 MiB", packed("[]", '{"labels":[', "]}")) },
  { name: "1 MiB of arrays 15 deep", method: "POST", path: "/v1/namespaces/fz/issues/one/comments", headers: [], payload: textBody("15-deep arrays, just under 1 MiB", packed(nest("[", "]", 15), "[", "]")) },
];

test.each([...REGRESSIONS, ...DENSE])("named case: $name", async (named) => {
  const world = theWorld();
  const shot: Shot = { index: -1, endpoint: "named case", notes: [named.name], method: named.method, path: named.path, headers: [["authorization", `Bearer ${world.tokens.full}`], ...named.headers], payload: named.payload };
  const fired = await fire(world, shot, true);
  expect(isSome(fired.broke) ? describe(fired) : "").toBe("");
});
