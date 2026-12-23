// Latency of reads that go through Workers Cache to an object, by which layer answered.
//   node --env-file=.env bin/reads.ts [minutes]     default 60
// Two sources, printed one after the other so they can be compared:
//   Workers Observability: log lines `read`, percentiles to p99.9, kept 7 days.
//   Basin table issues.reads: exact percentiles to p99.99, kept for good (rows arrive about a minute late).
// layer=cache is what a caller waited; layer=origin is the entrypoint behind the cache, the only reader of the object.
import { execFileSync } from "node:child_process";
import { array, json, num, object, str } from "../src/core/decode.ts";
import { andThen, getOr, map, option } from "../src/core/option.ts";
import { deployment } from "../ops/deployment.ts";

const WORKER = deployment(process.env).worker;
const minutes = Number(getOr(option(process.argv[2]), "60"));
const to = Date.now();
const from = to - minutes * 60_000;
const text = (key: string, value: string): unknown => ({ key, operation: "eq", type: "string", value });
const OPERATORS = ["count", "median", "p99", "p999", "max"];
const body = {
  queryId: "adhoc",
  timeframe: { from, to },
  view: "calculations",
  limit: 500,
  parameters: {
    filters: [text("$metadata.service", WORKER), text("span", "read")],
    calculations: OPERATORS.map((operator) => (operator === "count" ? { operator, alias: operator } : { operator, alias: operator, key: "read.took_ms", keyType: "number" })),
    groupBys: ["read.kind", "read.policy", "read.layer", "read.cache"].map((value) => ({ type: "string", value })),
  },
};
const out = execFileSync("npx", ["cf", "o11y", "telemetry", "query", "--body", JSON.stringify(body)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const group = object({ key: str, value: str });
const result = object({ calculations: array(object({ alias: str, aggregates: array(object({ value: num, groups: array(group) })) })) });
const parsed = getOr(andThen(json(out), result), { calculations: [] });
const cells = parsed.calculations.flatMap((c) => c.aggregates.map((a) => ({ row: a.groups.map((g) => g.value).join(" / "), alias: c.alias, value: a.value })));
const rows = [...new Set(cells.map((c) => c.row))].toSorted();
const WIDE = 96;
const cell = (row: string, alias: string): string => String(Math.round(getOr(map(option(cells.find((c) => c.row === row && c.alias === alias)), (c) => c.value), -1))).padStart(8);
console.log(`Workers Observability, last ${minutes} min (ms). kind / policy / layer / cache`);
console.log(`${"".padEnd(WIDE)}${OPERATORS.map((o) => o.padStart(8)).join("")}`);
rows.forEach((row) => console.log(`${row.padEnd(WIDE)}${OPERATORS.map((o) => cell(row, o)).join("")}`));
console.log(rows.length === 0 ? "no lines (or the query result did not decode)" : "");

const since = new Date(from).toISOString();
const sql = `SELECT read, policy, memo_ms, layer, cache, count(*) AS n, approx_percentile_cont(took_ms, 0.5) AS p50, approx_percentile_cont(took_ms, 0.99) AS p99, approx_percentile_cont(took_ms, 0.999) AS p999, approx_percentile_cont(took_ms, 0.9999) AS p9999, max(took_ms) AS max FROM issues.reads WHERE ts >= '${since}' GROUP BY read, policy, memo_ms, layer, cache ORDER BY read, policy, memo_ms, layer, cache`;
console.log(`Basin issues.reads, since ${since} (ms)`);
const table = object({ result: object({ rows: array(object({ read: str, policy: str, memo_ms: num, layer: str, cache: str, n: num, p50: num, p99: num, p999: num, p9999: num, max: num })) }) });
const answered = execFileSync("node", ["bin/basin.ts", sql], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const basin = getOr(andThen(json(getOr(option(answered.split("\n").find((line) => line.startsWith("{"))), "")), table), { result: { rows: [] } }).result.rows;
const COLUMNS = ["n", "p50", "p99", "p999", "p9999", "max"] as const;
console.log(`${"".padEnd(WIDE)}${COLUMNS.map((c) => c.padStart(8)).join("")}`);
basin.forEach((r) => console.log(`${`${r.read} / ${r.policy} / ${r.memo_ms} / ${r.layer} / ${r.cache}`.padEnd(WIDE)}${COLUMNS.map((c) => String(Math.round(r[c])).padStart(8)).join("")}`));
console.log(basin.length === 0 ? "no rows yet (or the query result did not decode)" : "");
