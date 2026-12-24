// The invariant queries, run against Workers Observability in production, and the SLO, from Analytics Engine.
//   node --env-file=.env bin/q.ts [minutes]          (default: the last 30 minutes)
// The first five claims must count zero. The rest are measurements.
import { execFileSync, spawnSync } from "node:child_process";
import { anything, array, int, intText, json, maybe, num, object, str } from "../src/core/decode.ts";
import type { Option } from "../src/core/option.ts";
import { andThen, getOr, head, map, match, none, option, orElse, when } from "../src/core/option.ts";
import type { Count } from "../src/core/slo.ts";
import { MIN_BAD, OBJECTIVE, RULES, burnOf, fires } from "../src/core/slo.ts";
import { COLUMN } from "../src/requests.ts";
import { deployment } from "../ops/deployment.ts";

const { worker: WORKER, dataset: DATASET } = deployment(process.env);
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
const SPANS = [f("$metadata.service", "eq", WORKER), f("$metadata.type", "eq", "span")];
const count: Calc = { operator: "count", alias: "n" };

let failures = 0;
const result = object({ calculations: array(object({ alias: str, aggregates: array(object({ groupKey: maybe(str), value: num })) })) });

type Query = Readonly<{ filters: readonly Filter[]; calculations: readonly Calc[]; groupBy: readonly string[]; since: number }>;
// Most figures come from request spans. A line written after its request has answered (an event-stream send,
// an alarm) is a log, not a span attribute, and is counted with `logged`.
const LOGS = [f("$metadata.service", "eq", WORKER)];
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
  // Since 2026-12-07 02:40 UTC every mint is recorded in its account's object (recordMint), and that call
  // is a mint's only touch (src/entry/gateway.ts `mintToken`: touched is the record's one config touch; the
  // authentication's touches are not added). A refused mint touches nothing. So 0 or 1, never more.
  ["a token mint touches at most its account's config", [f("op", "eq", "token.mint"), f("touch.total", "gt", 1)]],
];

console.log(`${WORKER}, last ${minutes} min\n`);
const requests = run({ filters: [{ key: "op", operation: "exists", type: "string" }], calculations: [count], groupBy: ["op"], since: from });
console.log(`requests by op: ${[...requests].map(([k, v]) => `${k.replace("n ", "")}=${v}`).join("  ")}\n`);

const broken = zero.map(([claim, filters]) => {
  const n = total(run({ filters, calculations: [count], groupBy: [], since: from }));
  console.log(`${n === 0 ? "ok  " : "FAIL"} ${String(n).padStart(6)}  ${claim}`);
  return n;
});

// ---- the SLO -----------------------------------------------------------------------------------------
// SLI: the share of requests the service answered without a server error. A 4xx is the client's and counts
// as good; any 5xx is bad. SLO: 99.9% (set 2026-12-05, with 99.99% as the target later) over a
// rolling 7 days, with a 30-day line beside it. The error budget is the 0.1% that may fail. The SLI and the
// budget come from Analytics Engine (three months of data, SQL); Workers Observability (seven days) is the
// fallback when that cannot be read, and the source of the burn-rate alerts.
// Burn rate is how fast the budget is being spent: 1 means exactly on budget. The objective, the rules that page and
// what they mean are src/core/slo.ts; the service evaluates them itself (src/entry/alerts.ts).
const DAY = 1440;
const REQUESTS: readonly Filter[] = [{ key: "status", operation: "exists", type: "number" }, { key: "op", operation: "exists", type: "string" }];
// Tooling (smoke, canary, sweeps) runs under accounts named internal-*. The SLO is judged on everything; the
// customer line leaves those accounts out, so a quiet customer is not hidden behind healthy canary traffic.
const INTERNAL = f("account_id", "starts_with", "internal-");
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
    burn: burnOf({ all, bad }),
    internal: tally([...REQUESTS, INTERNAL], since) - getOr(option(experiment), 0),
    internal_bad: tally([...REQUESTS, INTERNAL, BAD], since) - getOr(option(experiment_bad), 0),
    faulted: getOr(option(faulted), 0),
    faulted_bad: getOr(option(faulted_bad), 0),
    experiment: getOr(option(experiment), 0),
    experiment_bad: getOr(option(experiment_bad), 0),
  };
};
// The rules the service pages by (src/core/slo.ts), on the same requests: customers' alone, a widened fault's included.
// Read here from Workers Observability and not from Analytics Engine: an Analytics Engine point took 47 to 70 s to
// become visible when measured (notebook, 2026-12-05 19:20 UTC), and this is asked about the last minutes.
const customers = (mins: number): Count => {
  const all = sli(mins);
  return { all: all.all - all.internal, bad: all.bad - all.internal_bad };
};
const fired = RULES.map((rule) => {
  const [long, short] = [customers(rule.long_minutes), customers(rule.short_minutes)];
  const on = fires(rule, { long, short });
  console.log(`${on ? "FIRE" : "ok  "} ${rule.severity.padEnd(6)} customers' burn ${burnOf(long).toFixed(1)}x over ${rule.long_minutes} min (${long.bad} bad), ${burnOf(short).toFixed(1)}x over ${rule.short_minutes} min (fires from ${rule.burn}x on both, and ${MIN_BAD} bad)`);
  return on;
});

