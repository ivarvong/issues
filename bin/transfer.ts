// What bin/export.ts, bin/restore.ts and bin/drill.ts share: an account's export as a local file, and that
// file put back through the public API (README "Export", docs/export.md).
//
// The file itself is bin/export-file.ts. Nothing here touches the disk, so this runs wherever fetch does.
//
// No token is ever printed, and no body of anything.
import { array, hexOf, int, json, maybe, object, oneOf, str } from "../src/core/decode.ts";
import type { Option } from "../src/core/option.ts";
import { andThen, getOr, head, lookup, map, none, option, some, somes } from "../src/core/option.ts";

// ---- requests: counted, bounded, sent again on a 503 -------------------------------------------------------
// `cap`: the most requests this run may send, counted where they are sent. Past it nothing is sent.
// `send`: how a request leaves. The network's fetch, except in a test, which hands in the Worker under test.
export type Send = (url: string, init: RequestInit) => Promise<Response>;
export type Api = Readonly<{ base: string; token: string; budget: { sent: number; cap: number }; send: Send }>;
export const network: Send = (url, init) => fetch(url, init);
export const apiOf = ({ base, token, cap }: Readonly<{ base: string; token: string; cap: number }>): Api => ({ base, token, budget: { sent: 0, cap }, send: network });
// status 0: nothing came back (the network, the time bound, or the run's cap).
export type Got = Readonly<{ status: number; body: Option<unknown>; link: string; indexed: boolean }>;
type Sent = Readonly<{ api: Api; method: string; path: string; body: Option<unknown>; headers: Readonly<Record<string, string>> }>;
export const NOTHING: Got = { status: 0, body: none, link: "", indexed: false };
const REQUEST_MS = 15_000;
const TRIES = 5;
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const once = async ({ api, method, path, body, headers }: Sent): Promise<Got> => {
  api.budget.sent += 1;
  const init = { method, headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json", ...headers }, signal: AbortSignal.timeout(REQUEST_MS) };
  return api.send(`${api.base}${path}`, body.t === "some" ? { ...init, body: JSON.stringify(body.value) } : init).then(
    async (response): Promise<Got> => ({ status: response.status, body: json(await response.text()), link: getOr(option(response.headers.get("link")), ""), indexed: response.headers.get("x-indexed") !== "false" }),
    (): Got => NOTHING,
  );
};
// A 503 or no answer says nothing about whether a write happened: the same request, with the same
// Idempotency-Key, is sent again, TRIES times at most, a second apart (every 503 carries Retry-After: 1).
const trying = async (sent: Sent, left: number): Promise<Got> => {
  const got = sent.api.budget.sent < sent.api.budget.cap ? await once(sent) : NOTHING;
  const again = (got.status === 503 || got.status === 0) && left > 1 && sent.api.budget.sent < sent.api.budget.cap;
  await pause(again ? 1_000 : 0);
  return again ? trying(sent, left - 1) : got;
};
export const request = (sent: Sent): Promise<Got> => trying(sent, TRIES);
export const errorCode = (got: Got): string => getOr(andThen(got.body, (body) => map(object({ error: object({ code: str }) })(body), (b) => b.error.code)), got.status === 0 ? "unanswered" : "");

// An account token from the operator's token, for the tools that make their own (bin/drill.ts).
// `home`: the jurisdiction and location hint the account was created with, when it has any.
export const minted = async ({ base, magic, account_id, home, cap }: Readonly<{ base: string; magic: string; account_id: string; home: Readonly<Record<string, string>>; cap: Api["budget"] }>): Promise<Option<Api>> => {
  const got = await request({ api: { base, token: magic, budget: cap, send: network }, method: "POST", path: "/v1/tokens", body: some({ account_id, ...home, scope: "*", actions: ["read", "write", "admin"], ttl_seconds: 900 }), headers: {} });
  return map(andThen(got.body, object({ token: str })), (b) => ({ base, token: b.token, budget: cap, send: network }));
};

// At most `at_once` of `work` running at a time, over all of `items`.
export const pooled = async <T, R>({ items, at_once, work }: Readonly<{ items: readonly T[]; at_once: number; work: (item: T) => Promise<R> }>): Promise<readonly R[]> => {
  const results = new Map<number, R>();
  const queue = [...items.entries()];
  const worker = async (): Promise<void> => {
    const next = option(queue.shift());
    await (next.t === "some" ? work(next.value[1]).then((result) => results.set(next.value[0], result)) : Promise.resolve());
    return next.t === "some" ? worker() : Promise.resolve();
  };
  await Promise.all(Array.from({ length: Math.max(1, at_once) }, worker));
  return somes(items.map((_item, index) => option(results.get(index))));
};

// ---- what an export holds ----------------------------------------------------------------------------------
export type Item = Readonly<Record<string, unknown>>;
export const kindOf = (item: Item): string => getOr(andThen(lookup(item, "kind"), str), "");
const text = maybe(str);
const namespaceOf = object({ name: str, state: oneOf(["active", "archived"] as const), jurisdiction: text, location_hint: text });
const issueOf = object({ namespace: str, key: str, title: str, body: str, state: oneOf(["open", "closed"] as const), labels: array(str), assignee: text, creator: str, comment_count: int });
const commentOf = object({ namespace: str, key: str, seq: int, author: str, body: str });
export type ExportedNamespace = Readonly<{ name: string; state: "active" | "archived"; jurisdiction: Option<string>; location_hint: Option<string> }>;
export type ExportedIssue = Readonly<{ namespace: string; key: string; title: string; body: string; state: "open" | "closed"; labels: readonly string[]; assignee: Option<string>; creator: string; comment_count: number }>;
export type ExportedComment = Readonly<{ namespace: string; key: string; seq: number; author: string; body: string }>;
// `unread`: item lines that are not a namespace, an issue or a comment as this tool knows them.
export type Held = Readonly<{ id: string; whole: boolean; namespaces: readonly ExportedNamespace[]; issues: readonly ExportedIssue[]; comments: readonly ExportedComment[]; unread: number }>;
export const heldOf = (all: readonly Item[]): Held => {
  const of = (kind: string): readonly Item[] => all.filter((item) => kindOf(item) === kind);
  const namespaces = somes(of("namespace").map(namespaceOf));
  const issues = somes(of("issue").map(issueOf));
  const comments = somes(of("comment").map(commentOf));
  return {
    id: getOr(andThen(head(of("export")), (first) => andThen(lookup(first, "id"), str)), ""),
    whole: of("end").length === 1 && getOr(andThen(head(of("end")), (end) => map(object({ items: int })(end), (e) => e.items === of("namespace").length + of("issue").length + of("comment").length)), false),
    namespaces,
    issues,
    comments,
    unread: of("namespace").length + of("issue").length + of("comment").length - namespaces.length - issues.length - comments.length,
  };
};
// Namespaces fold to lower case; an issue's `namespace` is already folded, a namespace's `name` is as created.
const folded = (name: string): string => name.toLowerCase();
export const within = (held: Held, namespaces: readonly string[]): Held => {
  const wanted = (name: string): boolean => namespaces.length === 0 || namespaces.map(folded).includes(folded(name));
  return { ...held, namespaces: held.namespaces.filter((n) => wanted(n.name)), issues: held.issues.filter((i) => wanted(i.namespace)), comments: held.comments.filter((c) => wanted(c.namespace)) };
};

// ---- restore -----------------------------------------------------------------------------------------------
// Everything is created through the public API, each write under an Idempotency-Key made from the export's id
// and the thing's own name, so the same file restored again creates nothing twice.
export type Restored = Readonly<{ namespaces: number; issues: number; comments: number; failures: readonly string[] }>;
const keyFor = async (held: Held, parts: readonly string[]): Promise<string> => hexOf(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([held.id, ...parts])))));
const path = (namespace: string, rest: string): string => `/v1/namespaces/${encodeURIComponent(namespace)}${rest}`;
const failed = (what: string, got: Got): readonly string[] => [`${what}: ${got.status} ${errorCode(got)}`];
// A namespace just created is usable everywhere within about 10 seconds (README "Namespaces"): until then a
// write under it may answer 404, and is sent again, twelve times at most, a second apart.
export const settled = async (work: () => Promise<Got>, left: number): Promise<Got> => {
  const got = await work();
  const again = got.status === 404 && errorCode(got) === "not_found" && left > 1;
  await pause(again ? 1_000 : 0);
  return again ? settled(work, left - 1) : got;
};
type Outcome = Readonly<{ made: number; comments: number; failures: readonly string[] }>;
const restoreIssue = async ({ api, held, issue }: Readonly<{ api: Api; held: Held; issue: ExportedIssue }>): Promise<Outcome> => {
  const name = `issue ${issue.namespace}/${issue.key}`;
  const at = path(issue.namespace, `/issues/${encodeURIComponent(issue.key)}`);
  const fields = { title: issue.title, body: issue.body, labels: issue.labels, creator: issue.creator, ...getOr(map(issue.assignee, (assignee): Readonly<Record<string, string>> => ({ assignee })), {}) };
  const created = await settled(async () => request({ api, method: "PUT", path: at, body: some(fields), headers: { "idempotency-key": await keyFor(held, ["issue", issue.namespace, issue.key]) } }), 12);
  const made = created.status === 201 || created.status === 200;
  const closed = made && issue.state === "closed" ? await request({ api, method: "PATCH", path: at, body: some({ state: "closed" }), headers: { "idempotency-key": await keyFor(held, ["close", issue.namespace, issue.key]) } }) : { ...NOTHING, status: 200 };
  // Its comments in their order, one after another: the order they arrive in is the order they are kept in.
  const comments = held.comments.filter((comment) => comment.namespace === issue.namespace && comment.key === issue.key).toSorted((a, b) => a.seq - b.seq);
  const added = await comments.reduce<Promise<Outcome>>(
    async (before, comment) => {
      const sum = await before;
      const got = sum.failures.length === 0 && made ? await request({ api, method: "POST", path: `${at}/comments`, body: some({ body: comment.body, author: comment.author }), headers: { "idempotency-key": await keyFor(held, ["comment", issue.namespace, issue.key, String(comment.seq)]) } }) : NOTHING;
      const ok = got.status === 201 || got.status === 200;
      return { made: sum.made, comments: sum.comments + (ok ? 1 : 0), failures: [...sum.failures, ...(ok || !made || sum.failures.length > 0 ? [] : failed(`comment ${comment.seq} of ${name}`, got))] };
    },
    Promise.resolve({ made: made ? 1 : 0, comments: 0, failures: [] }),
  );
  return { ...added, failures: [...(made ? [] : failed(name, created)), ...(closed.status === 200 ? [] : failed(`closing ${name}`, closed)), ...added.failures] };
};
export const restoreFrom = async ({ api, held, at_once }: Readonly<{ api: Api; held: Held; at_once: number }>): Promise<Restored> => {
  // Namespaces first, where their data is to live; the archived ones are archived last, when they are full.
  const spaces = await pooled({
    items: held.namespaces,
    at_once,
    work: async (namespace) => {
      const place = { ...getOr(map(namespace.jurisdiction, (jurisdiction): Readonly<Record<string, string>> => ({ jurisdiction })), {}), ...getOr(map(namespace.location_hint, (location_hint): Readonly<Record<string, string>> => ({ location_hint })), {}) };
      const got = await request({ api, method: "PUT", path: path(namespace.name, ""), body: Object.keys(place).length > 0 ? some(place) : none, headers: { "idempotency-key": await keyFor(held, ["namespace", folded(namespace.name)]) } });
      return { namespace, ok: got.status === 201 || got.status === 200, failures: got.status === 201 || got.status === 200 ? [] : failed(`namespace ${namespace.name}`, got) };
    },
  });
  const ready = spaces.filter((space) => space.ok).map((space) => folded(space.namespace.name));
  const issues = await pooled({ items: held.issues.filter((issue) => ready.includes(folded(issue.namespace))), at_once, work: (issue) => restoreIssue({ api, held, issue }) });
  const archived = await pooled({
    items: spaces.filter((space) => space.ok && space.namespace.state === "archived"),
    at_once,
    work: async (space) => {
      const got = await request({ api, method: "PATCH", path: path(space.namespace.name, ""), body: some({ archived: true }), headers: { "idempotency-key": await keyFor(held, ["archive", folded(space.namespace.name)]) } });
      return got.status === 200 ? [] : failed(`archiving namespace ${space.namespace.name}`, got);
    },
  });
  return {
    namespaces: spaces.filter((space) => space.ok).length,
    issues: issues.reduce((sum, issue) => sum + issue.made, 0),
    comments: issues.reduce((sum, issue) => sum + issue.comments, 0),
    failures: [...spaces.flatMap((space) => space.failures), ...issues.flatMap((issue) => issue.failures), ...archived.flat()],
  };
};

