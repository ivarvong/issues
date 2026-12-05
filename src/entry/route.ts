// The HTTP surface as data: every endpoint is one row, and a request becomes one tagged Route.
// Names are validated and folded here, by core/names.ts, before anything is addressed.
import { intOf } from "../core/decode.ts";
import * as names from "../core/names.ts";
import type { Key, Ns, Resource } from "../core/names.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, head, lookup, map, none, some, somes } from "../core/option.ts";
import type { Action } from "../core/token.ts";

type IssueRef = Readonly<{ ns: Ns; key: Key; display_key: string }>;

export type Route =
  | Readonly<{ t: "token_mint" }>
  | Readonly<{ t: "token_revoke" }>
  | Readonly<{ t: "ns_list" }>
  | Readonly<{ t: "ns_create"; ns: Ns; display_name: string }>
  | Readonly<{ t: "ns_get"; ns: Ns }>
  | Readonly<{ t: "ns_patch"; ns: Ns }>
  | Readonly<{ t: "ns_audit"; ns: Ns }>
  | Readonly<{ t: "issue_list"; ns: Ns }>
  | Readonly<{ t: "issue_post"; ns: Ns }>
  | (Readonly<{ t: "issue_put" }> & IssueRef)
  | (Readonly<{ t: "issue_get" }> & IssueRef)
  | (Readonly<{ t: "issue_patch" }> & IssueRef)
  | (Readonly<{ t: "comment_list" }> & IssueRef)
  | (Readonly<{ t: "comment_add" }> & IssueRef)
  | (Readonly<{ t: "comment_edit"; seq: number }> & IssueRef)
  | (Readonly<{ t: "comment_remove"; seq: number }> & IssueRef)
  | Readonly<{ t: "invalid_name" }>
  | Readonly<{ t: "wrong_method"; allow: readonly string[] }>
  | Readonly<{ t: "unknown" }>;

type Vars = Readonly<Record<string, string>>;
const v = (vars: Vars, k: string): string => getOr(lookup(vars, k), "");
const inNs = (vars: Vars, make: (ns: Ns) => Route): Option<Route> => map(names.ns(v(vars, "ns")), make);
const onIssue = (vars: Vars, make: (ref: IssueRef) => Route): Option<Route> =>
  andThen(names.ns(v(vars, "ns")), (ns) => map(names.key(v(vars, "key")), (key) => make({ ns, key, display_key: v(vars, "key") })));
const onComment = (vars: Vars, make: (ref: IssueRef, seq: number) => Route): Option<Route> =>
  andThen(intOf(v(vars, "seq")), (seq) => onIssue(vars, (ref) => make(ref, seq)));

const ISSUE = "/v1/namespaces/:ns/issues/:key";
const table: readonly Readonly<{ method: string; pattern: string; make: (vars: Vars) => Option<Route> }>[] = [
  { method: "POST", pattern: "/v1/tokens", make: () => some({ t: "token_mint" }) },
  { method: "POST", pattern: "/v1/tokens/revoke", make: () => some({ t: "token_revoke" }) },
  { method: "GET", pattern: "/v1/namespaces", make: () => some({ t: "ns_list" }) },
  { method: "PUT", pattern: "/v1/namespaces/:ns", make: (x) => inNs(x, (ns) => ({ t: "ns_create", ns, display_name: v(x, "ns") })) },
  { method: "GET", pattern: "/v1/namespaces/:ns", make: (x) => inNs(x, (ns) => ({ t: "ns_get", ns })) },
  { method: "PATCH", pattern: "/v1/namespaces/:ns", make: (x) => inNs(x, (ns) => ({ t: "ns_patch", ns })) },
  { method: "GET", pattern: "/v1/namespaces/:ns/audit", make: (x) => inNs(x, (ns) => ({ t: "ns_audit", ns })) },
  { method: "GET", pattern: "/v1/namespaces/:ns/issues", make: (x) => inNs(x, (ns) => ({ t: "issue_list", ns })) },
  { method: "POST", pattern: "/v1/namespaces/:ns/issues", make: (x) => inNs(x, (ns) => ({ t: "issue_post", ns })) },
  { method: "PUT", pattern: ISSUE, make: (x) => onIssue(x, (ref) => ({ t: "issue_put", ...ref })) },
  { method: "GET", pattern: ISSUE, make: (x) => onIssue(x, (ref) => ({ t: "issue_get", ...ref })) },
  { method: "PATCH", pattern: ISSUE, make: (x) => onIssue(x, (ref) => ({ t: "issue_patch", ...ref })) },
  { method: "GET", pattern: `${ISSUE}/comments`, make: (x) => onIssue(x, (ref) => ({ t: "comment_list", ...ref })) },
  { method: "POST", pattern: `${ISSUE}/comments`, make: (x) => onIssue(x, (ref) => ({ t: "comment_add", ...ref })) },
  { method: "PATCH", pattern: `${ISSUE}/comments/:seq`, make: (x) => onComment(x, (ref, seq) => ({ t: "comment_edit", seq, ...ref })) },
  { method: "DELETE", pattern: `${ISSUE}/comments/:seq`, make: (x) => onComment(x, (ref, seq) => ({ t: "comment_remove", seq, ...ref })) },
];

