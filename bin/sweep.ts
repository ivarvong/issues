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

// Each reader keeps its own list and adds to it in place: at 100,000 reads a copied list per read is too slow.
const worker = async (count: number): Promise<readonly Readonly<{ status: number; ms: number }>[]> => {
  const seen: Readonly<{ status: number; ms: number }>[] = [];
  const next = async (left: number): Promise<void> => {
    const got = left > 0 ? [await send({ token, method: "GET", path: "/v1/namespaces/sweep/issues/one", body: "", key: "" })] : [];
    got.forEach((g) => seen.push({ status: g.status, ms: g.ms }));
    return left > 0 ? next(left - 1) : Promise.resolve();
  };
  await next(count);
  return seen;
};
// While the readers run: a writer changes the record being read (one more revoked token id every WRITE_EVERY_MS),
// and every LIST_EVERY_MS a burst of LIST_BURST identical lists is sent at once, to see whether the cache
// answers them with one fan-out.
const writeEvery = Number(getOr(option(process.env["WRITE_EVERY_MS"]), "5000"));
const listEvery = Number(getOr(option(process.env["LIST_EVERY_MS"]), "2000"));
const listBurst = Number(getOr(option(process.env["LIST_BURST"]), "20"));
const state = { running: allowed };
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const writer = async (writes: number): Promise<number> => {
  await pause(writeEvery);
  const sent = state.running ? [await send({ token, method: "POST", path: "/v1/tokens/revoke", body: JSON.stringify({ token_id: crypto.randomUUID() }), key: "" })] : [];
  return state.running ? writer(writes + sent.filter((r) => r.status === 200).length) : writes;
};
type Seen = readonly Readonly<{ status: number; ms: number }>[];
const lister = async (seen: Seen): Promise<Seen> => {
  await pause(listEvery);
  const burst = state.running ? await Promise.all(Array.from({ length: listBurst }, () => send({ token, method: "GET", path: "/v1/namespaces/sweep/issues", body: "", key: "" }))) : [];
  return state.running ? lister([...seen, ...burst.map((b) => ({ status: b.status, ms: b.ms }))]) : seen;
};
const began = performance.now();
const sides = Promise.all([writer(0), lister([])]);
const all = allowed ? (await Promise.all(Array.from({ length: concurrency }, () => worker(Math.ceil(requests / concurrency))))).flat() : [];
state.running = false;
const [writes, lists] = await sides;
const listTimes = lists.map((l) => l.ms).toSorted((x, y) => x - y);
const listAt = (q: number): number => Math.round(getOr(option(listTimes[Math.min(listTimes.length - 1, Math.floor(q * listTimes.length))]), -1));
console.log(`writes: ${writes}; lists: ${lists.length} in bursts of ${listBurst}, ${lists.filter((l) => l.status !== 200).length} not 200; ms p50 ${listAt(0.5)} p99 ${listAt(0.99)} max ${listAt(1)}`);
const times = all.map((a) => a.ms).toSorted((a, b) => a - b);
const at = (q: number): number => Math.round(getOr(option(times[Math.min(times.length - 1, Math.floor(q * times.length))]), -1));
const statuses = [...new Set(all.map((a) => a.status))].map((s) => `${s}x${all.filter((a) => a.status === s).length}`).join(" ");
console.log(allowed ? `client: ${all.length} reads, ${statuses}; ms p50 ${at(0.5)} p99 ${at(0.99)} p99.9 ${at(0.999)} p99.99 ${at(0.9999)} max ${at(1)}; ${Math.round(all.length / ((performance.now() - began) / 1000))}/s` : "REQUESTS above 300 needs LOAD=yes");
