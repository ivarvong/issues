// The release gate's measurement (bin/release.ts): the same requests sent to the version that serves now and then to
// the new one, and what makes the new one worse. The decision is a pure function of the two measurements.
//
// Why 3,000 requests. Seeing no failure in 3,000 says, with 95% confidence, that fewer than 1 in 1,000 fail: the
// objective itself (3 / n, the rule of three). The 262 answers an earlier release was promoted on could not tell a
// version that fails 1 request in 100 from one that fails none.
//
// Why these margins. Two samples of one version differ. In a simulation of 3,000 requests a side (20 ms of network,
// log-normal service times, a 5% drift between the two, 0.8% of requests stalled for up to a second) a version no
// slower was refused 1 time in 3,000, one 25% slower 1 time in 4, one 40% slower 5 times in 6, and one 60% slower
// always. p99 is printed and not judged: those stalls alone made it refuse 1 good release in 11.
import { json, object, str } from "../src/core/decode.ts";
import type { Option } from "../src/core/option.ts";
import { andThen, getOr, map, none, option, some, somes } from "../src/core/option.ts";
import type { Result } from "../src/core/types.ts";
import { err, ok } from "../src/core/types.ts";
import type { Send } from "./transfer.ts";
import { pooled } from "./transfer.ts";

export const REQUESTS = 3_000;
export const ACCOUNT = "internal-release"; // reserved: exempt from the rate limits, and out of every customer figure
const KINDS = ["read", "list", "write"] as const;
export type Kind = (typeof KINDS)[number];
// `good`: answered, by the version that was asked, with the status the request should have.
export type Sample = Readonly<{ kind: Kind; good: boolean; ms: number }>;

const quantile = (samples: readonly Sample[], q: number): number => {
  const sorted = samples.map((s) => s.ms).toSorted((a, b) => a - b);
  return getOr(option(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]), 0);
};
const of = (samples: readonly Sample[], kind: Kind): readonly Sample[] => samples.filter((s) => s.kind === kind);
const failed = (samples: readonly Sample[]): number => samples.filter((s) => !s.good).length;
export const described = (samples: readonly Sample[]): string =>
  `${samples.length} requests, ${failed(samples)} failed, ${KINDS.map((kind) => `${kind} p50 ${Math.round(quantile(of(samples, kind), 0.5))}`).join(", ")}, p95 ${Math.round(quantile(samples, 0.95))}, p99 ${Math.round(quantile(samples, 0.99))} ms`;

const slower = ({ what, now, before, margin_ms }: Readonly<{ what: string; now: number; before: number; margin_ms: number }>): Option<string> =>
  now > before * 1.25 + margin_ms ? some(`${what} is ${Math.round(now)} ms, and was ${Math.round(before)} ms`) : none;
// Every reason the new version may not go on. None: it may.
export const worse = ({ before, now, least }: Readonly<{ before: readonly Sample[]; now: readonly Sample[]; least: number }>): readonly string[] => [
  ...(Math.min(before.length, now.length) < least ? [`only ${Math.min(before.length, now.length)} requests were measured, and the gate needs ${least}`] : []),
  ...(failed(now) > failed(before) + 3 ? [`${failed(now)} of ${now.length} requests failed, and ${failed(before)} of ${before.length} did before`] : []),
  ...somes([
    ...KINDS.map((kind) => slower({ what: `the median ${kind}`, now: quantile(of(now, kind), 0.5), before: quantile(of(before, kind), 0.5), margin_ms: 5 })),
    slower({ what: "p95", now: quantile(now, 0.95), before: quantile(before, 0.95), margin_ms: 10 }),
  ]),
];

// ---- the load ---------------------------------------------------------------------------------------------------
// One namespace and ISSUES issues, made once and used by every release: nothing grows with the number of releases.
// Of every 20 requests 14 read an issue, 3 list, and 3 patch one, spread over all the issues.
const ISSUES = 64;
const NAMESPACE = "/v1/namespaces/release";
const kindAt = (n: number): Kind => (n % 20 < 14 ? "read" : n % 20 < 17 ? "list" : "write");
const REQUEST_MS = 10_000;
type Target = Readonly<{ send: Send; base: string; headers: Readonly<Record<string, string>>; build: string }>;
type Asked = Readonly<{ method: string; path: string; body: Option<unknown>; key: Option<string> }>;
const ask = async (t: Target, asked: Asked): Promise<Readonly<{ status: number; build: string; text: string; ms: number }>> => {
  const started = performance.now();
  const headers = { ...t.headers, "content-type": "application/json", ...getOr(map(asked.key, (k): Readonly<Record<string, string>> => ({ "idempotency-key": k })), {}) };
  const init = { method: asked.method, headers, signal: AbortSignal.timeout(REQUEST_MS) };
  return t.send(`${t.base}${asked.path}`, asked.body.t === "some" ? { ...init, body: JSON.stringify(asked.body.value) } : init).then(
    async (res) => ({ status: res.status, build: getOr(option(res.headers.get("x-build")), ""), text: await res.text(), ms: performance.now() - started }),
    () => ({ status: 0, build: "", text: "", ms: performance.now() - started }),
  );
};
const prepared = async (t: Target): Promise<Result<string, string>> => {
  const space = await ask(t, { method: "PUT", path: NAMESPACE, body: none, key: some("release") });
  const made = await pooled({
    items: [...Array.from({ length: ISSUES }).keys()],
    at_once: 8,
    work: (n) => ask(t, { method: "PUT", path: `${NAMESPACE}/issues/r-${n}`, body: some({ title: `Release ${n}` }), key: some(`release-${n}`) }),
  });
  const bad = [space, ...made].filter((got) => got.status !== 200 && got.status !== 201);
  return bad.length === 0 ? ok("ready") : err(`the gate's issues could not be made: ${bad.length} of ${ISSUES + 1} requests failed`);
};
// `build`: the version every answer must come from; "" for whichever serves. `run`: new for each release.
export const measured = async ({ target, run, requests, at_once }: Readonly<{ target: Target; run: string; requests: number; at_once: number }>): Promise<Result<readonly Sample[], string>> => {
  const ready = await prepared(target);
  const samples =
    ready.t === "err"
      ? []
      : await pooled({
          items: [...Array.from({ length: requests }).keys()],
          at_once,
          work: async (n): Promise<Sample> => {
            const kind = kindAt(n);
            const issue = `${NAMESPACE}/issues/r-${(n * 7) % ISSUES}`;
            const got = await ask(
              target,
              kind === "write" ? { method: "PATCH", path: issue, body: some({ title: `Release ${run} ${n}` }), key: some(`${run}-${n}`) } : { method: "GET", path: kind === "list" ? `${NAMESPACE}/issues?per_page=20&state=all` : issue, body: none, key: none },
            );
            return { kind, good: got.status === 200 && (target.build === "" || got.build === target.build), ms: got.ms };
          },
        });
  return ready.t === "err" ? ready : ok(samples);
};

// The gate's own token, from the operator's.
export const tokenFor = async ({ send, base, magic }: Readonly<{ send: Send; base: string; magic: string }>): Promise<Option<string>> => {
  const got = await ask({ send, base, headers: { authorization: `Bearer ${magic}` }, build: "" }, { method: "POST", path: "/v1/tokens", body: some({ account_id: ACCOUNT, scope: "*", actions: ["read", "write", "admin"], ttl_seconds: 3_600 }), key: none });
  return map(andThen(json(got.text), object({ token: str })), (b) => b.token);
};
