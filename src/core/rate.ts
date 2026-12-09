// Per-account request limits (README "Rate limits", docs/internals.md "Rate limits"). Pure: the numbers, and
// which allowance a request counts against. The check itself is entry/limit.ts, through the Workers Rate
// Limiting binding, and the bindings are declared from these numbers in cloudflare.config.ts.
//
// The binding counts per Cloudflare location and is eventually consistent, so each figure is per location,
// approximate, and can be passed by a burst. `period` may only be 10 or 60 seconds. Measured (issue #36): exact
// in EWR (the 302nd write in a minute refused, 1 or 8 connections); not enforced at all in IAD for one account
// (678 writes in 52 s, every one allowed). A brake on cost, not a promise to a client.
//
// Why these figures (notebook/2026-12-05-build-log.md, 2026-12-09 "Per-account rate limits"):
//   - A coding agent working hard makes one call per tool use, a few seconds apart; ten of them at once, each
//     with a few calls in flight, is about 300 requests a minute. The busiest customer minute in seven days of
//     traces was a deliberate load test (1,790 writes in a minute, 2026-12-05). The real accounts (gradsim,
//     session) had made 2 requests in those seven days.
//   - Writes cost about $6 to $9 a million in Durable Object rows; reads $0.15. A write allowance held flat out
//     for a month is 300 * 43,200 = 13 million writes, about $120 per location; reads at 1,200 a minute, 52
//     million, about $8 in objects and $16 in Worker requests.
//   - A loop of creates one after another (225 ms each) is about 270 a minute, under the write allowance. The
//     same loop of patches (66 ms) would pass it, and is told to wait.
export type Allowance = "read" | "write" | "tight";
export type Simple = Readonly<{ limit: number; period: 10 | 60 }>;

export const RATE: Readonly<Record<Allowance, Simple>> = {
  read: { limit: 1_200, period: 60 },
  write: { limit: 300, period: 60 },
  // For an account named in RATE_LIMIT_TIGHT_ACCOUNTS (src/settings.ts): its reads and writes together. Used to
  // prove the 429 in production, and as a brake on one account without a code change.
  tight: { limit: 5, period: 60 },
};

// The namespace ids of the three bindings: unique in the Cloudflare account. Bindings with the same id share
// counts, across Workers too (developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/). Ids in use
// elsewhere in the account on 2026-12-09: 1001, 7101, 7103, 7301, 7302, 991111.
export const NAMESPACE: Readonly<Record<Allowance, string>> = { read: "4201", write: "4202", tight: "4203" };

// How long a request waits for the binding. It answers from a count held in the location, normally in well
// under a millisecond; past this the request goes on unchecked.
export const CHECK_MS = 50;

// The most names RATE_LIMIT_TIGHT_ACCOUNTS is read for.
export const MAX_TIGHT = 20;

// The internal accounts that prove the limits in production: counted like a customer's, never exempt.
export const PROBE = "internal-ratelimit-";

// Which allowance a request counts against. An internal account (internal-*: smoke, canary, chaos, sweeps) is
// exempt, unless it is named in the tight list, which is how the production check holds one to 5 a minute, or
// is a probe (internal-ratelimit-*), which is held to the read and write allowances a customer has.
export type Counted = Readonly<{ t: "counted"; allowance: Allowance }> | Readonly<{ t: "exempt" }>;
export const countedAs = ({ account, method, tight, internal }: Readonly<{ account: string; method: string; tight: readonly string[]; internal: boolean }>): Counted =>
  tight.includes(account)
    ? { t: "counted", allowance: "tight" }
    : internal && !account.startsWith(PROBE)
      ? { t: "exempt" }
      : { t: "counted", allowance: method === "GET" || method === "HEAD" ? "read" : "write" };

// The names in a RATE_LIMIT_TIGHT_ACCOUNTS value: comma-separated, at most MAX_TIGHT of them.
export const tightList = (value: string): readonly string[] =>
  value
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "")
    .slice(0, MAX_TIGHT);
