// Local telemetry: `cf dev` keeps every span and log line of the local Worker in a SQLite file
// (.cloudflare/state/v3/observability/miniflare-wobs-trace-store). This reads it, so the local loop can ask
// what bin/q.ts and bin/reads.ts ask of production, with no deploy.
//   node bin/local.ts [minutes]          requests by operation and status, cached reads, trouble lines   (default 10)
//   node bin/local.ts --trace [trace-id] the spans of one request as a tree (default: the latest request)
// Percentiles here are exact: the rows are few enough to sort.
import { readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { array, json, num, object, str } from "../src/core/decode.ts";
import type { Decoder } from "../src/core/decode.ts";
import { andThen, getOr, map, option } from "../src/core/option.ts";

const DIR = ".cloudflare/state/v3/observability/miniflare-wobs-trace-store";
const file = readdirSync(DIR).find((name) => name.endsWith(".sqlite") && name !== "metadata.sqlite");
const db = new DatabaseSync(`${DIR}/${getOr(option(file), "missing.sqlite")}`, { readOnly: true });
const rows = <T>(sql: string, decoder: Decoder<T>, bindings: readonly (string | number)[]): readonly T[] => getOr(array(decoder)(db.prepare(sql).all(...bindings)), []);

const TROUBLE = ["rpc.unanswered", "rpc.hedged", "rpc.retried", "storage.undecodable", "index.behind", "index.retry", "list.bad_path", "config.bad_path"];
const tracing = process.argv[2] === "--trace";
const minutes = Number(getOr(option(tracing ? "10" : process.argv[2]), "10"));
const since = Date.now() - minutes * 60_000;

// A log line is console.log's arguments as a JSON array; the service logs one JSON object per line.
const lineOf = (message: string): readonly unknown[] => getOr(andThen(json(message), array(str)), []).flatMap((text) => getOr(map(json(text), (u) => [u]), []));
const lines = rows("SELECT message FROM logs WHERE ts_ms >= ? ORDER BY ts_ms", object({ message: str }), [since]).flatMap((l) => lineOf(l.message));
const field = <T>(u: unknown, name: string, decoder: Decoder<T>): readonly T[] => getOr(map(andThen(option<unknown>(Reflect.get(Object(u), name)), decoder), (v) => [v]), []);
const named = (span: string): readonly unknown[] => lines.filter((l) => field(l, "span", str).includes(span));
const tally = (keys: readonly string[]): string => [...new Set(keys)].toSorted().map((k) => `${k} x${keys.filter((x) => x === k).length}`).join("   ");
const at = (sorted: readonly number[], q: number): number => getOr(option(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]), -1);

const summary = (): void => {
  console.log(`local, last ${minutes} min: ${lines.length} telemetry lines`);
  console.log(`requests: ${tally(named("gateway").map((l) => `${field(l, "op", str).join("")} ${field(l, "status", num).join("")}`))}`);
  const reads = named("read").map((l) => ({ key: ["read.kind", "read.layer", "read.cache"].map((name) => field(l, name, str).join("")).join(" / "), ms: getOr(option(field(l, "read.took_ms", num)[0]), -1) }));
  console.log(`\ncached reads (ms)${"".padEnd(23)}       n     p50     p99     max`);
  [...new Set(reads.map((r) => r.key))].toSorted().forEach((key) => {
    const sorted = reads.filter((r) => r.key === key).map((r) => r.ms).toSorted((a, b) => a - b);
    console.log(`${key.padEnd(40)}${[sorted.length, at(sorted, 0.5), at(sorted, 0.99), at(sorted, 1)].map((v) => String(v).padStart(8)).join("")}`);
  });
  console.log(`\ntrouble: ${TROUBLE.map((span) => `${span} ${named(span).length}`).join("   ")}`);
  const slow = rows("SELECT trace_id, name, duration_ms FROM spans WHERE parent_id IS NULL AND start_ms >= ? AND duration_ms IS NOT NULL ORDER BY duration_ms DESC LIMIT 5", object({ trace_id: str, name: str, duration_ms: num }), [since]);
  console.log(`slowest requests: ${slow.map((s) => `${s.name} ${s.duration_ms} ms ${s.trace_id}`).join("; ")}`);
};

type Span = Readonly<{ span_id: string; parent: string; name: string; kind: string; start_ms: number; duration_ms: number }>;
const spanOf: Decoder<Span> = object({ span_id: str, parent: str, name: str, kind: str, start_ms: num, duration_ms: num });
const tree = (spans: readonly Span[], parent: string, depth: number, origin: number): void =>
  spans
    .filter((s) => s.parent === parent)
    .forEach((s) => {
      console.log(`${String(s.start_ms - origin).padStart(6)} ms ${String(s.duration_ms).padStart(5)} ms  ${"  ".repeat(depth)}${s.name} (${s.kind})`);
      tree(spans, s.span_id, depth + 1, origin);
    });
const trace = (): void => {
  const latest = rows("SELECT trace_id FROM spans WHERE parent_id IS NULL ORDER BY start_ms DESC LIMIT 1", object({ trace_id: str }), []).map((r) => r.trace_id);
  const id = getOr(option(process.argv[3]), getOr(option(latest[0]), ""));
  const spans = rows("SELECT span_id, coalesce(parent_id, '') AS parent, coalesce(name, '') AS name, coalesce(kind, '') AS kind, start_ms, coalesce(duration_ms, -1) AS duration_ms FROM spans WHERE trace_id = ? ORDER BY start_ms", spanOf, [id]);
  console.log(`trace ${id}: ${spans.length} spans\n start  duration`);
  tree(spans, "", 0, getOr(map(option(spans[0]), (first) => first.start_ms), 0));
};
(tracing ? trace : summary)();