// The SLI and the budget, over a window that is labelled with how much evidence it holds.
type Slo = Readonly<{ label: string; source: string; sli: Sli; bad_by_op: string }>;
const days = (mins: number): string => (mins / DAY).toFixed(1);
const utc = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

// From Workers Observability, which keeps 7 days.
const observed = (): Slo => {
  const mins = 7 * DAY;
  const by = run({ filters: [...REQUESTS, BAD], calculations: [count], groupBy: ["op"], since: to - mins * 60_000 });
  return {
    label: "over 7 days (or since the first request, if that is later)",
    source: "Workers Observability",
    sli: sli(mins),
    bad_by_op: [...by].map(([k, v]) => `${k.replace("n ", "")}=${v}`).join("  "),
  };
};

// From Analytics Engine (src/requests.ts: one point per gateway request), which keeps three months. Counts
// are sum(_sample_interval): a point written when the index was being sampled stands for that many requests.
// Queried with the `cf` login, so no API token is needed. Every query is bounded at 60 s.
const sql = (text: string): Option<readonly unknown[]> => {
  const ran = spawnSync("npx", ["cf", "analytics-engine", "sql", "query", "--body", `${text} FORMAT JSON`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 });
  return ran.status === 0 ? map(andThen(json(ran.stdout), object({ data: array(anything) })), (decoded) => decoded.data) : none;
};
// UInt64 comes back as a string, UInt32 as a number.
const counted = (u: unknown): Option<number> => orElse(intText(u), () => int(u));
const is = (column: string): string => `${column} = 'true'`;
const EXPERIMENT = `(${is(COLUMN.internal)} AND ${is(COLUMN.faulted)})`;
const FAILED = `${COLUMN.status} >= 500`;
const SPLIT = {
  all: `NOT ${EXPERIMENT}`,
  bad: `NOT ${EXPERIMENT} AND ${FAILED}`,
  internal: `NOT ${EXPERIMENT} AND ${is(COLUMN.internal)}`,
  internal_bad: `NOT ${EXPERIMENT} AND ${is(COLUMN.internal)} AND ${FAILED}`,
  faulted: is(COLUMN.faulted),
  faulted_bad: `${is(COLUMN.faulted)} AND ${FAILED}`,
  experiment: EXPERIMENT,
  experiment_bad: `${EXPERIMENT} AND ${FAILED}`,
} as const;
const counts = object({ all: counted, bad: counted, internal: counted, internal_bad: counted, faulted: counted, faulted_bad: counted, experiment: counted, experiment_bad: counted });
const TO_SECONDS = Math.floor(to / 1000);
// `start`: unix seconds, the first second in the window.
const within = (start: number): string => `timestamp >= toDateTime(${start}) AND timestamp <= toDateTime(${TO_SECONDS})`;
const analysed = (start: number): Option<Slo> => {
  const fields = Object.entries(SPLIT).map(([name, condition]) => `sumIf(_sample_interval, ${condition}) AS ${name}`);
  const sums = andThen(andThen(sql(`SELECT ${fields.join(", ")} FROM ${DATASET} WHERE ${within(start)}`), head), counts);
  const by = andThen(sql(`SELECT ${COLUMN.op} AS op, sum(_sample_interval) AS n FROM ${DATASET} WHERE ${within(start)} AND ${FAILED} GROUP BY op ORDER BY n DESC`), (rows) => array(object({ op: str, n: counted }))(rows));
  return andThen(sums, (s) => map(by, (ops) => ({ label: "", source: "Analytics Engine", sli: { ...s, burn: burnOf(s) }, bad_by_op: ops.map((o) => `${o.op}=${o.n}`).join("  ") })));
};
// When the dataset's data begins; none when it holds nothing yet or cannot be read.
const begun = andThen(andThen(sql(`SELECT toUnixTimestamp(min(timestamp)) AS first, sum(_sample_interval) AS n FROM ${DATASET}`), head), (row) =>
  andThen(object({ first: counted, n: counted })(row), (r) => when(r.n > 0, () => r.first * 1000)),
);
const lasted = getOr(map(begun, (first) => Math.floor((to - first) / 60_000)), 0);
const spanOf = (mins: number): string => (mins < DAY ? `${(mins / 60).toFixed(1)} hours` : `${days(mins)} days`);
const labelled = (window: number): string =>
  lasted >= window ? `over ${days(window)} days` : `over ${spanOf(lasted)} (since Analytics Engine data began ${getOr(map(begun, utc), "")}; ${days(window)}-day window from ${getOr(map(begun, (first) => utc(first + window * 60_000)), "")})`;
