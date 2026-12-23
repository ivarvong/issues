// The per-account rate limit check (core/rate.ts has the figures and why). Called once per request with an
// account token, in the gateway only: the gateway is the one entrypoint with Workers Cache off, and a binding
// called from a cache-invoked entrypoint counts per isolate and never shares its count
// (~/code/lab_notebook/mpl-web-limiter-render-rca-2026-11-11.md).
//
// Bounded, and never fails a request: a binding that throws or does not answer within CHECK_MS lets the
// request through, and the wide event says so (`limit.outcome`: `unchecked`, with `limit.reason`).
import type { AccountId } from "../core/names.ts";
import { internal } from "../core/names.ts";
import type { Allowance } from "../core/rate.ts";
import { CHECK_MS, RATE, countedAs } from "../core/rate.ts";
import { bounded } from "../rpc.ts";
import { tightAccounts } from "../settings.ts";
import type { Attrs } from "../telemetry.ts";

export type Limited =
  | Readonly<{ t: "allowed"; allowance: Allowance }>
  | Readonly<{ t: "refused"; allowance: Allowance; retry_after_s: number }>
  | Readonly<{ t: "exempt" }>
  | Readonly<{ t: "unchecked"; allowance: Allowance; reason: "error" | "timeout" }>;

const bindingOf = ({ env, allowance }: Readonly<{ env: Cloudflare.Env; allowance: Allowance }>): RateLimit => {
  switch (allowance) {
    case "read":
      return env.READ_LIMIT;
    case "write":
      return env.WRITE_LIMIT;
    case "tight":
      return env.TIGHT_LIMIT;
  }
};

// Called inside `then`, so a synchronous throw (a missing binding, a bad argument) is a rejection like any other.
const asked = ({ env, allowance, account_id }: Readonly<{ env: Cloudflare.Env; allowance: Allowance; account_id: AccountId }>): Promise<"allowed" | "refused" | "error"> =>
  Promise.resolve()
    .then(() => bindingOf({ env, allowance }).limit({ key: account_id }))
    .then(
      (outcome): "allowed" | "refused" => (outcome.success ? "allowed" : "refused"),
      (): "error" => "error",
    );

// Each allowance has its own binding, so the key is the account alone. The binding does not say when its
// window ends: Retry-After is the whole period, the longest a client can have to wait.
export const checkLimit = async ({ env, account_id, method }: Readonly<{ env: Cloudflare.Env; account_id: AccountId; method: string }>): Promise<Limited> => {
  const counted = countedAs({ account_id, method, tight: tightAccounts(), internal: internal(account_id) });
  switch (counted.t) {
    case "exempt":
      return { t: "exempt" };
    case "counted": {
      const allowance = counted.allowance;
      const answer = await bounded(asked({ env, allowance, account_id }), CHECK_MS);
      return answer.t === "none"
        ? { t: "unchecked", allowance, reason: "timeout" }
        : answer.value === "allowed"
          ? { t: "allowed", allowance }
          : answer.value === "refused"
            ? { t: "refused", allowance, retry_after_s: RATE[allowance].period }
            : { t: "unchecked", allowance, reason: "error" };
    }
  }
};

// On the request's wide event. Closed vocabularies and the check's own time only.
export const limitAttrs = ({ limited, took_ms }: Readonly<{ limited: Limited; took_ms: number }>): Attrs => {
  switch (limited.t) {
    case "exempt":
      return { "limit.outcome": "exempt" };
    case "allowed":
      return { "limit.outcome": "allowed", "limit.allowance": limited.allowance, "limit.ms": took_ms };
    case "refused":
      return { "limit.outcome": "refused", "limit.allowance": limited.allowance, "limit.ms": took_ms };
    case "unchecked":
      return { "limit.outcome": "unchecked", "limit.allowance": limited.allowance, "limit.reason": limited.reason, "limit.ms": took_ms };
  }
};