// ---- comparing two exports ---------------------------------------------------------------------------------
// What a restore keeps, and so what two exports are compared on (docs/export.md lists what it does not keep:
// timestamps, revisions, a comment's `seq`, a namespace's creator). A comment is known by its place among its
// issue's comments, not by its `seq`: a restore numbers them from 1 with no gaps.
export const comparable = (held: Held): ReadonlyMap<string, string> => {
  const rows: readonly (readonly [string, unknown])[] = [
    ...held.namespaces.map((n): readonly [string, unknown] => [`namespace ${folded(n.name)}`, { name: n.name, state: n.state, jurisdiction: getOr(n.jurisdiction, ""), location_hint: getOr(n.location_hint, "") }]),
    ...held.issues.map((i): readonly [string, unknown] => [`issue ${i.namespace}/${i.key.toLowerCase()}`, { key: i.key, title: i.title, body: i.body, state: i.state, labels: i.labels, assignee: getOr(i.assignee, ""), creator: i.creator, comment_count: i.comment_count }]),
    ...held.issues.flatMap((i) =>
      held.comments
        .filter((c) => c.namespace === i.namespace && c.key === i.key)
        .toSorted((a, b) => a.seq - b.seq)
        .map((c, index): readonly [string, unknown] => [`comment ${index + 1} of ${i.namespace}/${i.key.toLowerCase()}`, { author: c.author, body: c.body }]),
    ),
  ];
  return new Map(rows.map(([name, fields]) => [name, JSON.stringify(fields)]));
};
// Every difference, by name only: a thing on one side and not the other, or on both with a field that differs.
export const differences = ({ source, restored }: Readonly<{ source: ReadonlyMap<string, string>; restored: ReadonlyMap<string, string> }>): readonly string[] => [
  ...[...source.keys()].filter((name) => !restored.has(name)).map((name) => `missing after restore: ${name}`),
  ...[...restored.keys()].filter((name) => !source.has(name)).map((name) => `only after restore: ${name}`),
  ...[...source].filter(([name, fields]) => restored.has(name) && restored.get(name) !== fields).map(([name]) => `differs: ${name}`),
];