// The window starts `window` minutes ago, or where the data starts if that is later.
const fromAnalytics = (window: number): Option<Slo> =>
  andThen(begun, (first) => map(analysed(Math.max(TO_SECONDS - window * 60, Math.floor(first / 1000))), (slo) => ({ ...slo, label: labelled(window) })));
const week = match(fromAnalytics(7 * DAY), {
  some: (slo) => slo,
  none: () => {
    console.log(`\nNOTE Analytics Engine dataset ${DATASET} has no data or could not be read; the SLO below is from Workers Observability`);
    return observed();
  },
});

const sloLine = (slo: Slo): string => {
  const budget = slo.sli.all * (1 - OBJECTIVE);
  const availability = slo.sli.all === 0 ? 1 : 1 - slo.sli.bad / slo.sli.all;
  return `${slo.sli.bad <= budget ? "ok  " : "FAIL"} SLO ${OBJECTIVE * 100}% ${slo.label}: ${(availability * 100).toFixed(4)}%   ${slo.sli.bad} bad of ${slo.sli.all}   budget ${budget.toFixed(1)}, ${((slo.sli.bad / Math.max(budget, 1e-9)) * 100).toFixed(0)}% spent   (${slo.source})`;
};
// The 30-day line once the data is older than the 7-day window; until then it would repeat the line above.
const month = lasted > 7 * DAY ? fromAnalytics(30 * DAY) : none;
const s = week.sli;
console.log(`
${sloLine(week)}
     customer traffic: ${s.bad - s.internal_bad} bad of ${s.all - s.internal}   internal (accounts internal-*): ${s.internal_bad} bad of ${s.internal}
     faulted on purpose, internal accounts (not in any figure above): ${s.experiment_bad} bad of ${s.experiment}
${s.faulted - s.experiment === 0 ? "ok  " : "NOTE"} faulted on purpose, customer accounts (a widened rule; counted above, and in the burn): ${s.faulted_bad - s.experiment_bad} bad of ${s.faulted - s.experiment}
     bad by op: ${week.bad_by_op}
${match(month, { some: sloLine, none: () => `     30-day line: from ${getOr(map(begun, (first) => utc(first + 7 * DAY * 60_000)), "when Analytics Engine holds data")}, once the data is older than 7 days` })}`);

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
const canary = run({ filters: [f("op", "eq", "canary")], calculations: [count], groupBy: ["result", "failed", "canary.issue"], since: from });
// The canary's cron fires every 5 minutes (cloudflare.config.ts, approved 2026-12-07), so a window of N minutes
// holds about N / 5 runs: one fewer when a run's span lands after the window closes or its fire fell just
// before the window opened. Fewer than that, or any failed run, is worth a look. Every run uses one issue, `canary`.
const CANARY_EVERY_MINUTES = 5;
const canaryExpected = Math.floor(minutes / CANARY_EVERY_MINUTES);
const canaryRuns = total(canary);
const canaryPassed = total(new Map([...canary].filter(([k]) => k.startsWith("n pass"))));
const canaryHealthy = canaryRuns >= canaryExpected - 1 && canaryPassed === canaryRuns;
const stream = logged({ filters: [f("span", "eq", "stream.send")], calculations: [count], groupBy: ["outcome"], since: from });
const puts = run({ filters: [f("method", "eq", "put")], calculations: [count], groupBy: ["cloudflare.durable_object.id"], since: from });

console.log(`
visibility    index_lag_ms p50=${one(lag, "p50")} p99=${one(lag, "p99")} max=${one(lag, "max")}   indexed=false: ${unindexed}
config        requests that missed the config cache: ${misses}
collapsing    ${one(fanouts, "n")} fan-outs for ${lists} list requests   cache: ${[...cache].map(([k, v]) => `${k.replace("n ", "")}=${v}`).join(" ")}
pagination    rows fetched / returned = ${one(fanouts, "fetched")} / ${one(fanouts, "returned")}
shard writes  busiest shard: ${Math.max(0, ...puts.values())} puts in ${minutes} min across ${puts.size} shards
events        stream sends: ${[...stream].map(([k, v]) => `${k.replace("n ", "")}=${v}`).join(" ")}
${canaryHealthy ? "ok  " : "NOTE"} canary   ${canaryPassed} of ${canaryRuns} runs passed, about ${canaryExpected} expected (every ${CANARY_EVERY_MINUTES} min)   ${[...canary].map(([k, v]) => `${k.replace("n ", "")}: ${v}`).join("  ")}`);

console.log(failures === 0 ? "" : `\nERROR: ${failures} queries failed to decode; nothing above is trustworthy`);
process.exitCode = broken.some((n) => n > 0) || failures > 0 || fired.some((x) => x) ? 1 : 0;
