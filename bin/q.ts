// The invariant queries, run against Workers Observability in production.
//   node bin/q.ts [minutes]          (default: the last 30 minutes)
// The first five claims must count zero. The rest are measurements.
import { execFileSync } from "node:child_process";
import { array, json, maybe, num, object, str } from "../src/core/decode.ts";
import { andThen, getOr, head, option } from "../src/core/option.ts";

const minutes = Number(getOr(option(process.argv[2]), "30"));
const to = Date.now();
const from = to - minutes * 60_000;

type Filter = Readonly<{ key: string; operation: string; type: string; value: string | number | boolean }> | Readonly<{ key: string; operation: "exists"; type: string }>;
type Calc = Readonly<{ operator: string; alias: string; key: string; keyType: string }> | Readonly<{ operator: "count"; alias: string }>;

const has = (key: string): Filter => ({ key, operation: "exists", type: "number" });
const f = (key: string, operation: string, value: string | number | boolean): Filter => ({
  key,
  operation,
  type: Number.isFinite(value) ? "number" : value === true || value === false ? "boolean" : "string",
  value,
});
const SPANS = [f("$metadata.service", "eq", "issues"), f("$metadata.type", "eq", "span")];
const count: Calc = { operator: "count", alias: "n" };

let failures = 0;
const result = object({ calculations: array(object({ alias: str, aggregates: array(object({ groupKey: maybe(str), value: num })) })) });

