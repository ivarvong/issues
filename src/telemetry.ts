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

export const touchCounts = (touched: Touched): Attrs => {
  const count = (cls: string): number => touched.filter((t) => t.cls === cls).length;
  return {
    "touch.issue": count("issue"),
    "touch.ns": count("ns"),
    "touch.shard": count("shard"),
    "touch.config": count("config"),
    "touch.entities": count("issue") + count("ns"), // precomputed: the query builder cannot add two keys
  };
};

// One line per transition: class, message type, outcome, the effects the core returned.
export const transition = (cls: string, message: string, outcome: string, effects: readonly string[], entity: Entity): void =>
  annotate(`${cls}.transition`, {
    method: message,
    outcome,
    effects: effects.join(","),
    revision: entity.t === "live" ? entity.sync.revision : 0,
    indexed_revision: entity.t === "live" ? entity.sync.indexed_revision : 0,
  });
