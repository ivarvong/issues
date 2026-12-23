// The operator's import (docs/production.md): one step of it, as data. An export's items go back in as they
// came out, times and revisions included, which no other request can do. Off unless the deploy says IMPORT=on.
//
//   {"step": "namespace", …}   the namespace, made archived and unlisted, so that nothing but the import writes to it
//   {"step": "issue", …}       one issue of it
//   {"step": "comments", …}    comments of one issue, as many as fit a request
//   {"step": "finish", …}      the namespace takes the state it had, and is listed
//
// Every step carries the import's own id, may be sent again, and overwrites nothing: what another import made,
// or anything a normal write has touched since, is refused. The gateway performs the step (`importStep` there).
import { array, int, object, oneOf, str } from "../core/decode.ts";
import * as names from "../core/names.ts";
import type { Key, Namespace } from "../core/names.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, map, match } from "../core/option.ts";
import type { Result } from "../core/types.ts";
import { err, ok } from "../core/types.ts";
import * as T from "../core/token.ts";
import type { ImportIssue, ImportedComment } from "../do/issue.ts";
import type { ImportNamespace } from "../do/namespace.ts";
import type { Refusal } from "./check.ts";
import { fields, orNull, required } from "./check.ts";
import { RULE, bodyOk, commentOk, isIsoTime, labelsOk, person, titleOk } from "./rules.ts";

type Placeless<T> = Omit<T, "account_id" | "namespace_id" | "hash" | "shards">;
export type Step =
  | Readonly<{ t: "namespace"; namespace: Namespace; body: Placeless<ImportNamespace> }>
  | Readonly<{ t: "issue"; namespace: Namespace; key: Key; body: Placeless<ImportIssue> }>
  | Readonly<{ t: "comments"; namespace: Namespace; key: Key; token: string; comments: readonly ImportedComment[] }>
  | Readonly<{ t: "finish"; namespace: Namespace; token: string; archived: boolean }>;

const TIME = "must be an ISO 8601 timestamp such as 2026-12-05T18:00:00.000Z";
const COUNT = "must be a whole number, 0 or more";
const NUMBER = "must be a whole number, 1 or more";
const NAME = "must be a name this API allows";
const counted = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;
const numbered = (n: number): boolean => Number.isSafeInteger(n) && n >= 1;
const isNamespace = (s: string): boolean => names.namespace(s).t === "some";
const isKey = (s: string): boolean => names.key(s).t === "some";

const common = {
  step: required(str, "must be a step of an import"),
  import_id: required(str, "must be 8 to 64 characters from A-Z a-z 0-9 -", (s) => /^[A-Za-z0-9-]{8,64}$/.test(s)),
};
const lived = {
  creator: required(str, RULE.person, person),
  created_at: required(str, TIME, isIsoTime),
  updated_at: required(str, TIME, isIsoTime),
  revision: required(int, NUMBER, numbered),
};
const namespaceSpec = fields({
  ...common,
  ...lived,
  name: required(str, NAME, isNamespace),
  jurisdiction: orNull(oneOf(T.JURISDICTIONS), `must be null or one of ${T.JURISDICTIONS.join(", ")}`),
  location_hint: orNull(oneOf(T.LOCATIONS), `must be null or one of ${T.LOCATIONS.join(", ")}`),
});
const issueSpec = fields({
  ...common,
  ...lived,
  namespace: required(str, NAME, isNamespace),
  key: required(str, NAME, isKey),
  title: required(str, RULE.title, titleOk),
  body: required(str, RULE.body, bodyOk),
  state: required(oneOf(["open", "closed"]), RULE.state),
  labels: required(array(str), RULE.labels, labelsOk),
  assignee: orNull(str, `${RULE.person}, or null`, person),
  comment_count: required(int, COUNT, counted),
  next_comment_seq: required(int, NUMBER, numbered),
});
const commentOf = object({ seq: int, author: str, body: str, created_at: str, updated_at: str });
const MAX_COMMENTS = 100;
const commentsSpec = fields({
  ...common,
  namespace: required(str, NAME, isNamespace),
  key: required(str, NAME, isKey),
  comments: required(array(commentOf), `must be a list of 1 to ${MAX_COMMENTS} comments as exported: seq, author, body, created_at, updated_at`, (cs) =>
    cs.length >= 1 && cs.length <= MAX_COMMENTS && cs.every((c) => numbered(c.seq) && person(c.author) && commentOk(c.body) && isIsoTime(c.created_at) && isIsoTime(c.updated_at)),
  ),
});
const finishSpec = fields({ ...common, namespace: required(str, NAME, isNamespace), state: required(oneOf(["active", "archived"]), 'must be "active" or "archived"') });

const tokenOf = (import_id: string): string => `import:${import_id}`;
const unnamed = err<Refusal>({ reason: "name malformed", message: `a name in this step ${NAME}` });
const made = (step: Option<Step>): Result<Step, Refusal> => match(step, { some: (s): Result<Step, Refusal> => ok(s), none: () => unnamed });
const on = (namespace: string, key: string): Option<Readonly<{ namespace: Namespace; key: Key }>> => andThen(names.namespace(namespace), (n) => map(names.key(key), (k) => ({ namespace: n, key: k })));
const then = <A>(r: Result<A, Refusal>, f: (a: A) => Option<Step>): Result<Step, Refusal> => (r.t === "err" ? r : made(f(r.value)));

const STEPS = ["namespace", "issue", "comments", "finish"] as const;
export const stepOf = (body: Option<unknown>): Result<Step, Refusal> => {
  const kind = map(andThen(body, object({ step: oneOf(STEPS) })), (s) => s.step);
  const which = kind.t === "some" ? kind.value : "none";
  switch (which) {
    case "none":
      return err({ reason: "step missing", message: `\`step\` must be one of ${STEPS.join(", ")}` });
    case "namespace":
      return then(namespaceSpec(body), (b) =>
        map(names.namespace(b.name), (namespace): Step => ({
          t: "namespace",
          namespace,
          body: { namespace, display_name: b.name, token: tokenOf(b.import_id), creator: b.creator, created_at: Date.parse(b.created_at), updated_at: Date.parse(b.updated_at), revision: b.revision, place: { jurisdiction: getOr(b.jurisdiction, ""), location_hint: getOr(b.location_hint, "") } },
        })),
      );
    case "issue":
      return then(issueSpec(body), (b) =>
        map(on(b.namespace, b.key), ({ namespace, key }): Step => ({
          t: "issue",
          namespace,
          key,
          body: { namespace, key, display_key: b.key, token: tokenOf(b.import_id), creator: b.creator, created_at: Date.parse(b.created_at), updated_at: Date.parse(b.updated_at), revision: b.revision, title: b.title, body: b.body, state: b.state, labels: b.labels, assignee: b.assignee, comment_count: b.comment_count, next_comment_seq: b.next_comment_seq },
        })),
      );
    case "comments":
      return then(commentsSpec(body), (b) =>
        map(on(b.namespace, b.key), ({ namespace, key }): Step => ({
          t: "comments",
          namespace,
          key,
          token: tokenOf(b.import_id),
          comments: b.comments.map((c) => ({ ...c, created_at: Date.parse(c.created_at), updated_at: Date.parse(c.updated_at) })),
        })),
      );
    case "finish":
      return then(finishSpec(body), (b) => map(names.namespace(b.namespace), (namespace): Step => ({ t: "finish", namespace, token: tokenOf(b.import_id), archived: b.state === "archived" })));
  }
};
