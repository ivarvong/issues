// The HTTP edge: the public JSON shapes. Options become JSON nulls here and nowhere else.
import type { Comment, Live } from "../core/entity.ts";
import { none, nullable, some } from "../core/option.ts";
import type { Row } from "../core/types.ts";

const iso = (ms: number): string => new Date(ms).toISOString();

export const issueJson = (l: Live): unknown =>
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

export const namespaceJson = (l: Live): unknown => ({
  name: l.identity.display,
  state: l.data.t === "namespace" && l.data.archived ? "archived" : "active",
  list_max_age_seconds: l.data.t === "namespace" ? l.data.list_max_age : 0,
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

export const commentJson = (c: Comment): unknown => ({
  seq: c.seq,
  author: c.author,
  body: c.body,
  created_at: iso(c.created_at),
  updated_at: iso(c.updated_at),
});

export const errorJson = (code: string, message: string): unknown => ({ error: { code, message } });
