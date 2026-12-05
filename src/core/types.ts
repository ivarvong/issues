// Shared vocabulary. Plain data only: everything here crosses an RPC boundary or is hashed by the checker.
import type { Option } from "./option.ts";

export type Outcome =
  | "ok"
  | "conflict"
  | "not_found"
  | "precondition_failed"
  | "stale_revision"
  | "archived"
  | "key_reused"; // an Idempotency-Key already used on this thing with a different request

export type Fail = Exclude<Outcome, "ok">;

export type TouchCls = "issue" | "namespace" | "shard" | "config";
// `via`: called directly by this request, or reached because a cached config read missed.
// Cached reads are not touches; a miss is one call, bounded by the cache lifetime per key per data center.
export type Touch = Readonly<{ cls: TouchCls; name: string; via: "direct" | "cache_miss" }>;
export type Touched = readonly Touch[];

// The derived list row (partitioned secondary index entry) for an issue or a namespace.
export type Row = Readonly<{
  id: string; // the entity's Durable Object name: a shard row leads straight back to its entity
  display_id: string; // casing as given at create, display only
  revision: number;
  created_at: number; // ms
  updated_at: number; // ms
  state: string; // issues: open | closed. namespaces: active | archived
  title: string;
  creator: string;
  assignee: Option<string>;
  comment_count: number;
  labels: readonly string[];
}>;

export type Load = Readonly<{ writes_per_s: number; bytes: number }>;

export type Result<T, E> = Readonly<{ t: "ok"; value: T }> | Readonly<{ t: "err"; error: E }>;
export const ok = <T>(value: T): Result<T, never> => ({ t: "ok", value });
export const err = <E>(error: E): Result<never, E> => ({ t: "err", error });
