// The HTTP edge: the public JSON shapes. Options become JSON nulls here and nowhere else.
import type { Comment, Live } from "../core/entity.ts";
import type { Option } from "../core/option.ts";
import { last, map, none, nullable, some } from "../core/option.ts";
import type { Claims, Minted, Revocation } from "../core/token.ts";
import type { Row } from "../core/types.ts";

export const iso = (ms: number): string => new Date(ms).toISOString();

type Json = Readonly<Record<string, unknown>>;

// `namespace`: what the request called the issue's namespace. The issue holds only its namespace's ID and, as a
// label, the name from the day it was created, which is not an answer.
export const issueJson = ({ live: l, namespace }: Readonly<{ live: Live; namespace: string }>): Json =>
  l.data.t === "issue"
    ? {
        key: l.identity.display,
        namespace,
        title: l.data.title,
        body: l.data.body,
        state: l.data.state,
        labels: l.data.labels,
        assignee: nullable(l.data.assignee),
        creator: l.identity.creator,
        comment_count: l.data.comment_count,
        created_at: iso(l.identity.created_at),
        updated_at: iso(l.updated_at),
        revision: l.sync.revision,
      }
    : namespaceJson(l);

export const namespaceJson = (l: Live): Json => ({
  name: l.identity.display,
  state: l.data.t === "namespace" && l.data.archived ? "archived" : "active",
  // Where this namespace's issues live. null: not set.
  jurisdiction: nullable(l.data.t === "namespace" && l.data.place.jurisdiction !== "" ? some<string>(l.data.place.jurisdiction) : none),
  location_hint: nullable(l.data.t === "namespace" && l.data.place.location_hint !== "" ? some<string>(l.data.place.location_hint) : none),
  creator: l.identity.creator,
  created_at: iso(l.identity.created_at),
  updated_at: iso(l.updated_at),
  revision: l.sync.revision,
});

// A list item is the derived row: everything but the body.
export const issueRowJson = (namespace: string, r: Row): unknown => ({
  key: r.display_id,
  namespace,
  title: r.title,
  state: r.state,
  labels: r.labels,
  assignee: nullable(r.assignee),
  creator: r.creator,
  comment_count: r.comment_count,
  created_at: iso(r.created_at),
  updated_at: iso(r.updated_at),
  revision: r.revision,
});

export const namespaceRowJson = (r: Row): unknown => ({
  name: r.display_id,
  state: r.state,
  creator: r.creator,
  created_at: iso(r.created_at),
  updated_at: iso(r.updated_at),
  revision: r.revision,
});

export const commentJson = (c: Comment): Json => ({
  seq: c.seq,
  author: c.author,
  body: c.body,
  created_at: iso(c.created_at),
  updated_at: iso(c.updated_at),
});

// One item of an account export (README "Export"): the thing in its public shape, and which kind of thing it
// is. A comment also says which issue it is on, as the issue's own item names it.
export const exportedNamespace = (l: Live): Json => ({ kind: "namespace", ...namespaceJson(l) });
export const exportedIssue = (shown: Readonly<{ live: Live; namespace: string }>): Json => ({ kind: "issue", ...issueJson(shown) });
export const exportedComment = ({ namespace, key, comment }: Readonly<{ namespace: string; key: string; comment: Comment }>): Json => ({ kind: "comment", namespace, key, ...commentJson(comment) });

// GET /v1/tokens/self: the presented token's own claims, never the token, and what its account is called. `parent` is the token that minted it,
// `ancestors` its whole line, oldest first (none for a token an operator minted). A place not set is null.
export const tokenSelfJson = ({ claims: c, account }: Readonly<{ claims: Claims; account: string }>): Json => ({
  token_id: c.token_id,
  account_id: c.account_id,
  account_name: nullable(account === "" ? none : some(account)),
  scope: c.scope,
  actions: c.actions,
  issued_at: iso(c.issued_at),
  expires_at: iso(c.expires_at),
  root_issued_at: iso(c.root_issued_at),
  jurisdiction: nullable(c.jurisdiction === "" ? none : some<string>(c.jurisdiction)),
  location_hint: nullable(c.location_hint === "" ? none : some<string>(c.location_hint)),
  parent: nullable(last(c.ancestors)),
  ancestors: c.ancestors,
});

const revocationJson = (r: Revocation): Json => {
  switch (r.by) {
    case "token":
      return { by: "token_id", token_id: r.token_id, revoked_at: iso(r.at) };
    case "before":
      return { by: "before", before: iso(r.before) };
  }
};
// One item of GET /v1/tokens: what the account's record holds of a mint, and whether the token stands now.
export const tokenRowJson = ({ minted, revocation }: Readonly<{ minted: Minted; revocation: Option<Revocation> }>): Json => ({
  token_id: minted.token_id,
  parent: nullable(last(minted.ancestors)),
  scope: minted.scope,
  actions: minted.actions,
  issued_at: iso(minted.issued_at),
  expires_at: iso(minted.expires_at),
  revoked: revocation.t === "some",
  revocation: nullable(map(revocation, revocationJson)),
});

export const errorJson = (code: string, message: string): unknown => ({ error: { code, message } });
