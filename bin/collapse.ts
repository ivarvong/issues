// Experiment: do concurrent requests for one list share one ListEntry invocation?
//   node --env-file=.env bin/collapse.ts [concurrency] [rounds]
// Prints the namespace; count the invocations afterwards with bin/q.ts or the printed query.
import { json, object, str } from "../src/core/decode.ts";
import { andThen, getOr, map, option } from "../src/core/option.ts";

const base = getOr(option(process.env["ISSUES_URL"]), "http://localhost:8787");
const magic = getOr(option(process.env["MAGIC_TOKEN"]), "");
const n = Number(getOr(option(process.argv[2]), "40"));
const rounds = Number(getOr(option(process.argv[3]), "3"));
const namespace = `collapse-${Date.now().toString(36)}`;

const call = ({ token, method, path, body, headers }: Readonly<{ token: string; method: string; path: string; body: string; headers: Readonly<Record<string, string>> }>): Promise<Response> =>
  fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, ...(body === "" ? {} : { body }) });

const minted = await call({ token: magic, method: "POST", path: "/v1/tokens", body: JSON.stringify({ account_id: "internal-smoke", scope: "*", actions: ["read", "write", "admin"], ttl_seconds: 600 }), headers: {} });
const token = getOr(map(andThen(json(await minted.text()), object({ token: str })), (b) => b.token), "");
await call({ token, method: "PUT", path: `/v1/namespaces/${namespace}`, body: "", headers: { "idempotency-key": namespace } });
await call({ token, method: "POST", path: `/v1/namespaces/${namespace}/issues`, body: JSON.stringify({ title: "one" }), headers: { "idempotency-key": "one" } });
await (await call({ token, method: "GET", path: `/v1/namespaces/${namespace}/issues`, body: "", headers: {} })).text(); // prime: the entry now exists and is stale (max-age=0)

const round = async (i: number): Promise<void> => {
  const started = performance.now();
  const got = await Promise.all(
    Array.from({ length: n }, async () => {
      const res = await call({ token, method: "GET", path: `/v1/namespaces/${namespace}/issues`, body: "", headers: {} });
      await res.text();
      return res.status;
    }),
  );
  console.log(`round ${i}: ${n} concurrent lists, ${got.filter((s) => s === 200).length} x 200, ${Math.round(performance.now() - started)} ms`);
};
await [...Array.from({ length: rounds }).keys()].reduce((p, i) => p.then(() => round(i)).then(() => new Promise((r) => setTimeout(r, 1500))), Promise.resolve());
console.log(namespace);
