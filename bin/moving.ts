// What bin/move.ts does, less the files and the command line: an account moved whole from one deployment of this
// service to another (docs/production.md), dates, revisions and comment numbers included.
//
// Two exports of the account are needed. Archiving a namespace, which is how its writes are stopped, is itself a
// change to it: it moves the namespace's revision and its `updated_at`. So the namespaces are taken from an export
// made BEFORE the freeze, and the issues and comments from one made AFTER it. `planOf` puts the two together, and
// refuses when anything but the freeze happened between them.
//
// Nothing here touches the disk, so this runs wherever fetch does, a test included.
import { bool, int, maybe, object, str } from "../src/core/decode.ts";
import type { Option } from "../src/core/option.ts";
import { andThen, getOr, head, lookup, map, none, option, some } from "../src/core/option.ts";
import type { Result } from "../src/core/types.ts";
import { err, ok } from "../src/core/types.ts";
import type { Api, Got, Item } from "./transfer.ts";
import { errorCode, kindOf, pooled, request } from "./transfer.ts";

// ---- an export, item by item ----------------------------------------------------------------------------------
const textOf = (item: Item, field: string): string => getOr(andThen(lookup(item, field), str), "");
const countOf = (item: Item, field: string): number => getOr(andThen(lookup(item, field), int), 0);
const folded = (name: string): string => name.toLowerCase();
// What an item is called: one name for one thing, whatever casing it was made with.
export const named = (item: Item): string => {
  const on = `${textOf(item, "namespace")}/${folded(textOf(item, "key"))}`;
  const kind = kindOf(item);
  return kind === "namespace" ? `namespace ${folded(textOf(item, "name"))}` : kind === "comment" ? `comment ${countOf(item, "seq")} of ${on}` : `${kind} ${on}`;
};
type Whole = Readonly<{ id: string; namespaces: readonly Item[]; issues: readonly Item[]; comments: readonly Item[] }>;
export const wholeOf = (items: readonly Item[]): Result<Whole, string> => {
  const of = (kind: string): readonly Item[] => items.filter((item) => kindOf(item) === kind);
  const [namespaces, issues, comments] = [of("namespace"), of("issue"), of("comment")];
  const held = namespaces.length + issues.length + comments.length;
  const promised = getOr(map(head(of("end")), (end) => countOf(end, "items")), -1);
  const id = getOr(map(head(of("export")), (first) => textOf(first, "id")), "");
  return promised === held && id !== "" ? ok({ id, namespaces, issues, comments }) : err("it is not a whole export: finish it with bin/export.ts");
};

// ---- the plan ---------------------------------------------------------------------------------------------------
export type Plan = Readonly<{ import_id: string; namespaces: readonly Item[]; issues: readonly Item[]; comments: readonly Item[] }>;
// The freeze moves an active namespace's revision by exactly one and an archived one's not at all.
const frozenFrom = (before: Item, after: Item): boolean => countOf(after, "revision") === countOf(before, "revision") + (textOf(before, "state") === "active" ? 1 : 0);
export const planOf = ({ before, after }: Readonly<{ before: readonly Item[]; after: readonly Item[] }>): Result<Plan, readonly string[]> => {
  const [was, is] = [wholeOf(before), wholeOf(after)];
  const old = new Map((was.t === "ok" ? was.value.namespaces : []).map((item) => [named(item), item]));
  const now = new Map((is.t === "ok" ? is.value.namespaces : []).map((item) => [named(item), item]));
  const problems = [
    ...(was.t === "err" ? [`the export made before the freeze: ${was.error}`] : []),
    ...(is.t === "err" ? [`the export made after the freeze: ${is.error}`] : []),
    ...[...now.keys()].filter((name) => !old.has(name)).map((name) => `${name} was created after the first export`),
    ...[...old.keys()].filter((name) => !now.has(name)).map((name) => `${name} is not in the second export`),
    ...[...now].filter(([, item]) => textOf(item, "state") !== "archived").map(([name]) => `${name} was not archived when the second export was made`),
    ...[...now].filter(([name, item]) => getOr(map(option(old.get(name)), (first) => !frozenFrom(first, item)), false)).map(([name]) => `${name} changed between the two exports by more than the freeze`),
  ];
  return was.t === "ok" && is.t === "ok" && problems.length === 0 ? ok({ import_id: is.value.id, namespaces: was.value.namespaces, issues: is.value.issues, comments: is.value.comments }) : err(problems);
};

// One export of an account that goes on taking writes, for a rehearsal: how long the move takes, and that it comes
// out the same. Never for the move itself, which would lose what is written after the export.
export const rehearsalOf = (export_items: readonly Item[]): Result<Plan, readonly string[]> => {
  const whole = wholeOf(export_items);
  return whole.t === "ok" ? ok({ import_id: whole.value.id, namespaces: whole.value.namespaces, issues: whole.value.issues, comments: whole.value.comments }) : err([`--before: ${whole.error}`]);
};

