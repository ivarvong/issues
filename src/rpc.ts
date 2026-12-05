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
import { annotate } from "./telemetry.ts";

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
export type Site = "shard.put" | "shard.read" | "shard.pool" | "entity" | "config" | "config.source" | "config.ask" | "stream.send" | "list";
export const door = { pass: <T>(_site: Site, work: () => Promise<T>): Promise<T> => work() };
// A named call with its bound. `work` is started inside the door, so a fault can stop it from being sent.
// A call that is not answered is always reported: which call, whether it failed or outlived its bound, how
// long it took, and what the runtime said about the failure (Durable Object errors say whether they are
// retryable and whether the object is overloaded). No message text: it is free text.
type Ran<T> = Readonly<{ t: "answered"; value: T }> | Readonly<{ t: "threw"; name: string; retryable: boolean; overloaded: boolean }>;
const flag = (e: unknown, k: string): boolean => e instanceof Error && Reflect.get(e, k) === true;
export const call = async <T>(site: Site, work: () => T | Promise<T>, ms: number): Promise<Option<T>> => {
  const started = Date.now();
  const ran = await bounded(
    door.pass(site, () => Promise.resolve().then(work)).then(
      (value): Ran<T> => ({ t: "answered", value }),
      (e: unknown): Ran<T> => ({ t: "threw", name: e instanceof Error ? e.name : "unknown", retryable: flag(e, "retryable"), overloaded: flag(e, "overloaded") }),
    ),
    ms,
  );
  const took_ms = Date.now() - started;
  const answer: Option<T> = ran.t === "some" && ran.value.t === "answered" ? some(ran.value.value) : none;
  (ran.t === "none" ? [{ outcome: "timeout" }] : ran.value.t === "threw" ? [{ outcome: "error", "error.name": ran.value.name, "error.retryable": ran.value.retryable, "error.overloaded": ran.value.overloaded }] : []).forEach(
    (trouble) => annotate("rpc.unanswered", { site, bound_ms: ms, took_ms, ...trouble }),
  );
  return answer;
};

// Stub options: the runtime may retry a retryable method, but starts no retry after our bound has passed.
export const within = (ms: number): DurableObjectNamespaceGetDurableObjectOptions => ({
  retry: { maxRetries: 2, timeoutMs: Math.min(60_000, Math.max(500, ms)) },
});

// Test builds may shrink limits (a row cap of 3 is easier to reach than 1,000,000).
export const limitsOf = (env: Cloudflare.Env): Limits => {
  const overrides = env.MODE === "test" ? getOr(andThen(json(env.LIMITS), record(num)), {}) : {};
  return { ...LIMITS, ...overrides };
};
