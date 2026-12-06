// Every RPC's bound against how long the call really takes, from Workers Observability.
//   node bin/bounds.ts [minutes]     (default: the last 60 minutes)
// Each call records `rpc.<site>.ms` and `rpc.<site>.bound_ms` on the span it was made from (src/rpc.ts).
// A bound belongs near the call's own p99.9 to p99.99; this prints both so the gap is visible.
// `entity` has two bounds, a read's and a write's (LIMITS.rpc_entity_read_ms, rpc_entity_ms), so it is also
// printed for the busiest read and the busiest write. docs/internals.md "RPC bounds" says what each bound is
// and what happens when it is hit.
import { execFileSync } from "node:child_process";
import { array, json, num, object, str } from "../src/core/decode.ts";
import { andThen, getOr, option } from "../src/core/option.ts";

const minutes = Number(getOr(option(process.argv[2]), "60"));
const to = Date.now();
// `flags` and `overrides` record the whole read (bound rpc_flags_fill_ms): a request waits rpc_flags_ms of it at most.
const SITES = ["entity", "config", "config.source", "config.ask", "config.purge", "shard.put", "shard.read", "shard.pool", "list", "stream.send", "flags", "overrides", "flags.replica.0", "flags.replica.1", "flags.replica.2", "flags.store"];
const OPERATORS = ["count", "median", "p99", "p999", "max"];
const result = object({ calculations: array(object({ alias: str, aggregates: array(object({ value: num })) })) });
// `op`: only the calls made by requests of that operation (the gateway's `op` attribute), or "" for all.
const row = (site: string, op: string): string => {
  const key = `rpc.${site}.ms`;
  const body = {
    queryId: "adhoc",
    timeframe: { from: to - minutes * 60_000, to },
    view: "calculations",
    limit: 10,
    parameters: {
      filters: [{ key: "$metadata.service", operation: "eq", type: "string", value: "issues" }, { key, operation: "exists", type: "number" }, ...(op === "" ? [] : [{ key: "op", operation: "eq", type: "string", value: op }])],
      calculations: [...OPERATORS.map((operator) => (operator === "count" ? { operator, alias: operator } : { operator, alias: operator, key, keyType: "number" })), { operator: "max", alias: "bound", key: `rpc.${site}.bound_ms`, keyType: "number" }],
      groupBys: [],
    },
  };
  const out = execFileSync("npx", ["cf", "o11y", "telemetry", "query", "--body", JSON.stringify(body)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const got = new Map(getOr(andThen(json(out), result), { calculations: [] }).calculations.map((c) => [c.alias, getOr(option(c.aggregates[0]), { value: -1 }).value] as const));
  const cell = (alias: string): string => String(Math.round(getOr(option(got.get(alias)), -1))).padStart(8);
  return `${(op === "" ? site : `  ${op}`).padEnd(16)}${[...OPERATORS, "bound"].map(cell).join("")}`;
};
console.log(`RPC durations against their bounds, last ${minutes} min (ms; -1: no data)\n${"site".padEnd(16)}${[...OPERATORS, "bound"].map((o) => o.padStart(8)).join("")}`);
SITES.forEach((site) => console.log([row(site, ""), ...(site === "entity" ? ["issue.get", "issue.create"].map((op) => row(site, op)) : [])].join("\n")));
