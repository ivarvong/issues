// What the service costs in Durable Objects, by operation and by object method, from Workers Observability.
//   node --env-file=.env bin/cost.ts [minutes]     (default: the last 60 minutes)
// Two kinds of wide event are read (docs/internals.md "Cost" says what each field is and what it leaves out):
//   `gateway`  one per request: what the objects it reached reported back (`cost.do_requests`, `cost.rows_read`,
//              `cost.rows_written`, `cost.alarms_set`). Work an object does after it replies is not in it.
//   `object`   one per object method call or alarm, written when the invocation is over: everything it used,
//              and `cost.active_ms`, the wall time it kept the object active (the proxy for billed duration).
// The estimate is usage at Cloudflare's LIST prices, per million operations, with no included allowance taken
// off: what the next million costs once the allowance is used. Stored data is not estimated here.
import { execFileSync } from "node:child_process";
import { array, json, num, object, str } from "../src/core/decode.ts";
import { andThen, getOr, lookup, option } from "../src/core/option.ts";
import { deployment } from "../ops/deployment.ts";

const WORKER = deployment(process.env).worker;
// https://developers.cloudflare.com/durable-objects/platform/pricing/ (Workers Paid, SQLite storage backend), read 2026-12-06.
const PRICED = "2026-12-06";
const DOLLARS_PER_MILLION_REQUESTS = 0.15;
const DOLLARS_PER_MILLION_ROWS_READ = 0.001;
const DOLLARS_PER_MILLION_ROWS_WRITTEN = 1;
const DOLLARS_PER_MILLION_GIGABYTE_SECONDS = 12.5;
// "Duration billing charges for the 128 MB of memory your Durable Object is allocated, regardless of actual usage."
const BILLED_GIGABYTES = 0.128;
// One millisecond of activity on each of a million invocations, in dollars.
const DOLLARS_PER_MILLION_ACTIVE_MILLISECONDS = (BILLED_GIGABYTES / 1000) * DOLLARS_PER_MILLION_GIGABYTE_SECONDS;

