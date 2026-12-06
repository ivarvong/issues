// Workers Observability only. A small fixed vocabulary of attributes on the active span, and one
// structured log line per Durable Object transition. Never a token, a body or free text.
import { tracing } from "cloudflare:workers";
import type { Entity } from "./core/entity.ts";
import { map, option } from "./core/option.ts";
import type { Touched } from "./core/types.ts";

export type Attrs = Readonly<Record<string, string | number | boolean>>;

// Sets attributes on the invocation's root span (or the active custom span), and logs the same line so
// the local loop and prod read the same vocabulary.
export const annotate = (span: string, attrs: Attrs): void => {
  map(option(tracing.getActiveSpan()), (active) => active.setAttributes({ ...attrs }));
  console.log(JSON.stringify({ span, ...attrs }));
};

// Attributes only, no log line: for things recorded on every call, where a line each would be too many.
export const mark = (attrs: Attrs): void => void map(option(tracing.getActiveSpan()), (active) => active.setAttributes({ ...attrs }));

export const touchCounts = (touched: Touched): Attrs => {
  const count = (cls: string): number => touched.filter((t) => t.cls === cls && t.via === "direct").length;
  return {
    "touch.issue": count("issue"),
    "touch.namespace": count("namespace"),
    "touch.shard": count("shard"),
    "touch.config": count("config"),
    // Precomputed: the query builder cannot add two keys.
    "touch.entities": count("issue") + count("namespace"),
    "touch.total": touched.filter((t) => t.via === "direct").length,
    // Calls made because a cached config read missed. Not touches of the request path (see the ledger).
    "config.miss": touched.filter((t) => t.via === "cache_miss").length,
  };
};

// One line per transition: class, message type, outcome, the effects the core returned.
// `jurisdiction`: read from the object's own id, so it is where the object is, not where it was asked to be.
export const transition = ({ cls, message, outcome, effects, entity, jurisdiction }: Readonly<{ cls: string; message: string; outcome: string; effects: readonly string[]; entity: Entity; jurisdiction: string }>): void =>
  annotate(`${cls}.transition`, {
    jurisdiction,
    method: message,
    outcome,
    effects: effects.join(","),
    revision: entity.t === "live" ? entity.sync.revision : 0,
    indexed_revision: entity.t === "live" ? entity.sync.indexed_revision : 0,
  });