// ---- the freeze, and its undoing ----------------------------------------------------------------------------------
// Every namespace that was active in the export made before the freeze, archived (`on`) or put back. Archiving
// carries If-Match with the revision that export holds, so a namespace somebody changed since is refused, not frozen
// unnoticed. Sent again after it worked, it answers 412: the namespace is asked whether that is why.
export const freeze = async ({ api, before, on }: Readonly<{ api: Api; before: Whole; on: boolean }>): Promise<readonly string[]> => {
  const active = before.namespaces.filter((item) => textOf(item, "state") === "active");
  const done = await pooled({
    items: active,
    at_once: 4,
    work: async (item) => {
      const path = `/v1/namespaces/${encodeURIComponent(textOf(item, "name"))}`;
      const got = await request({ api, method: "PATCH", path, body: some({ archived: on }), headers: on ? { "if-match": `"${countOf(item, "revision")}"` } : {} });
      const now = got.status === 412 ? await request({ api, method: "GET", path, body: none, headers: {} }) : got;
      const already = getOr(map(andThen(now.body, object({ state: str, revision: int })), (n) => n.state === "archived" && n.revision === countOf(item, "revision") + 1), false);
      return got.status === 200 || already ? [] : [`${named(item)}: ${got.status} ${errorCode(got)}${got.status === 412 ? ": it changed after the first export, so make that export again" : ""}`];
    },
  });
  return done.flat();
};

// ---- the import ---------------------------------------------------------------------------------------------------
// Where an account lives: its jurisdiction and location hint, as its tokens carry them. "" is none. It is part of
// the address of everything the account holds, so every request that names the account by its ID says it.
export type Home = Readonly<{ jurisdiction: string; location_hint: string }>;
const stated = (home: Home): readonly (readonly [string, string])[] => Object.entries(home).filter(([, value]) => value !== "");
const asQuery = (home: Home): string => (stated(home).length === 0 ? "" : `?${new URLSearchParams(Object.fromEntries(stated(home))).toString()}`);
// Any token can say it of its own account.
export const homeOf = async (api: Api): Promise<Option<Home>> => {
  const got = await request({ api, method: "GET", path: "/v1/tokens/self", body: none, headers: {} });
  return map(andThen(got.body, object({ jurisdiction: maybe(str), location_hint: maybe(str) })), (b) => ({ jurisdiction: getOr(b.jurisdiction, ""), location_hint: getOr(b.location_hint, "") }));
};

// The account to move into. `api` holds an operator's token. The same name, home and import make the same account.
export const accountFor = async ({ api, name, home, key }: Readonly<{ api: Api; name: string; home: Home; key: string }>): Promise<Option<string>> => {
  const got = await request({ api, method: "POST", path: "/v1/accounts", body: some({ name, ...Object.fromEntries(stated(home)) }), headers: { "idempotency-key": key } });
  return map(andThen(got.body, object({ account_id: str })), (b) => b.account_id);
};

// Comments go in as many to a request as fit: 100, and well inside the service's 1 MiB of body.
const COMMENTS = 100;
const COMMENT_BYTES = 700_000;
const sizeOf = (item: Item): number => new TextEncoder().encode(JSON.stringify(item)).byteLength;
export const batches = (comments: readonly Item[]): readonly (readonly Item[])[] =>
  comments.reduce<{ readonly out: readonly (readonly Item[])[]; readonly bytes: number }>(
    ({ out, bytes }, comment) => {
      const size = sizeOf(comment);
      const last = getOr(option(out.at(-1)), []);
      const fits = last.length > 0 && last.length < COMMENTS && bytes + size <= COMMENT_BYTES;
      return fits ? { out: [...out.slice(0, -1), [...last, comment]], bytes: bytes + size } : { out: [...out, [comment]], bytes: size };
    },
    { out: [], bytes: 0 },
  ).out;
const given = (item: Item, fields: readonly string[]): Item => Object.fromEntries(fields.flatMap((field) => getOr<readonly (readonly [string, unknown])[]>(map(lookup(item, field), (value) => [[field, value]]), [])));
const NAMESPACE = ["name", "creator", "created_at", "updated_at", "revision", "jurisdiction", "location_hint"];
const ISSUE = ["namespace", "key", "title", "body", "state", "labels", "assignee", "creator", "comment_count", "created_at", "updated_at", "revision"];
const COMMENT = ["seq", "author", "body", "created_at", "updated_at"];

