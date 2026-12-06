// What a call to a Durable Object cost, in the dimensions Cloudflare bills (docs/internals.md "Cost").
// It is counted by the object that did the work and travels back to its caller on the object's own entry
// in `touched`, so the request that caused the work can add it up. Plain data: it crosses RPC boundaries.
import type { Decoder } from "./decode.ts";
import { anything, array, int, object, oneOf, record, str } from "./decode.ts";
import { andThen, getOr, lookup, map, some } from "./option.ts";

//   requests      billed requests: method calls made on the object's stub (an attempt sent again is one more)
//   statements    SQL statements run
//   rows_read     rows read, as the statements' cursors counted them once consumed
//   rows_written  rows written, counted the same way: an index entry written is one more row
//   alarms_set    setAlarm() calls: the platform bills each as one more row written
// As far as the object knew when it replied: what it does after replying is on its own wide event only.
export type Cost = Readonly<{ requests: number; statements: number; rows_read: number; rows_written: number; alarms_set: number }>;
// A call of which nothing more is known: it was made, so it is one request.
export const ONE_CALL: Cost = { requests: 1, statements: 0, rows_read: 0, rows_written: 0, alarms_set: 0 };
export const NO_COST: Cost = { ...ONE_CALL, requests: 0 };

// Version skew: an object running code from before it counted says nothing, or says less. Whatever is not
// said reads as zero, and the call itself as one request. Never fails.
const counted =
  (fallback: number): Decoder<number> =>
  (u) =>
    some(getOr(int(u), fallback));
const fields = object({ requests: counted(1), statements: counted(0), rows_read: counted(0), rows_written: counted(0), alarms_set: counted(0) });
export const costOf = (u: unknown): Cost => getOr(fields(u), ONE_CALL);
export const sum = (costs: readonly Cost[]): Cost =>
  costs.reduce<Cost>(
    (total, cost) => ({
      requests: total.requests + cost.requests,
      statements: total.statements + cost.statements,
      rows_read: total.rows_read + cost.rows_read,
      rows_written: total.rows_written + cost.rows_written,
      alarms_set: total.alarms_set + cost.alarms_set,
    }),
    NO_COST,
  );

export type TouchCls = "issue" | "namespace" | "shard" | "config";
// `via`: called directly by this request, or reached because a cached config read missed.
// Cached reads are not touches; a miss is one call, bounded by the cache lifetime per key per data center.
// `cost`: what that call cost. Typed as always there, but an entry that came from another object or from a
// header may lack it at runtime (version skew): read it ONLY through `costIn`.
export type Touch = Readonly<{ cls: TouchCls; name: string; via: "direct" | "cache_miss"; cost: Cost }>;
export type Touched = readonly Touch[];
export const costIn = (touch: unknown): Cost => getOr(map(andThen(record(anything)(touch), (entry) => lookup(entry, "cost")), costOf), ONE_CALL);
// The first entry of a reply's `touched` is the object that replied: this gives it its cost.
export const charged = ({ touched, cost }: Readonly<{ touched: Touched; cost: Cost }>): Touched => touched.map((touch, index) => (index === 0 ? { ...touch, cost } : touch));

// `touched` as it arrives from outside the type system (the X-Touched header of a cached entrypoint).
const shape = object({ cls: oneOf(["issue", "namespace", "shard", "config"]), name: str, via: oneOf(["direct", "cache_miss"]) });
export const touchOf: Decoder<Touch> = (u) => map(shape(u), (touch) => ({ ...touch, cost: costIn(u) }));
export const touchedOf: Decoder<Touched> = array(touchOf);
