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

const run = (filters: readonly Filter[], calculations: readonly Calc[], groupBy: readonly string[]): ReadonlyMap<string, number> => {
  const body = {
    queryId: "adhoc",
    timeframe: { from, to },
    view: "calculations",
    limit: 100,
    parameters: { filters: [...SPANS, ...filters], calculations, groupBys: groupBy.map((value) => ({ type: "string", value })) },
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

const total = (m: ReadonlyMap<string, number>): number => [...m.values()].reduce((a, b) => a + b, 0);
const one = (m: ReadonlyMap<string, number>, alias: string): number => getOr(head([...m].filter(([k]) => k.startsWith(alias)).map(([, v]) => v)), 0);

const WRITES = ["issue.create", "issue.patch", "comment.add", "comment.edit", "comment.remove", "ns.create", "ns.patch"];
const ISSUE_PATHS = ["issue.create", "issue.get", "issue.patch", "issue.list", "comment.add", "comment.edit", "comment.remove", "comment.list"];

const zero: readonly (readonly [string, readonly Filter[]])[] = [
  ["reads touch no shard", [f("op", "in", "issue.get,ns.get"), f("touch.shard", "gt", 0)]],
  ["no issue path calls config directly", [f("op", "in", ISSUE_PATHS.join(",")), f("touch.config", "gt", 0)]],
  ["no issue path calls a namespace object directly", [f("op", "in", ISSUE_PATHS.join(",")), f("touch.ns", "gt", 0)]],
  ["a successful write touches one entity", [f("op", "in", WRITES.join(",")), f("outcome", "eq", "ok"), f("touch.entities", "neq", 1)]],
  ["a write touches at most one shard", [f("op", "in", "issue.create,issue.patch"), f("touch.shard", "gt", 1)]],
  // A 500 is a bug, always. The only 5xx the service may answer is a bounded 503.
  ["no 5xx other than 503", [f("status", "gte", 500), f("status", "neq", 503)]],
  ["token minting touches nothing", [f("op", "eq", "token.mint"), f("touch.total", "gt", 0)]],
];

console.log(`issues.ivar.workers.dev, last ${minutes} min\n`);
const requests = run([{ key: "op", operation: "exists", type: "string" }], [count], ["op"]);
console.log(`requests by op: ${[...requests].map(([k, v]) => `${k.replace("n ", "")}=${v}`).join("  ")}\n`);

const broken = zero.map(([claim, filters]) => {
  const n = total(run(filters, [count], []));
  console.log(`${n === 0 ? "ok  " : "FAIL"} ${String(n).padStart(6)}  ${claim}`);
  return n;
});

// The SLO: 99.9% of requests are answered without a 503. Every 503 burns it.
const SLO = 0.999;
const answered = total(run([{ key: "status", operation: "exists", type: "number" }, { key: "op", operation: "exists", type: "string" }], [count], []));
const unavailable = run([f("status", "eq", 503)], [count], ["op"]);
const burned = total(unavailable);
const availability = answered === 0 ? 1 : 1 - burned / answered;
const budget = Math.floor(answered * (1 - SLO));
console.log(`
${availability >= SLO ? "ok  " : "FAIL"} availability ${(availability * 100).toFixed(3)}% (target ${SLO * 100}%): ${burned} of ${answered} requests answered 503; budget ${budget}`);
console.log(`     503 by op: ${[...unavailable].map(([k, v]) => `${k.replace("n ", "")}=${v}`).join("  ")}`);

const lag = run([has("index_lag_ms")], [
  { operator: "median", alias: "p50", key: "index_lag_ms", keyType: "number" },
  { operator: "p99", alias: "p99", key: "index_lag_ms", keyType: "number" },
  { operator: "max", alias: "max", key: "index_lag_ms", keyType: "number" },
], []);
const unindexed = total(run([f("indexed", "eq", false), f("op", "in", "issue.create,issue.patch,ns.create,ns.patch")], [count], []));
const misses = total(run([f("config.miss", "gt", 0)], [count], []));
const lists = total(run([f("op", "eq", "issue.list")], [count], []));
const fanouts = run([has("shards.read")], [
  count,
  { operator: "sum", alias: "fetched", key: "rows.fetched", keyType: "number" },
  { operator: "sum", alias: "returned", key: "rows.returned", keyType: "number" },
], []);
const cache = run([f("op", "eq", "issue.list")], [count], ["cache.status"]);
const canary = run([f("op", "eq", "canary")], [count], ["result", "failed"]);
const stream = run([f("method", "eq", "send")], [count], ["outcome"]);
const puts = run([f("method", "eq", "put")], [count], ["cloudflare.durable_object.id"]);

console.log(`
visibility    index_lag_ms p50=${one(lag, "p50")} p99=${one(lag, "p99")} max=${one(lag, "max")}   indexed=false: ${unindexed}
config        requests that missed the config cache: ${misses}
collapsing    ${one(fanouts, "n")} fan-outs for ${lists} list requests   cache: ${[...cache].map(([k, v]) => `${k.replace("n ", "")}=${v}`).join(" ")}
pagination    rows fetched / returned = ${one(fanouts, "fetched")} / ${one(fanouts, "returned")}
shard writes  busiest shard: ${Math.max(0, ...puts.values())} puts in ${minutes} min across ${puts.size} shards
events        stream sends: ${[...stream].map(([k, v]) => `${k.replace("n ", "")}=${v}`).join(" ")}
canary        ${[...canary].map(([k, v]) => `${k.replace("n ", "")}: ${v}`).join("  ")}`);

console.log(failures === 0 ? "" : `\nERROR: ${failures} queries failed to decode; nothing above is trustworthy`);
process.exitCode = broken.some((n) => n > 0) || failures > 0 || availability < SLO ? 1 : 0;
