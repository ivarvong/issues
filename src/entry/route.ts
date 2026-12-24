// The HTTP surface as data: every endpoint is one row, and a request becomes one tagged Route.
// Names are validated and folded here, by core/names.ts, before anything is addressed.
import * as names from "../core/names.ts";
import type { Key, Namespace, Resource } from "../core/names.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, head, lookup, map, match, none, some, somes, when } from "../core/option.ts";
import type { Action } from "../core/token.ts";

type IssueRef = Readonly<{ namespace: Namespace; key: Key; display_key: string }>;

export type Route =
  | Readonly<{ t: "token_mint" }>
  | Readonly<{ t: "token_revoke" }>
  // What the presented token is: its own claims. Any valid token may ask.
  | Readonly<{ t: "token_self" }>
  // Every unexpired token minted in the account.
  | Readonly<{ t: "token_list" }>
  // The operator's account endpoints. `account_id` is as typed: the handler validates it.
  | Readonly<{ t: "account_create" }>
  | Readonly<{ t: "account_import"; account_id: string }>
  | Readonly<{ t: "namespace_audit"; account_id: string; namespace: Namespace }>
  // The operator's flag endpoints (docs/flags.md).
  | Readonly<{ t: "flags_get" }>
  | Readonly<{ t: "flags_put" }>
  | Readonly<{ t: "overrides_get"; account_id: string }>
  | Readonly<{ t: "overrides_put"; account_id: string }>
  // The operator's fault-rule endpoints (docs/chaos.md). DELETE is the kill switch.
  | Readonly<{ t: "faults_get" }>
  | Readonly<{ t: "faults_put" }>
  | Readonly<{ t: "faults_kill" }>
  | Readonly<{ t: "account_export" }>
  | Readonly<{ t: "namespace_list" }>
  | Readonly<{ t: "namespace_create"; namespace: Namespace; display_name: string }>
  | Readonly<{ t: "namespace_get"; namespace: Namespace }>
  | Readonly<{ t: "namespace_patch"; namespace: Namespace }>
  | Readonly<{ t: "issue_list"; namespace: Namespace }>
  | Readonly<{ t: "issue_post"; namespace: Namespace }>
  | (Readonly<{ t: "issue_put" }> & IssueRef)
  | (Readonly<{ t: "issue_get" }> & IssueRef)
  | (Readonly<{ t: "issue_patch" }> & IssueRef)
  | (Readonly<{ t: "comment_list" }> & IssueRef)
  | (Readonly<{ t: "comment_add" }> & IssueRef)
  | (Readonly<{ t: "comment_edit"; seq: number }> & IssueRef)
  | (Readonly<{ t: "comment_remove"; seq: number }> & IssueRef)
  | Readonly<{ t: "invalid_name" }>
  | Readonly<{ t: "invalid_seq" }>
  | Readonly<{ t: "wrong_method"; allow: readonly string[] }>
  | Readonly<{ t: "unknown" }>;

type Vars = Readonly<Record<string, string>>;
const v = (vars: Vars, k: string): string => getOr(lookup(vars, k), "");
const inNamespace = (vars: Vars, make: (namespace: Namespace) => Route): Option<Route> => map(names.namespace(v(vars, "namespace")), make);
const onIssue = (vars: Vars, make: (ref: IssueRef) => Route): Option<Route> =>
  andThen(names.namespace(v(vars, "namespace")), (namespace) => map(names.key(v(vars, "key")), (key) => make({ namespace, key, display_key: v(vars, "key") })));
// A comment has one address: its seq in plain digits, 1 or more, with no sign and no leading zero. Every
// other spelling (-1, +1, 01, 1.0, 1e0, 0) is refused the same way, never read as some other comment.
const seqOf = (text: string): Option<number> => andThen(when(/^[1-9][0-9]*$/.test(text), () => Number(text)), (seq) => when(Number.isSafeInteger(seq), () => seq));
const onComment = (vars: Vars, make: (ref: IssueRef, seq: number) => Route): Option<Route> =>
  match(seqOf(v(vars, "seq")), { some: (seq) => onIssue(vars, (ref) => make(ref, seq)), none: () => some<Route>({ t: "invalid_seq" }) });

