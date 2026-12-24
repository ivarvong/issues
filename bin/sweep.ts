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
const minted = await send({ token: magic, method: "POST", path: "/v1/tokens", body: JSON.stringify({ account_id: "internal-sweep", scope: "*", actions: ["read", "write", "admin"], ttl_seconds: 900 }), key: "" });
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
    await pause(readPause);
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
// The wait between two rounds of the writer or the lister: over when its time is up, or as soon as the readers
// have finished, so a long WRITE_EVERY_MS or LIST_EVERY_MS does not keep the run going after them.
const finished = Promise.withResolvers<boolean>();
const rest = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void finished.promise.then(() => {
      clearTimeout(timer);
      return resolve();
    });
  });
const readPause = Number(getOr(option(process.env["READ_PAUSE_MS"]), "0"));
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
// One write: mint a token, revoke it, and time how long it keeps working. That is how long a change to the
// cached revocation record takes to be in force (the purge reaching the cache, with MEMO_MS=0), whatever
// max-age says. Polled every 25 ms for at most 30 s; -1 means it never stopped working in that time.
const tokenOf = object({ token: str, token_id: str });
const dead = async (victim: string, started: number): Promise<number> => {
  const got = await send({ token: victim, method: "GET", path: "/v1/namespaces/sweep/issues/one", body: "", key: "" });
  const waited = performance.now() - started;
  await pause(25);
  return got.status === 401 ? Math.round(waited) : waited > 30_000 ? -1 : dead(victim, started);
};
const writer = async (delays: readonly number[]): Promise<readonly number[]> => {
  await rest(writeEvery);
  const fresh = state.running ? await send({ token: magic, method: "POST", path: "/v1/tokens", body: JSON.stringify({ account_id: "internal-sweep", scope: "*", actions: ["read"], ttl_seconds: 120 }), key: "" }) : minted;
  const victim = andThen(option(JSON.parse(fresh.text)), tokenOf);
  const revoked = state.running && victim.t === "some" ? [await send({ token, method: "POST", path: "/v1/tokens/revoke", body: JSON.stringify({ token_id: victim.value.token_id }), key: "" })] : [];
  const started = performance.now();
  const delay = victim.t === "some" && revoked.some((r) => r.status === 200) ? [await dead(victim.value.token, started)] : [];
  return state.running ? writer([...delays, ...delay]) : [...delays, ...delay];
};
type Seen = readonly Readonly<{ status: number; ms: number }>[];
const lister = async (seen: Seen): Promise<Seen> => {
  await rest(listEvery);
  const burst = state.running ? await Promise.all(Array.from({ length: listBurst }, () => send({ token, method: "GET", path: "/v1/namespaces/sweep/issues", body: "", key: "" }))) : [];
  return state.running ? lister([...seen, ...burst.map((b) => ({ status: b.status, ms: b.ms }))]) : seen;
};
const began = performance.now();
const sides = Promise.all([writer([]), lister([])]);
const all = allowed ? (await Promise.all(Array.from({ length: concurrency }, () => worker(Math.ceil(requests / concurrency))))).flat() : [];
state.running = false;
finished.resolve(true);
const [writes, lists] = await sides;
const listTimes = lists.map((l) => l.ms).toSorted((x, y) => x - y);
const listAt = (q: number): number => Math.round(getOr(option(listTimes[Math.min(listTimes.length - 1, Math.floor(q * listTimes.length))]), -1));
console.log(`revocations in force after (ms): ${writes.toSorted((x, y) => x - y).join(" ")}`);
console.log(`writes: ${writes.length}; lists: ${lists.length} in bursts of ${listBurst}, ${lists.filter((l) => l.status !== 200).length} not 200; ms p50 ${listAt(0.5)} p99 ${listAt(0.99)} max ${listAt(1)}`);
const times = all.map((a) => a.ms).toSorted((a, b) => a - b);
const at = (q: number): number => Math.round(getOr(option(times[Math.min(times.length - 1, Math.floor(q * times.length))]), -1));
const statuses = [...new Set(all.map((a) => a.status))].map((s) => `${s}x${all.filter((a) => a.status === s).length}`).join(" ");
console.log(allowed ? `client: ${all.length} reads, ${statuses}; ms p50 ${at(0.5)} p99 ${at(0.99)} p99.9 ${at(0.999)} p99.99 ${at(0.9999)} max ${at(1)}; ${Math.round(all.length / ((performance.now() - began) / 1000))}/s` : "REQUESTS above 300 needs LOAD=yes");
