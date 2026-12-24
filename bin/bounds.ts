// Every RPC's bound against how long the call really takes, and version skew, from Workers Observability.
//   node --env-file=.env bin/bounds.ts [minutes]     (default: the last 60 minutes)
// Every call writes one `rpc.call` line (src/rpc.ts for the calls that predate the RPC library, src/rpc/client.ts
// for the library's): `site`, `object` and `kind` (the object class and the message kind, for library calls; a
// config read's kind otherwise), `took_ms`, `bound_ms`, `outcome`, and the build ids of both sides.
// A bound belongs near the call's own p99.9 to p99.99; this prints both so the gap is visible. A site with two
// bounds (`entity`: a read's and a write's) is two rows. docs/internals.md "RPC bounds" says what each bound is
// and what happens when it is hit.
import { execFileSync } from "node:child_process";
import { array, json, num, object, str } from "../src/core/decode.ts";
import { andThen, getOr, lookup, option } from "../src/core/option.ts";
import { deployment } from "../ops/deployment.ts";

const WORKER = deployment(process.env).worker;
const minutes = Number(getOr(option(process.argv[2]), "60"));
const to = Date.now();
type Group = Readonly<{ type: "string" | "number"; value: string }>;
type Calculation = Readonly<{ operator: string; alias: string }> | Readonly<{ operator: string; alias: string; key: string; keyType: "number" }>;
const result = object({ calculations: array(object({ alias: str, aggregates: array(object({ value: num, groupKey: str })) })) });
// One row per group: its key (the group's values, joined by the service with " ⬤ "), and each calculation by alias.
type Row = Readonly<{ key: readonly string[]; values: Readonly<Record<string, number>> }>;
const query = (groupBys: readonly Group[], calculations: readonly Calculation[]): readonly Row[] => {
  const body = {
    queryId: "adhoc",
    timeframe: { from: to - minutes * 60_000, to },
    view: "calculations",
    limit: 500,
    parameters: { filters: [{ key: "$metadata.service", operation: "eq", type: "string", value: WORKER }, { key: "span", operation: "eq", type: "string", value: "rpc.call" }], calculations, groupBys },
  };
  const out = execFileSync("npx", ["cf", "o11y", "telemetry", "query", "--body", JSON.stringify(body)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const cells = getOr(andThen(json(out), result), { calculations: [] }).calculations.flatMap((c) => c.aggregates.map((a) => ({ key: a.groupKey, alias: c.alias, value: a.value })));
  return [...new Set(cells.map((c) => c.key))].toSorted().map((key) => ({ key: key.split(" ⬤ "), values: Object.fromEntries(cells.filter((c) => c.key === key).map((c) => [c.alias, c.value] as const)) }));
};
const text = (group: string): Group => ({ type: "string", value: group });
const column = (row: Row, index: number): string => getOr(option(row.key[index]), "");
const cell = (row: Row, alias: string): string => String(Math.round(getOr(lookup(row.values, alias), -1))).padStart(8);

// ---- durations against bounds, by site, object, message kind and bound -----------------------------------
const OPERATORS = ["count", "median", "p99", "p999", "max"];
const durations = query(
  [text("site"), text("object"), text("kind"), { type: "number", value: "bound_ms" }],
  OPERATORS.map((operator): Calculation => (operator === "count" ? { operator, alias: operator } : { operator, alias: operator, key: "took_ms", keyType: "number" })),
);
const named = (row: Row): string => `${column(row, 0).padEnd(18)}${column(row, 1).padEnd(16)}${column(row, 2).padEnd(13)}`;
console.log(`RPC durations against their bounds, last ${minutes} min (ms; -1: no data)\n${"site".padEnd(18)}${"object".padEnd(16)}${"kind".padEnd(13)}${OPERATORS.map((o) => o.padStart(8)).join("")}${"bound".padStart(8)}`);
durations.forEach((row) => console.log(`${named(row)}${OPERATORS.map((alias) => cell(row, alias)).join("")}${column(row, 3).padStart(8)}`));

// ---- outcomes and skew, by object and message kind ---------------------------------------------------------
// A call is skewed when the object that answered it ran another build than its caller. `unsupported` is skew
// that mattered: one side did not understand the other, and the caller's fallback ran.
const outcomes = query([text("object"), text("kind"), text("outcome"), text("caller_build"), text("server_build")], [{ operator: "count", alias: "count" }]);
type Tally = Readonly<{ calls: number; skewed: number; unsupported: number; unanswered: number }>;
const tallies = outcomes.reduce<Readonly<Record<string, Tally>>>((sum, row) => {
  const [who, outcome, caller, server] = [`${column(row, 0).padEnd(16)}${column(row, 1).padEnd(13)}`, column(row, 2), column(row, 3), column(row, 4)];
  const count = getOr(lookup(row.values, "count"), 0);
  const was = getOr(lookup(sum, who), { calls: 0, skewed: 0, unsupported: 0, unanswered: 0 });
  return {
    ...sum,
    [who]: {
      calls: was.calls + count,
      skewed: was.skewed + (server !== "" && server !== caller ? count : 0),
      unsupported: was.unsupported + (outcome === "unsupported" ? count : 0),
      unanswered: was.unanswered + (outcome === "timeout" || outcome === "error" ? count : 0),
    },
  };
}, {});
console.log(`\nOutcomes and version skew, last ${minutes} min (skewed: answered by another build than the caller's)\n${"object".padEnd(16)}${"kind".padEnd(13)}${["calls", "skewed", "unsupported", "unanswered"].map((h) => h.padStart(12)).join("")}`);
Object.entries(tallies).forEach(([who, t]) => console.log(`${who}${[t.calls, t.skewed, t.unsupported, t.unanswered].map((n) => String(n).padStart(12)).join("")}`));
const pairs = outcomes.filter((row) => column(row, 4) !== "" && column(row, 4) !== column(row, 3));
console.log(pairs.length === 0 ? "no skewed calls" : `skewed calls, by builds:\n${pairs.map((row) => `  ${column(row, 0)} ${column(row, 1)}: caller ${column(row, 3).slice(0, 8)} -> object ${column(row, 4).slice(0, 8)}: ${getOr(lookup(row.values, "count"), 0)} ${column(row, 2)}`).join("\n")}`);