const minutes = Number(getOr(option(process.argv[2]), "60"));
const to = Date.now();
type Group = Readonly<{ type: "string"; value: string }>;
type Calculation = Readonly<{ operator: string; alias: string }> | Readonly<{ operator: string; alias: string; key: string; keyType: "number" }>;
const result = object({ calculations: array(object({ alias: str, aggregates: array(object({ value: num, groupKey: str })) })) });
// group key (the group's values, joined by the service with " ⬤ ") -> calculation alias -> value.
type Table = Readonly<Record<string, Readonly<Record<string, number>>>>;
const state = { undecoded: 0 };
const query = ({ span, groups, calculations }: Readonly<{ span: string; groups: readonly string[]; calculations: readonly Calculation[] }>): Table => {
  const body = {
    queryId: "adhoc",
    timeframe: { from: to - minutes * 60_000, to },
    view: "calculations",
    limit: 500,
    parameters: {
      filters: [{ key: "$metadata.service", operation: "eq", type: "string", value: WORKER }, { key: "span", operation: "eq", type: "string", value: span }],
      calculations,
      groupBys: groups.map((value): Group => ({ type: "string", value })),
    },
  };
  // A result that does not decode is no data, and is said so at the end: it must never read as a zero cost.
  const out = execFileSync("npx", ["cf", "o11y", "telemetry", "query", "--body", JSON.stringify(body)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const parsed = andThen(json(out), result);
  state.undecoded += parsed.t === "none" ? 1 : 0;
  return getOr(parsed, { calculations: [] }).calculations.reduce<Table>((table, calculation) => calculation.aggregates.reduce<Table>((rows, cell) => ({ ...rows, [cell.groupKey]: { ...getOr(lookup(rows, cell.groupKey), {}), [calculation.alias]: cell.value } }), table), {});
};

// One measure of one kind of event, by group: how many events, and its sum, median, p99 and maximum.
const STATISTICS = ["sum", "median", "p99", "max"] as const;
const measured = ({ span, groups, key }: Readonly<{ span: string; groups: readonly string[]; key: string }>): Table =>
  query({ span, groups, calculations: [{ operator: "count", alias: "count" }, ...STATISTICS.map((operator): Calculation => ({ operator, alias: operator, key, keyType: "number" }))] });
const at = ({ table, row, alias }: Readonly<{ table: Table; row: string; alias: string }>): number => getOr(andThen(lookup(table, row), (cells) => lookup(cells, alias)), 0);
const mean = ({ table, row }: Readonly<{ table: Table; row: string }>): number => {
  const count = at({ table, row, alias: "count" });
  return count === 0 ? 0 : at({ table, row, alias: "sum" }) / count;
};
const spread = ({ table, row }: Readonly<{ table: Table; row: string }>): string => ["median", "p99", "max"].map((alias) => String(Math.round(at({ table, row, alias })))).join("/").padStart(16);
const dollars = (amount: number): string => `$${amount.toFixed(amount < 10 ? 3 : 2)}`.padStart(10);
const rowsOf = (tables: readonly Table[]): readonly string[] => [...new Set(tables.flatMap((table) => Object.keys(table)))].toSorted();
const SEPARATOR = " ⬤ ";

// ---- by operation: the gateway's wide events -------------------------------------------------------------
const GATEWAY = ["cost.do_requests", "cost.rows_read", "cost.rows_written", "cost.alarms_set"] as const;
const [requests, read, written, alarms] = GATEWAY.map((key) => measured({ span: "gateway", groups: ["op"], key }));
// ---- by object method: the objects' own wide events ------------------------------------------------------
const OBJECT = ["cost.rows_read", "cost.rows_written", "cost.alarms_set", "cost.active_ms", "cost.statements"] as const;
const [objectRead, objectWritten, objectAlarms, objectActive, objectStatements] = OBJECT.map((key) => measured({ span: "object", groups: ["object", "method"], key }));
const empty: Table = {};
const tables = { requests: getOr(option(requests), empty), read: getOr(option(read), empty), written: getOr(option(written), empty), alarms: getOr(option(alarms), empty) };
const objects = { read: getOr(option(objectRead), empty), written: getOr(option(objectWritten), empty), alarms: getOr(option(objectAlarms), empty), active: getOr(option(objectActive), empty), statements: getOr(option(objectStatements), empty) };

// Which object methods serve an operation (spec.md "Touch ledger"): whose active time is the operation's. A
// list reads every shard of its pool, so its time is per shard read.
const SERVED_BY: Readonly<Record<string, readonly string[]>> = {
  "issue.create": ["IssueDO ⬤ create", "IndexShard ⬤ put"],
  "issue.get": ["IssueDO ⬤ get"],
  "issue.patch": ["IssueDO ⬤ patch", "IndexShard ⬤ put"],
  "comment.add": ["IssueDO ⬤ addComment", "IndexShard ⬤ put"],
  "comment.edit": ["IssueDO ⬤ editComment"],
  "comment.remove": ["IssueDO ⬤ removeComment", "IndexShard ⬤ put"],
  "comment.list": ["IssueDO ⬤ listComments"],
  "issue.list": ["IndexShard ⬤ top"],
  "namespace.create": ["NamespaceDO ⬤ create", "IndexShard ⬤ put"],
  "namespace.get": ["NamespaceDO ⬤ get"],
  "namespace.patch": ["NamespaceDO ⬤ patch", "IndexShard ⬤ put"],
  "namespace.list": ["IndexShard ⬤ top"],
  "token.revoke": ["AccountDO ⬤ revoke"],
  "overrides.get": ["AccountDO ⬤ getFlagOverrides"],
  "overrides.put": ["AccountDO ⬤ setFlagOverrides"],
  "flags.get": ["FlagReplicaDO ⬤ rpc"],
  "flags.put": ["FlagReplicaDO ⬤ rpc"],
};
const activeOf = (op: string): number => getOr(lookup(SERVED_BY, op), []).reduce((total, row) => total + mean({ table: objects.active, row }), 0);

console.log(`issues: Durable Object cost, last ${minutes} min. List prices as of ${PRICED}: requests $${DOLLARS_PER_MILLION_REQUESTS}/M, rows read $${DOLLARS_PER_MILLION_ROWS_READ}/M, rows written $${DOLLARS_PER_MILLION_ROWS_WRITTEN}/M, duration $${DOLLARS_PER_MILLION_GIGABYTE_SECONDS}/M GB-s at ${BILLED_GIGABYTES} GB\n`);
console.log("By operation (gateway events: what the objects reported back). median/p99/max per request; $ per million operations.");
console.log(`${"op".padEnd(18)}${"count".padStart(8)}${"requests".padStart(16)}${"rows read".padStart(16)}${"rows written".padStart(16)}${"active ms".padStart(10)}${"$requests".padStart(10)}${"$read".padStart(10)}${"$written".padStart(10)}${"$duration".padStart(10)}${"$total".padStart(10)}`);
const operations = rowsOf([tables.requests, tables.read, tables.written]);
operations.forEach((op) => {
  const price = {
    requests: mean({ table: tables.requests, row: op }) * DOLLARS_PER_MILLION_REQUESTS,
    read: mean({ table: tables.read, row: op }) * DOLLARS_PER_MILLION_ROWS_READ,
    // Each setAlarm() is billed as one more row written.
    written: (mean({ table: tables.written, row: op }) + mean({ table: tables.alarms, row: op })) * DOLLARS_PER_MILLION_ROWS_WRITTEN,
    duration: activeOf(op) * DOLLARS_PER_MILLION_ACTIVE_MILLISECONDS,
  };
  console.log(
    `${op.padEnd(18)}${String(at({ table: tables.requests, row: op, alias: "count" })).padStart(8)}${spread({ table: tables.requests, row: op })}${spread({ table: tables.read, row: op })}${spread({ table: tables.written, row: op })}${String(Math.round(activeOf(op))).padStart(10)}${dollars(price.requests)}${dollars(price.read)}${dollars(price.written)}${dollars(price.duration)}${dollars(price.requests + price.read + price.written + price.duration)}`,
  );
});
console.log(operations.length === 0 ? "no gateway events with cost fields in this window\n" : "active ms: the mean active time of the object methods that serve the operation (one shard read, for a list)\n");

console.log("By object method (object events: everything the invocation used, behind its reply included). median/p99/max per invocation; $ per million invocations, the request itself included.");
console.log(`${"object.method".padEnd(34)}${"count".padStart(8)}${"statements".padStart(16)}${"rows read".padStart(16)}${"rows written".padStart(16)}${"active ms".padStart(16)}${"$written".padStart(10)}${"$duration".padStart(10)}${"$total".padStart(10)}`);
const methods = rowsOf([objects.read, objects.written, objects.active]);
methods.forEach((row) => {
  const price = {
    read: mean({ table: objects.read, row }) * DOLLARS_PER_MILLION_ROWS_READ,
    written: (mean({ table: objects.written, row }) + mean({ table: objects.alarms, row })) * DOLLARS_PER_MILLION_ROWS_WRITTEN,
    duration: mean({ table: objects.active, row }) * DOLLARS_PER_MILLION_ACTIVE_MILLISECONDS,
  };
  console.log(
    `${row.replace(SEPARATOR, ".").padEnd(34)}${String(at({ table: objects.active, row, alias: "count" })).padStart(8)}${spread({ table: objects.statements, row })}${spread({ table: objects.read, row })}${spread({ table: objects.written, row })}${spread({ table: objects.active, row })}${dollars(price.written)}${dollars(price.duration)}${dollars(DOLLARS_PER_MILLION_REQUESTS + price.read + price.written + price.duration)}`,
  );
});
console.log(methods.length === 0 ? "no object events in this window" : "");
console.log(state.undecoded === 0 ? "" : `note: ${state.undecoded} of ${GATEWAY.length + OBJECT.length} queries gave no result that decodes (the query failed): their columns read 0`);
