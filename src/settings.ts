// Cache settings an operator can change without touching code, so a lifetime can be swept and measured:
//   CACHE_NAMESPACE=… CACHE_REVOCATIONS=… CACHE_LIST=… CACHE_FLAGS=… CACHE_OVERRIDES=… MEMO_MS=… npx cf deploy      (see bin/sweep.sh)
// Each is a Cache-Control value of exactly this shape; anything else, or nothing, is the default below.
//   max-age=N[, stale-while-revalidate=N][, stale-if-error=N]
// stale-while-revalidate: past max-age the cache still answers at once and refreshes behind the answer, so
// no reader waits for the object. stale-if-error: when the object cannot be read, the last answer stands.
// MEMO_MS: how long an isolate trusts its own "no such namespace" before it asks the cache again (5 s). 0 is
// the measuring setting: every config record is asked of the cache every time (entry/config.ts `trustMs`).
// The staleness a customer is promised (README) for a namespace's state and for revocations is
// LIMITS.trust_ms + max-age + stale-while-revalidate: the defaults keep it at 30 seconds. For a namespace that
// did not exist it is MEMO_MS + the not-found answer's max-age (10 seconds). For a list it is
// LIMITS.rpc_list_run_ms + max-age + stale-while-revalidate of CACHE_LIST (see `cacheControl` in entry/list.ts):
// 3 seconds with the default, inside the 10 the README promises (LIMITS.list_ms). Change a default and check
// the README's figure still holds.
import { env as bindings } from "cloudflare:workers";
import { getOr, none, option, some } from "./core/option.ts";
import type { Option } from "./core/option.ts";

const SHAPE = /^max-age=\d{1,8}(, stale-while-revalidate=\d{1,8})?(, stale-if-error=\d{1,8})?$/;
const DEFAULTS = {
  CACHE_NAMESPACE: "max-age=2, stale-while-revalidate=3, stale-if-error=3600",
  CACHE_REVOCATIONS: "max-age=2, stale-while-revalidate=3, stale-if-error=3600",
  // A list of a narrow pool: always revalidated, and everyone asking at that moment shares the one fan-out.
  CACHE_LIST: "max-age=0, stale-if-error=60",
  // The two flag records (docs/flags.md): a change shows within LIMITS.trust_ms + max-age + stale-while-revalidate (30 s).
  CACHE_FLAGS: "max-age=2, stale-while-revalidate=3, stale-if-error=3600",
  CACHE_OVERRIDES: "max-age=2, stale-while-revalidate=3, stale-if-error=3600",
} as const;
type Name = keyof typeof DEFAULTS;
const given = (name: Name | "MEMO_MS" | "CACHE_FORGET" | "FLAGS_STALL"): Option<string> => option(bindings[name]);
const sound = (name: Name): Option<string> => {
  const value = getOr(given(name), "");
  return SHAPE.test(value) ? some(value) : none;
};
export const cachePolicy = (name: Name): string => getOr(sound(name), DEFAULTS[name]);
// How a changed config record leaves the cache: "purge" deletes it (the next read is a miss and waits for the
// object), "invalidate" keeps it and marks it stale (the next read revalidates). Only config changes do either:
// an issue write never touches the cache.
export type Forget = "purge" | "invalidate";
export const forgetMode = (): Forget => (getOr(given("CACHE_FORGET"), "") === "invalidate" ? "invalidate" : "purge");
export const memoMs = (): number => {
  const value = getOr(given("MEMO_MS"), "");
  return /^\d{1,6}$/.test(value) ? Number(value) : 5_000;
};
// A measurement setting, for runs with the flag replicas degraded: FLAGS_STALL=0,2 makes the READS of replicas
// 0 and 2 by the ruleset's entrypoint (entry/config.ts) never answer, so each runs into its bound. Nothing
// else changes: stores, the operator API and the replicas themselves are untouched. Replica indices 0 to 2,
// comma-separated; anything else, or nothing, stalls none.
export const flagsStall = (): readonly number[] => {
  const value = getOr(given("FLAGS_STALL"), "");
  return /^[0-2](,[0-2]){0,2}$/.test(value) ? value.split(",").map(Number) : [];
};
