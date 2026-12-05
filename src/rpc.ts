// Every RPC has an explicit bound. The platform does not time calls out, so each call races a timer here,
// and the runtime's own retries are told to stop before we stop waiting (issue #1).
//
// Version skew: an object can run older or newer code than its caller for minutes after a deploy.
// Every RPC takes ONE plain-data argument and returns plain data, and changes to either are additive.
import { json, num, record } from "./core/decode.ts";
import type { Option } from "./core/option.ts";
import { andThen, getOr, none, some } from "./core/option.ts";
import { LIMITS } from "./core/pool.ts";
import type { Limits } from "./core/pool.ts";

// none: the call failed or outlived its bound. Either way the outcome is unknown.
export const bounded = async <T>(work: Promise<T>, ms: number): Promise<Option<T>> => {
  const timer = Promise.withResolvers<Option<T>>();
  const handle = setTimeout(() => timer.resolve(none), ms);
  const result = await Promise.race([
    work.then(
      (value): Option<T> => some(value),
      (): Option<T> => none,
    ),
    timer.promise,
  ]);
  clearTimeout(handle);
  return result;
};

// ---- the door ----------------------------------------------------------------------------------------
// Every call that leaves an object goes through `door.pass`, named by what it is. In production the door
// does nothing. Tests replace `door.pass` (vi.spyOn) to make a named call fail, lose its answer, or stall:
// that is how every trouble branch gets a positive and a negative control.
export type Site = "shard.put" | "shard.read" | "entity" | "config" | "stream.send";
export const door = { pass: <T>(_site: Site, work: () => Promise<T>): Promise<T> => work() };
// A named call with its bound. `work` is started inside the door, so a fault can stop it from being sent.
export const call = <T>(site: Site, work: () => T | Promise<T>, ms: number): Promise<Option<T>> =>
  bounded(door.pass(site, () => Promise.resolve().then(work)), ms);

// Stub options: the runtime may retry a retryable method, but starts no retry after our bound has passed.
export const within = (ms: number): DurableObjectNamespaceGetDurableObjectOptions => ({
  retry: { maxRetries: 2, timeoutMs: Math.min(60_000, Math.max(500, ms)) },
});

// Test builds may shrink limits (a row cap of 3 is easier to reach than 1,000,000).
export const limitsOf = (env: Cloudflare.Env): Limits => {
  const overrides = env.MODE === "test" ? getOr(andThen(json(env.LIMITS), record(num)), {}) : {};
  return { ...LIMITS, ...overrides };
};