type Query = Readonly<{ filters: readonly Filter[]; calculations: readonly Calc[]; groupBy: readonly string[]; since: number }>;
// Most figures come from request spans. A line written after its request has answered (an event-stream send,
// an alarm) is a log, not a span attribute, and is counted with `logged`.
const LOGS = [f("$metadata.service", "eq", "issues")];
const query = (base: readonly Filter[], { filters, calculations, groupBy, since }: Query): ReadonlyMap<string, number> => {
  const body = {
    queryId: "adhoc",
    timeframe: { from: since, to },
    view: "calculations",
    limit: 100,
    parameters: { filters: [...base, ...filters], calculations, groupBys: groupBy.map((value) => ({ type: "string", value })) },
  };
  const out = execFileSync("npx", ["cf", "o11y", "telemetry", "query", "--body", JSON.stringify(body)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const parsed = andThen(json(out), result);
  // A result that does not decode is a failed query. It must never read as zero.
  failures += parsed.t === "none" ? 1 : 0;
  return new Map(
    getOr(parsed, { calculations: [] }).calculations.flatMap((c) =>
      c.aggregates.map((a) => [`${c.alias}${a.groupKey.t === "some" ? ` ${a.groupKey.value}` : ""}`, a.value] as const),
    ),
  );
};

const run = (q: Query): ReadonlyMap<string, number> => query(SPANS, q);
const logged = (q: Query): ReadonlyMap<string, number> => query(LOGS, q);

const total = (m: ReadonlyMap<string, number>): number => [...m.values()].reduce((a, b) => a + b, 0);
const one = (m: ReadonlyMap<string, number>, alias: string): number => getOr(head([...m].filter(([k]) => k.startsWith(alias)).map(([, v]) => v)), 0);

const WRITES = ["issue.create", "issue.patch", "comment.add", "comment.edit", "comment.remove", "namespace.create", "namespace.patch"];
const ISSUE_PATHS = ["issue.create", "issue.get", "issue.patch", "issue.list", "comment.add", "comment.edit", "comment.remove", "comment.list"];

const zero: readonly (readonly [string, readonly Filter[]])[] = [
  ["reads touch no shard", [f("op", "in", "issue.get,namespace.get"), f("touch.shard", "gt", 0)]],
  ["no issue path calls config directly", [f("op", "in", ISSUE_PATHS.join(",")), f("touch.config", "gt", 0)]],
  ["no issue path calls a namespace object directly", [f("op", "in", ISSUE_PATHS.join(",")), f("touch.namespace", "gt", 0)]],
  ["a successful write touches one entity", [f("op", "in", WRITES.join(",")), f("outcome", "eq", "ok"), f("touch.entities", "neq", 1)]],
  ["a write touches at most one shard", [f("op", "in", "issue.create,issue.patch"), f("touch.shard", "gt", 1)]],
  // A 500 is a bug, always. The only 5xx the service may answer is a bounded 503.
  ["no 5xx other than 503", [f("status", "gte", 500), f("status", "neq", 503)]],
  ["token minting touches nothing", [f("op", "eq", "token.mint"), f("touch.total", "gt", 0)]],
];

console.log(`issues.ivar.workers.dev, last ${minutes} min\n`);
const requests = run({ filters: [{ key: "op", operation: "exists", type: "string" }], calculations: [count], groupBy: ["op"], since: from });
console.log(`requests by op: ${[...requests].map(([k, v]) => `${k.replace("n ", "")}=${v}`).join("  ")}\n`);

const broken = zero.map(([claim, filters]) => {
  const n = total(run({ filters, calculations: [count], groupBy: [], since: from }));
  console.log(`${n === 0 ? "ok  " : "FAIL"} ${String(n).padStart(6)}  ${claim}`);
  return n;
});

// ---- the SLO -----------------------------------------------------------------------------------------
// SLI: the share of requests the service answered without a server error. A 4xx is the client's and counts
// as good; any 5xx is bad. SLO: 99.9% while in alpha (set 2026-12-05; 99.99% is the target at release) over a rolling 7 days (the telemetry's retention). The error budget
// is the 0.01% that may fail. Burn rate is how fast it is being spent: 1 means exactly on budget.
// Alerts are the standard multi-window pair: page when a long and a short window both burn fast.
const SLO = 0.999;
const DAY = 1440;
const REQUESTS: readonly Filter[] = [{ key: "status", operation: "exists", type: "number" }, { key: "op", operation: "exists", type: "string" }];
// Tooling (smoke, canary, sweeps) runs under accounts named internal-*. The SLO is judged on everything; the
// customer line leaves those accounts out, so a quiet customer is not hidden behind healthy canary traffic.
const INTERNAL = f("account", "starts_with", "internal-");
// Fault injection (docs/chaos.md): a request a fault rule was armed for carries `fault.armed` on its wide
// event. An experiment on an internal account is expected to fail requests, and must not page anybody or
// spend the budget: those requests are counted on a line of their own and left out of the SLI and the burn.
// A WIDENED rule reaches customers, and what it breaks a customer really saw: those requests stay in the SLI,
// the burn and the customer line, and are counted beside them so the cause is in view.
const FAULTED: Filter = { key: "fault.armed", operation: "exists", type: "string" };
const BAD = f("status", "gte", 500);
const tally = (filters: readonly Filter[], since: number): number => total(run({ filters, calculations: [count], groupBy: [], since }));
type Sli = Readonly<{ all: number; bad: number; burn: number; internal: number; internal_bad: number; faulted: number; faulted_bad: number; experiment: number; experiment_bad: number }>;
const sli = (mins: number): Sli => {
  const since = to - mins * 60_000;
  // experiment: faulted and internal. widened: faulted and not internal (the difference).
  const [faulted, faulted_bad, experiment, experiment_bad] = [[FAULTED], [FAULTED, BAD], [FAULTED, INTERNAL], [FAULTED, INTERNAL, BAD]].map((filters) => tally([...REQUESTS, ...filters], since));
  const all = tally(REQUESTS, since) - getOr(option(experiment), 0);
  const bad = tally([...REQUESTS, BAD], since) - getOr(option(experiment_bad), 0);
  return {
    all,
    bad,
    burn: all === 0 ? 0 : bad / all / (1 - SLO),
    internal: tally([...REQUESTS, INTERNAL], since) - getOr(option(experiment), 0),
    internal_bad: tally([...REQUESTS, INTERNAL, BAD], since) - getOr(option(experiment_bad), 0),
    faulted: getOr(option(faulted), 0),
    faulted_bad: getOr(option(faulted_bad), 0),
    experiment: getOr(option(experiment), 0),
    experiment_bad: getOr(option(experiment_bad), 0),
  };
};
// The service took its first request on 2026-12-05. Until it is a week old the window is its whole life, and
// the label says how long that is: "over 7 days" on 36 hours of data would overstate the evidence.
const LAUNCH = Date.parse("2026-12-05T16:18:00Z");
const windowMinutes = Math.min(7 * DAY, Math.floor((to - LAUNCH) / 60_000));
const windowLabel = windowMinutes === 7 * DAY ? "over 7 days" : `over ${(windowMinutes / DAY).toFixed(1)} days (since launch; 7-day window from 2026-12-12)`;
const week = sli(windowMinutes);
const budget = week.all * (1 - SLO);
const alerts: readonly (readonly [string, number, number, number])[] = [
  ["page  ", 60, 5, 14.4], // 2% of a 30-day budget in an hour
  ["ticket", 360, 30, 6], // 5% in six hours
];
const fired = alerts.map(([name, long, short, limit]) => {
  const [l, sh] = [sli(long), sli(short)];
  const on = l.burn > limit && sh.burn > limit;
  console.log(`${on ? "FIRE" : "ok  "} ${name} burn ${l.burn.toFixed(1)}x over ${long} min, ${sh.burn.toFixed(1)}x over ${short} min (fires above ${limit}x on both)`);
  return on;
});
const availability = week.all === 0 ? 1 : 1 - week.bad / week.all;
const by = run({ filters: [...REQUESTS, f("status", "gte", 500)], calculations: [count], groupBy: ["op"], since: to - windowMinutes * 60_000 });
console.log(`
${week.bad <= budget ? "ok  " : "FAIL"} SLO ${SLO * 100}% ${windowLabel}: ${(availability * 100).toFixed(4)}%   ${week.bad} bad of ${week.all}   budget ${budget.toFixed(1)}, ${((week.bad / Math.max(budget, 1e-9)) * 100).toFixed(0)}% spent
     customer traffic: ${week.bad - week.internal_bad} bad of ${week.all - week.internal}   internal (accounts internal-*): ${week.internal_bad} bad of ${week.internal}
     faulted on purpose, internal accounts (not in any figure above): ${week.experiment_bad} bad of ${week.experiment}
${week.faulted - week.experiment === 0 ? "ok  " : "NOTE"} faulted on purpose, customer accounts (a widened rule; counted above, and in the burn): ${week.faulted_bad - week.experiment_bad} bad of ${week.faulted - week.experiment}
     bad by op: ${[...by].map(([k, v]) => `${k.replace("n ", "")}=${v}`).join("  ")}`);

const lag = run({
  filters: [has("index_lag_ms")],
  calculations: [
    { operator: "median", alias: "p50", key: "index_lag_ms", keyType: "number" },
    { operator: "p99", alias: "p99", key: "index_lag_ms", keyType: "number" },
    { operator: "max", alias: "max", key: "index_lag_ms", keyType: "number" },
  ],
  groupBy: [],
  since: from,
});
const unindexed = total(run({ filters: [f("indexed", "eq", false), f("op", "in", "issue.create,issue.patch,namespace.create,namespace.patch")], calculations: [count], groupBy: [], since: from }));
const misses = total(run({ filters: [f("config.miss", "gt", 0)], calculations: [count], groupBy: [], since: from }));
const lists = total(run({ filters: [f("op", "eq", "issue.list")], calculations: [count], groupBy: [], since: from }));
const fanouts = run({
  filters: [has("shards.read")],
  calculations: [
    count,
    { operator: "sum", alias: "fetched", key: "rows.fetched", keyType: "number" },
    { operator: "sum", alias: "returned", key: "rows.returned", keyType: "number" },
  ],
  groupBy: [],
  since: from,
});
const cache = run({ filters: [f("op", "eq", "issue.list")], calculations: [count], groupBy: ["cache.status"], since: from });
const canary = run({ filters: [f("op", "eq", "canary")], calculations: [count], groupBy: ["result", "failed"], since: from });
const stream = logged({ filters: [f("span", "eq", "stream.send")], calculations: [count], groupBy: ["outcome"], since: from });
const puts = run({ filters: [f("method", "eq", "put")], calculations: [count], groupBy: ["cloudflare.durable_object.id"], since: from });

console.log(`
visibility    index_lag_ms p50=${one(lag, "p50")} p99=${one(lag, "p99")} max=${one(lag, "max")}   indexed=false: ${unindexed}
config        requests that missed the config cache: ${misses}
collapsing    ${one(fanouts, "n")} fan-outs for ${lists} list requests   cache: ${[...cache].map(([k, v]) => `${k.replace("n ", "")}=${v}`).join(" ")}
pagination    rows fetched / returned = ${one(fanouts, "fetched")} / ${one(fanouts, "returned")}
shard writes  busiest shard: ${Math.max(0, ...puts.values())} puts in ${minutes} min across ${puts.size} shards
events        stream sends: ${[...stream].map(([k, v]) => `${k.replace("n ", "")}=${v}`).join(" ")}
canary        ${[...canary].map(([k, v]) => `${k.replace("n ", "")}: ${v}`).join("  ")}`);

console.log(failures === 0 ? "" : `\nERROR: ${failures} queries failed to decode; nothing above is trustworthy`);
process.exitCode = broken.some((n) => n > 0) || failures > 0 || fired.some((x) => x) ? 1 : 0;
