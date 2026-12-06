// The HTTP edge: the public JSON shapes. Options become JSON nulls here and nowhere else.
import type { Comment, Live } from "../core/entity.ts";
import { none, nullable, some } from "../core/option.ts";
import type { Row } from "../core/types.ts";

export const iso = (ms: number): string => new Date(ms).toISOString();

type Json = Readonly<Record<string, unknown>>;

export const issueJson = (l: Live): Json =>
  l.data.t === "issue"
    ? {
        key: l.identity.display,
        namespace: l.identity.namespace,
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
export const exportedIssue = (l: Live): Json => ({ kind: "issue", ...issueJson(l) });
export const exportedComment = ({ namespace, key, comment }: Readonly<{ namespace: string; key: string; comment: Comment }>): Json => ({ kind: "comment", namespace, key, ...commentJson(comment) });

export const errorJson = (code: string, message: string): unknown => ({ error: { code, message } });
