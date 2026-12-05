// The load half of one sweep step (see bin/sweep.sh): read one issue REQUESTS times, CONCURRENCY at once.
//   REQUESTS=300 CONCURRENCY=8 node --env-file=.env bin/sweep.ts
// Prints what the client saw. What the cache and the objects saw is in `node bin/reads.ts`.
import { object, str } from "../src/core/decode.ts";
import { andThen, getOr, map, option } from "../src/core/option.ts";

const base = getOr(option(process.env["ISSUES_URL"]), "http://localhost:8787");
const magic = getOr(option(process.env["MAGIC_TOKEN"]), "");
const requests = Number(getOr(option(process.env["REQUESTS"]), "300"));
const concurrency = Number(getOr(option(process.env["CONCURRENCY"]), "8"));
const allowed = requests <= 300 || process.env["LOAD"] === "yes";

const send = async ({ token, method, path, body, key }: Readonly<{ token: string; method: string; path: string; body: string; key: string }>): Promise<Readonly<{ status: number; text: string; ms: number }>> => {
  const started = performance.now();
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", ...(key === "" ? {} : { "idempotency-key": key }) };
  const res = await fetch(`${base}${path}`, body === "" ? { method, headers } : { method, headers, body });
  return { status: res.status, text: await res.text(), ms: performance.now() - started };
};
const minted = await send({ token: magic, method: "POST", path: "/v1/tokens", body: JSON.stringify({ account: "sweep", scope: "*", actions: ["read", "write", "admin"], ttl_seconds: 900 }), key: "" });
const token = getOr(map(andThen(option(JSON.parse(minted.text)), object({ token: str })), (b) => b.token), "");
const made = [
  await send({ token, method: "PUT", path: "/v1/namespaces/sweep", body: "", key: "sweep" }),
  await send({ token, method: "PUT", path: "/v1/namespaces/sweep/issues/one", body: JSON.stringify({ title: "One" }), key: "sweep" }),
];
console.log(`setup: mint ${minted.status}, namespace ${getOr(option(made[0]), minted).status} ${getOr(option(made[0]), minted).text.slice(0, 160)}, issue ${getOr(option(made[1]), minted).status}`);

const worker = async (left: number, seen: readonly Readonly<{ status: number; ms: number }>[]): Promise<readonly Readonly<{ status: number; ms: number }>[]> => {
  const got = left > 0 ? [await send({ token, method: "GET", path: "/v1/namespaces/sweep/issues/one", body: "", key: "" })] : [];
  return left > 0 ? worker(left - 1, [...seen, ...got.map((g) => ({ status: g.status, ms: g.ms }))]) : seen;
};
const all = allowed ? (await Promise.all(Array.from({ length: concurrency }, () => worker(Math.ceil(requests / concurrency), [])))).flat() : [];
const times = all.map((a) => a.ms).toSorted((a, b) => a - b);
const at = (q: number): number => Math.round(getOr(option(times[Math.min(times.length - 1, Math.floor(q * times.length))]), -1));
const statuses = [...new Set(all.map((a) => a.status))].map((s) => `${s}x${all.filter((a) => a.status === s).length}`).join(" ");
console.log(allowed ? `client: ${all.length} reads, ${statuses}; ms p50 ${at(0.5)} p99 ${at(0.99)} max ${at(1)}` : "REQUESTS above 300 needs LOAD=yes");
