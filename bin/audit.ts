// Fill a namespace (optional), then walk the audit call over every shard of its pool.
//   node --env-file=.env bin/audit.ts <namespace> [issues-to-create] [concurrency]
import { array, bool, int, json, object, str } from "../src/core/decode.ts";
import { andThen, getOr, map, option } from "../src/core/option.ts";

const base = getOr(option(process.env["ISSUES_URL"]), "http://localhost:8787");
const magic = getOr(option(process.env["MAGIC_TOKEN"]), "");
const given = getOr(option(process.argv[2]), "");
const namespace = given === "" || given === "-" ? `audit-${Date.now().toString(36)}` : given;
// Filling is a load run. Above a few hundred issues it needs LOAD=yes: on 2026-12-05 these runs caused 503s.
const asked = Number(getOr(option(process.argv[3]), "0"));
const fill = asked <= 300 || process.env["LOAD"] === "yes" ? asked : 0;
(fill === asked ? [] : [asked]).forEach((n) => console.error(`not filling ${n} issues: set LOAD=yes to run a load this size`));
const width = Number(getOr(option(process.argv[4]), "50"));

const call = ({ token, method, path, body, headers }: Readonly<{ token: string; method: string; path: string; body: string; headers: Readonly<Record<string, string>> }>): Promise<Response> =>
  fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, ...(body === "" ? {} : { body }) });

const minted = await call({ token: magic, method: "POST", path: "/v1/tokens", body: JSON.stringify({ account_id: "internal-smoke", scope: "*", actions: ["read", "write", "admin"], ttl_seconds: 3600 }), headers: {} });
const token = getOr(map(andThen(json(await minted.text()), object({ token: str })), (b) => b.token), "");
await call({ token, method: "PUT", path: `/v1/namespaces/${namespace}`, body: "", headers: { "idempotency-key": namespace } });

// ---- fill: `width` workers, each creating its share one after another ---------------------------
type Tally = Readonly<{ created: number; indexed: number; failed: number; ms: readonly number[] }>;
const worker = async (w: number): Promise<Tally> => {
  const mine = [...Array.from({ length: fill }).keys()].filter((i) => i % width === w);
  return mine.reduce<Promise<Tally>>(async (sum, i) => {
    const t = await sum;
    const started = performance.now();
    const res = await call({ token, method: "PUT", path: `/v1/namespaces/${namespace}/issues/i-${i}`, body: JSON.stringify({ title: `issue ${i}`, labels: [`l${i % 5}`] }), headers: { "idempotency-key": `i-${i}` } });
    await res.text();
    const ok = res.status === 201 || res.status === 200;
    return {
      created: t.created + (ok ? 1 : 0),
      indexed: t.indexed + (res.headers.get("x-indexed") === "true" ? 1 : 0),
      failed: t.failed + (ok ? 0 : 1),
      ms: [...t.ms, performance.now() - started],
    };
  }, Promise.resolve({ created: 0, indexed: 0, failed: 0, ms: [] }));
};
const began = performance.now();
const tallies = fill > 0 ? await Promise.all(Array.from({ length: width }, (_, w) => worker(w))) : [];
const ms = tallies.flatMap((t) => t.ms).toSorted((a, b) => a - b);
const pct = (p: number): number => Math.round(getOr(option(ms[Math.min(ms.length - 1, Math.floor(ms.length * p))]), 0));
const sum = (f: (t: Tally) => number): number => tallies.reduce((a, t) => a + f(t), 0);
const secs = (performance.now() - began) / 1000;
console.log(
  fill > 0
    ? `filled ${namespace}: ${sum((t) => t.created)} created, ${sum((t) => t.indexed)} indexed at return, ${sum((t) => t.failed)} failed, ${Math.round(fill / secs)}/s, p50 ${pct(0.5)} ms, p99 ${pct(0.99)} ms`
    : `auditing ${namespace}`,
);

// ---- audit: page through every shard --------------------------------------------------------------
const page = object({
  shards: int,
  checked: int,
  ok: int,
  unreachable: int,
  mismatches: array(object({ key: str, verdict: str, row_revision: int, revision: int, indexed_revision: int })),
  next_shard: int,
  next_after: str,
  done: bool,
});
type Total = Readonly<{ checked: number; ok: number; unreachable: number; mismatches: number; pages: number; shards: number; errors: number }>;
const walk = async (shard: number, after: string, total: Total): Promise<Total> => {
  const res = await call({ token: magic, method: "GET", path: `/v1/accounts/internal-smoke/namespaces/${namespace}/audit?shard=${shard}${after === "" ? "" : `&after=${encodeURIComponent(after)}`}`, body: "", headers: {} });
  const got = andThen(json(await res.text()), page);
  const lines =
    got.t === "some"
      ? got.value.mismatches.map((m) => `MISMATCH ${m.key}: ${m.verdict} (row ${m.row_revision}, entity ${m.revision}, indexed ${m.indexed_revision})`)
      : [`ERROR ${res.status} on shard ${shard}`];
  lines.forEach((line) => console.log(line));
  const next: Total =
    got.t === "some"
      ? {
          checked: total.checked + got.value.checked,
          ok: total.ok + got.value.ok,
          unreachable: total.unreachable + got.value.unreachable,
          mismatches: total.mismatches + got.value.mismatches.filter((m) => m.verdict !== "unreachable").length,
          pages: total.pages + 1,
          shards: got.value.shards,
          errors: total.errors,
        }
      : { ...total, errors: total.errors + 1 };
  return got.t === "some" && !got.value.done ? walk(got.value.next_shard, got.value.next_after, next) : next;
};
const started = performance.now();
const total = await walk(0, "", { checked: 0, ok: 0, unreachable: 0, mismatches: 0, pages: 0, shards: 0, errors: 0 });
console.log(
  `audit ${namespace}: ${total.shards} shards, ${total.pages} pages, ${total.checked} rows checked, ${total.ok} ok, ${total.unreachable} unreachable, ${total.mismatches} mismatches, ${total.errors} errors, ${Math.round((performance.now() - started) / 100) / 10} s`,
);
process.exitCode = total.mismatches === 0 && total.errors === 0 && total.unreachable === 0 && (fill === 0 || total.checked >= fill - sum((t) => t.failed)) ? 0 : 1;