// Segment-wise match: a literal must be equal, a `:name` captures.
const capture = (pattern: string, path: string): Option<Vars> => {
  const want = pattern.split("/");
  const got = path.split("/");
  const pairs = want.map((w, i) => ({ w, g: getOr(head(got.slice(i)), "") }));
  return want.length === got.length && pairs.every(({ w, g }) => (w.startsWith(":") ? g !== "" : w === g))
    ? some(Object.fromEntries(pairs.filter(({ w }) => w.startsWith(":")).map(({ w, g }) => [w.slice(1), g] as const)))
    : none;
};

export const route = (method: string, path: string): Route => {
  const hits = somes(table.filter((row) => row.method === method).map((row) => map(capture(row.pattern, path), row.make)));
  // A path that exists under other methods answers 405 with the methods it does accept.
  const allow = table.filter((row) => capture(row.pattern, path).t === "some").map((row) => row.method);
  return getOr<Route>(
    map(head(hits), (made) => getOr<Route>(made, { t: "invalid_name" })),
    allow.length > 0 ? { t: "wrong_method", allow } : { t: "unknown" },
  );
};

export type Op =
  | "issue.create"
  | "issue.get"
  | "issue.patch"
  | "comment.add"
  | "comment.edit"
  | "comment.remove"
  | "comment.list"
  | "issue.list"
  | "ns.create"
  | "ns.get"
  | "ns.patch"
  | "ns.list"
  | "ns.audit"
  | "token.mint"
  | "token.revoke"
  | "none";

// What each endpoint is called in telemetry, which action it needs, and which resource it is about.
export type Need = Readonly<{ op: Op; action: Action; resource: Resource }>;
const account: Resource = { t: "account" };

export const need = (r: Route): Need => {
  switch (r.t) {
    case "token_mint":
      return { op: "token.mint", action: "mint", resource: account };
    case "token_revoke":
      return { op: "token.revoke", action: "admin", resource: account };
    case "ns_list":
      return { op: "ns.list", action: "read", resource: account };
    case "ns_create":
      return { op: "ns.create", action: "admin", resource: { t: "ns", ns: r.ns } };
    case "ns_get":
      return { op: "ns.get", action: "read", resource: { t: "ns", ns: r.ns } };
    case "ns_patch":
      return { op: "ns.patch", action: "admin", resource: { t: "ns", ns: r.ns } };
    case "ns_audit":
      return { op: "ns.audit", action: "admin", resource: { t: "ns", ns: r.ns } };
    case "issue_list":
      return { op: "issue.list", action: "read", resource: { t: "ns", ns: r.ns } };
    case "issue_post":
      return { op: "issue.create", action: "write", resource: { t: "ns", ns: r.ns } };
    case "issue_put":
      return { op: "issue.create", action: "write", resource: { t: "issue", ns: r.ns, key: r.key } };
    case "issue_get":
      return { op: "issue.get", action: "read", resource: { t: "issue", ns: r.ns, key: r.key } };
    case "issue_patch":
      return { op: "issue.patch", action: "write", resource: { t: "issue", ns: r.ns, key: r.key } };
    case "comment_list":
      return { op: "comment.list", action: "read", resource: { t: "issue", ns: r.ns, key: r.key } };
    case "comment_add":
      return { op: "comment.add", action: "write", resource: { t: "issue", ns: r.ns, key: r.key } };
    case "comment_edit":
      return { op: "comment.edit", action: "write", resource: { t: "issue", ns: r.ns, key: r.key } };
    case "comment_remove":
      return { op: "comment.remove", action: "write", resource: { t: "issue", ns: r.ns, key: r.key } };
    case "invalid_name":
    case "wrong_method":
    case "unknown":
      return { op: "none", action: "read", resource: account };
  }
};
