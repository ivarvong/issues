// Workers Observability only. A small fixed vocabulary of attributes on the active span, and one
// structured log line per Durable Object transition. Never a token, a body or free text.
import { AsyncLocalStorage } from "node:async_hooks";
import { tracing } from "cloudflare:workers";
import type { Entity } from "./core/entity.ts";
import { getOr, map, option } from "./core/option.ts";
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

// A log line and nothing else: for what happens several times in one invocation, where attributes on the span
// would overwrite each other. The line is in the same trace, under the span it was written from.
export const line = (span: string, attrs: Attrs): void => console.log(JSON.stringify({ span, ...attrs }));

// What happens several times in one invocation is also summed on its span, by key: `<key>.count`,
// `<key>.total_ms`, `<key>.max_ms`. The sums belong to one invocation: `scoped` opens them (an entrypoint's
// fetch does), and they follow its work through every await, waitUntil included (AsyncLocalStorage). Outside
// any scope (an object calling another) there are only the lines.
type Sum = Readonly<{ count: number; total_ms: number; max_ms: number }>;
const sums = new AsyncLocalStorage<Map<string, Sum>>();
export const scoped = <T>(work: () => T): T => sums.run(new Map<string, Sum>(), work);
export const tally = ({ key, took_ms }: Readonly<{ key: string; took_ms: number }>): void =>
  void map(option(sums.getStore()), (held) => {
    const was = getOr(option(held.get(key)), { count: 0, total_ms: 0, max_ms: 0 });
    const now: Sum = { count: was.count + 1, total_ms: was.total_ms + took_ms, max_ms: Math.max(was.max_ms, took_ms) };
    held.set(key, now);
    mark({ [`${key}.count`]: now.count, [`${key}.total_ms`]: now.total_ms, [`${key}.max_ms`]: now.max_ms });
  });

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