const ISSUE = "/v1/namespaces/:namespace/issues/:key";
// Exported for bin/checkout.ts, which fails when an endpoint here has no check there.
export const table: readonly Readonly<{ method: string; pattern: string; make: (vars: Vars) => Option<Route> }>[] = [
  { method: "POST", pattern: "/v1/tokens", make: () => some({ t: "token_mint" }) },
  { method: "POST", pattern: "/v1/tokens/revoke", make: () => some({ t: "token_revoke" }) },
  { method: "GET", pattern: "/v1/tokens", make: () => some({ t: "token_list" }) },
  { method: "GET", pattern: "/v1/tokens/self", make: () => some({ t: "token_self" }) },
  { method: "GET", pattern: "/v1/flags", make: () => some({ t: "flags_get" }) },
  { method: "PUT", pattern: "/v1/flags", make: () => some({ t: "flags_put" }) },
  { method: "GET", pattern: "/v1/faults", make: () => some({ t: "faults_get" }) },
  { method: "PUT", pattern: "/v1/faults", make: () => some({ t: "faults_put" }) },
  { method: "DELETE", pattern: "/v1/faults", make: () => some({ t: "faults_kill" }) },
  { method: "POST", pattern: "/v1/accounts", make: () => some({ t: "account_create" }) },
  { method: "GET", pattern: "/v1/accounts/:account_id/flags", make: (x) => some({ t: "overrides_get", account_id: v(x, "account_id") }) },
  { method: "PUT", pattern: "/v1/accounts/:account_id/flags", make: (x) => some({ t: "overrides_put", account_id: v(x, "account_id") }) },
  { method: "POST", pattern: "/v1/accounts/:account_id/import", make: (x) => some({ t: "account_import", account_id: v(x, "account_id") }) },
  { method: "GET", pattern: "/v1/accounts/:account_id/namespaces/:namespace/audit", make: (x) => inNamespace(x, (namespace) => ({ t: "namespace_audit", account_id: v(x, "account_id"), namespace })) },
  { method: "GET", pattern: "/v1/export", make: () => some({ t: "account_export" }) },
  { method: "GET", pattern: "/v1/namespaces", make: () => some({ t: "namespace_list" }) },
  { method: "PUT", pattern: "/v1/namespaces/:namespace", make: (x) => inNamespace(x, (namespace) => ({ t: "namespace_create", namespace, display_name: v(x, "namespace") })) },
  { method: "GET", pattern: "/v1/namespaces/:namespace", make: (x) => inNamespace(x, (namespace) => ({ t: "namespace_get", namespace })) },
  { method: "PATCH", pattern: "/v1/namespaces/:namespace", make: (x) => inNamespace(x, (namespace) => ({ t: "namespace_patch", namespace })) },
  { method: "GET", pattern: "/v1/namespaces/:namespace/issues", make: (x) => inNamespace(x, (namespace) => ({ t: "issue_list", namespace })) },
  { method: "POST", pattern: "/v1/namespaces/:namespace/issues", make: (x) => inNamespace(x, (namespace) => ({ t: "issue_post", namespace })) },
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
  | "namespace.create"
  | "namespace.get"
  | "namespace.patch"
  | "namespace.list"
  | "namespace.audit"
  | "account.create"
  | "account.import"
  | "account.export"
  | "token.mint"
  | "token.revoke"
  | "token.self"
  | "token.list"
  | "flags.get"
  | "flags.put"
  | "overrides.get"
  | "overrides.put"
  | "faults.get"
  | "faults.put"
  | "faults.kill"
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
    // Needs no action: a token may always see itself. The gateway answers it before any action is checked.
    case "token_self":
      return { op: "token.self", action: "read", resource: account };
    case "token_list":
      return { op: "token.list", action: "admin", resource: account };
    // Operator only: no token's actions reach these, whatever `action` says here.
    case "flags_get":
      return { op: "flags.get", action: "admin", resource: account };
    case "flags_put":
      return { op: "flags.put", action: "admin", resource: account };
    case "overrides_get":
      return { op: "overrides.get", action: "admin", resource: account };
    case "overrides_put":
      return { op: "overrides.put", action: "admin", resource: account };
    case "account_create":
      return { op: "account.create", action: "admin", resource: account };
    case "account_import":
      return { op: "account.import", action: "admin", resource: account };
    case "namespace_audit":
      return { op: "namespace.audit", action: "admin", resource: account };
    case "faults_get":
      return { op: "faults.get", action: "admin", resource: account };
    case "faults_put":
      return { op: "faults.put", action: "admin", resource: account };
    case "faults_kill":
      return { op: "faults.kill", action: "admin", resource: account };
    // Everything the account owns: only a token that reads the whole account (scope `*`) covers it.
    case "account_export":
      return { op: "account.export", action: "read", resource: account };
    case "namespace_list":
      return { op: "namespace.list", action: "read", resource: account };
    case "namespace_create":
      return { op: "namespace.create", action: "admin", resource: { t: "namespace", namespace: r.namespace } };
    case "namespace_get":
      return { op: "namespace.get", action: "read", resource: { t: "namespace", namespace: r.namespace } };
    case "namespace_patch":
      return { op: "namespace.patch", action: "admin", resource: { t: "namespace", namespace: r.namespace } };
    case "issue_list":
      return { op: "issue.list", action: "read", resource: { t: "namespace", namespace: r.namespace } };
    case "issue_post":
      return { op: "issue.create", action: "write", resource: { t: "namespace", namespace: r.namespace } };
    case "issue_put":
      return { op: "issue.create", action: "write", resource: { t: "issue", namespace: r.namespace, key: r.key } };
    case "issue_get":
      return { op: "issue.get", action: "read", resource: { t: "issue", namespace: r.namespace, key: r.key } };
    case "issue_patch":
      return { op: "issue.patch", action: "write", resource: { t: "issue", namespace: r.namespace, key: r.key } };
    case "comment_list":
      return { op: "comment.list", action: "read", resource: { t: "issue", namespace: r.namespace, key: r.key } };
    case "comment_add":
      return { op: "comment.add", action: "write", resource: { t: "issue", namespace: r.namespace, key: r.key } };
    case "comment_edit":
      return { op: "comment.edit", action: "write", resource: { t: "issue", namespace: r.namespace, key: r.key } };
    case "comment_remove":
      return { op: "comment.remove", action: "write", resource: { t: "issue", namespace: r.namespace, key: r.key } };
    case "invalid_name":
    case "invalid_seq":
    case "wrong_method":
    case "unknown":
      return { op: "none", action: "read", resource: account };
  }
};