// `already`: namespaces an earlier run of the same import had finished.
export type Moved = Readonly<{ namespaces: number; already: number; issues: number; comments: number; failures: readonly string[] }>;
export const importPlan = async ({ api, account_id, home, plan, at_once }: Readonly<{ api: Api; account_id: string; home: Home; plan: Plan; at_once: number }>): Promise<Moved> => {
  const step = (body: Item): Promise<Got> => request({ api, method: "POST", path: `/v1/accounts/${account_id}/import${asQuery(home)}`, body: some({ ...body, import_id: plan.import_id }), headers: {} });
  const failure = (what: string, got: Got): readonly string[] => (got.status === 200 ? [] : [`${what}: ${got.status} ${errorCode(got)}`]);
  const commentsOf = Map.groupBy(plan.comments, (comment) => `issue ${textOf(comment, "namespace")}/${folded(textOf(comment, "key"))}`);
  // A namespace this import has finished already takes nothing more, and needs nothing more: it is left alone.
  const spaces = await pooled({
    items: plan.namespaces,
    at_once,
    work: async (item) => {
      const got = await step({ step: "namespace", ...given(item, NAMESPACE) });
      return { item, failures: failure(named(item), got), finished: getOr(map(andThen(got.body, object({ finished: bool })), (b) => b.finished), false) };
    },
  });
  const begun = spaces.flatMap((space) => space.failures);
  const open = spaces.filter((space) => !space.finished).map((space) => space.item);
  const inOpen = (item: Item): boolean => open.some((space) => folded(textOf(space, "name")) === folded(textOf(item, "namespace")));
  const issues =
    begun.length > 0
      ? []
      : await pooled({
          items: plan.issues.filter(inOpen),
          at_once,
          work: async (issue): Promise<Readonly<{ comments: number; failures: readonly string[] }>> => {
            const comments = getOr(option(commentsOf.get(named(issue))), []);
            // The number the next comment takes. An export does not say which numbers were given to comments removed
            // from the end, so one of those can be given again.
            const next = Math.max(0, ...comments.map((comment) => countOf(comment, "seq"))) + 1;
            const made = failure(named(issue), await step({ step: "issue", ...given(issue, ISSUE), next_comment_seq: next }));
            return batches(made.length > 0 ? [] : comments).reduce<Promise<Readonly<{ comments: number; failures: readonly string[] }>>>(
              async (before, batch) => {
                const sum = await before;
                const got = await step({ step: "comments", namespace: textOf(issue, "namespace"), key: textOf(issue, "key"), comments: batch.map((comment) => given(comment, COMMENT)) });
                const bad = failure(`${batch.length} comments of ${named(issue)}`, got);
                return { comments: sum.comments + (bad.length === 0 ? batch.length : 0), failures: [...sum.failures, ...bad] };
              },
              Promise.resolve({ comments: 0, failures: made }),
            );
          },
        });
  const failures = [...begun, ...issues.flatMap((issue) => issue.failures)];
  // Finished only when all of it is there: until then no namespace of it is listed or takes a write.
  const finished = failures.length > 0 ? [] : (await pooled({ items: open, at_once, work: async (item) => failure(`finishing ${named(item)}`, await step({ step: "finish", namespace: textOf(item, "name"), state: textOf(item, "state") })) })).flat();
  return {
    namespaces: begun.length > 0 ? 0 : open.length,
    already: spaces.length - open.length,
    issues: issues.filter((issue) => issue.failures.length === 0).length,
    comments: issues.reduce((sum, issue) => sum + issue.comments, 0),
    failures: [...failures, ...finished],
  };
};

// ---- the comparison -----------------------------------------------------------------------------------------------
// Every field of every thing the export holds, the plan against an export of the account it was moved into. Nothing
// is left out: a difference in a date or a revision is a difference.
const fieldsThatDiffer = (a: Item, b: Item): readonly string[] => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((field) => JSON.stringify(a[field]) !== JSON.stringify(b[field])).toSorted();
export const differencesFrom = (plan: Plan, moved: readonly Item[]): readonly string[] => {
  const whole = wholeOf(moved);
  const want = new Map([...plan.namespaces, ...plan.issues, ...plan.comments].map((item) => [named(item), item]));
  const have = new Map((whole.t === "ok" ? [...whole.value.namespaces, ...whole.value.issues, ...whole.value.comments] : []).map((item) => [named(item), item]));
  return [
    ...(whole.t === "err" ? [`the export of the new account: ${whole.error}`] : []),
    ...[...want.keys()].filter((name) => !have.has(name)).map((name) => `missing: ${name}`),
    ...[...have.keys()].filter((name) => !want.has(name)).map((name) => `not in the source: ${name}`),
    ...[...want].flatMap(([name, item]) => getOr(map(option(have.get(name)), (other) => fieldsThatDiffer(item, other).map((field) => `differs: ${name}, ${field}`)), [])),
  ];
};
export const sizeOfPlan = (plan: Plan): string => `${plan.namespaces.length} namespaces, ${plan.issues.length} issues, ${plan.comments.length} comments`;
