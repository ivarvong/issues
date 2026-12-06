// How long a call may take and how it is tried again: one value, every field required, nothing defaulted here.
// Pure: the clock and the randomness are the caller's (client.ts), so the schedule is a function to test.
//
//   total_ms         the caller has an outcome by then, whatever happened. Nothing starts after it.
//   attempt_ms       each attempt (one send, on its own stub) is given up on after this, or after what is left
//                    of total_ms if that is less. An attempt given up on counts as a transient failure.
//   attempts         the most attempts this library makes, the first included. A hedge send is one of them.
//   backoff          the wait before attempt n + 1: a random share ("full" jitter) of
//                    min(max_ms, base_ms * 2^n), where n counts the attempts made.
//   hedge            some: an attempt still unanswered after `after_ms` is joined by the next one, and the
//                    first answer wins.
//   runtime_retries  the Durable Object stub's own `retry.maxRetries` for each attempt: retries the runtime
//                    makes, unseen by this library, when a send did not reach the object. 0 to 10.
import type { Option } from "../core/option.ts";

export type Backoff = Readonly<{ base_ms: number; max_ms: number; jitter: "full" }>;
export type Hedge = Readonly<{ after_ms: number }>;
export type Policy = Readonly<{ total_ms: number; attempt_ms: number; attempts: number; backoff: Backoff; hedge: Option<Hedge>; runtime_retries: number }>;

// The platform's limits on a stub's `retry` option (durable-objects/best-practices/automatic-retries).
const RUNTIME = { timeout_min_ms: 500, timeout_max_ms: 60_000, retries_max: 10 } as const;
// Each attempt of ours can be several of the runtime's: keep ours few.
export const MAX_ATTEMPTS = 3;

const whole = (n: number): boolean => Number.isInteger(n) && n >= 0;
// What is wrong with a policy. Empty: it is sound.
export const problemsOf = (p: Policy): readonly string[] =>
  [
    { wrong: !whole(p.total_ms) || p.total_ms < 1, say: "total_ms is a whole number of at least 1" },
    { wrong: !whole(p.attempt_ms) || p.attempt_ms < 1 || p.attempt_ms > p.total_ms, say: "attempt_ms is from 1 to total_ms" },
    { wrong: !whole(p.attempts) || p.attempts < 1 || p.attempts > MAX_ATTEMPTS, say: `attempts is from 1 to ${MAX_ATTEMPTS}` },
    { wrong: !whole(p.backoff.base_ms) || !whole(p.backoff.max_ms) || p.backoff.base_ms > p.backoff.max_ms, say: "backoff.base_ms is at most backoff.max_ms, both whole and not negative" },
    { wrong: !whole(p.runtime_retries) || p.runtime_retries > RUNTIME.retries_max, say: `runtime_retries is from 0 to ${RUNTIME.retries_max}` },
    // The runtime's own timeout cannot be set under 500 ms: a retry of its own could outlive a shorter attempt.
    { wrong: p.attempt_ms < RUNTIME.timeout_min_ms && p.runtime_retries > 0, say: `runtime_retries is 0 when attempt_ms is under ${RUNTIME.timeout_min_ms}` },
    { wrong: p.hedge.t === "some" && (p.attempts < 2 || !whole(p.hedge.value.after_ms) || p.hedge.value.after_ms < 1 || p.hedge.value.after_ms >= p.attempt_ms), say: "a hedge needs attempts of at least 2 and after_ms from 1 to under attempt_ms" },
  ].flatMap((rule) => (rule.wrong ? [rule.say] : []));
// A policy is checked where it is defined: a module that defines an unsound one does not load.
export const policy = (given: Policy): Policy => {
  const problems = problemsOf(given);
  if (problems.length > 0) {
    throw new Error(`rpc policy: ${problems.join("; ")}`);
  }
  return given;
};

// The greatest wait before the attempt after `attempt` attempts.
export const backoffCeiling = (backoff: Backoff, attempt: number): number => Math.min(backoff.max_ms, backoff.base_ms * 2 ** attempt);
// What to do once `attempt` attempts have been made and none is still out. `random`: uniform in [0, 1).
// A wait that would end at or past total_ms is not begun: the call ends there.
export type Scheduled = Readonly<{ t: "wait"; ms: number }> | Readonly<{ t: "stop"; ended: "attempts_exhausted" | "total_timeout" }>;
export const schedule = ({ policy: p, attempt, elapsed_ms, random }: Readonly<{ policy: Policy; attempt: number; elapsed_ms: number; random: number }>): Scheduled => {
  const ms = Math.floor(random * backoffCeiling(p.backoff, attempt));
  return attempt >= p.attempts ? { t: "stop", ended: "attempts_exhausted" } : elapsed_ms + ms >= p.total_ms ? { t: "stop", ended: "total_timeout" } : { t: "wait", ms };
};
// How long an attempt that starts now is waited for.
export const attemptBound = ({ policy: p, elapsed_ms }: Readonly<{ policy: Policy; elapsed_ms: number }>): number => Math.max(0, Math.min(p.attempt_ms, p.total_ms - elapsed_ms));
// The runtime's layer, from the same policy: it starts no retry of its own once the attempt has been given up on
// (to the nearest the platform allows: its floor is 500 ms, which is why a shorter attempt takes no runtime retries).
export const runtimeRetry = (p: Policy): Readonly<{ maxRetries: number; timeoutMs: number }> => ({
  maxRetries: p.runtime_retries,
  timeoutMs: Math.min(RUNTIME.timeout_max_ms, Math.max(RUNTIME.timeout_min_ms, p.attempt_ms)),
});
// The most a call can cost. `sends`: every send, ours times the runtime's. `unbounded_ms`: every attempt run to
// its limit with every backoff at its ceiling; `ms` is that, cut by total_ms, which always holds.
export const worstCase = (p: Policy): Readonly<{ sends: number; unbounded_ms: number; ms: number }> => {
  const unbounded_ms = p.attempts * p.attempt_ms + Array.from({ length: p.attempts - 1 }, (_, made) => backoffCeiling(p.backoff, made + 1)).reduce((sum, wait) => sum + wait, 0);
  return { sends: p.attempts * (1 + p.runtime_retries), unbounded_ms, ms: Math.min(p.total_ms, unbounded_ms) };
};
