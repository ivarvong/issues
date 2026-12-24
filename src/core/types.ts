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

// What an operation touched, and what each touch cost: see cost.ts.
export type { Touch, TouchCls, Touched } from "./cost.ts";

// The derived list row (partitioned secondary index entry) for an issue or a namespace.
export type Row = Readonly<{
  // The issue's key, or the namespace's name, normalized. With the ID of the pool the row is in it is the name of
  // the entity's object, so a row leads straight back to its entity (core/names.ts).
  id: string;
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
