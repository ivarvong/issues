// Sweep: list the issues of a namespace that the event table says are not indexed, and touch each one.
//   node --env-file=.env bin/repair.ts <namespace> [concurrency]
// The event table (Basin, issues.events) has one row per write with `indexed`. An issue whose newest row says
// false is behind in lists. Any request to the issue makes it send its row again, so the repair is a GET.
// Basin is about 30 s behind, so a sweep sees writes older than that.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { array, json, object, str } from "../src/core/decode.ts";
import { andThen, getOr, map, option } from "../src/core/option.ts";
import { deployment } from "../ops/deployment.ts";

const { account, bucket } = deployment(process.env);
const OWNER = "internal-smoke"; // whose namespace this repairs
const base = getOr(option(process.env["ISSUES_URL"]), "http://localhost:8787");
const magic = getOr(option(process.env["MAGIC_TOKEN"]), "");
const namespace = getOr(option(process.argv[2]), "");
const width = Number(getOr(option(process.argv[3]), "100"));
const basinToken = readFileSync(getOr(option(process.env["BASIN_TOKEN_FILE"]), `${homedir()}/.config/ephem/r2-admin-token`), "utf8").trim();

const behind = async (): Promise<readonly string[]> => {
  const query = `SELECT key FROM (SELECT key, indexed, row_number() OVER (PARTITION BY key ORDER BY revision DESC, ts DESC) AS n
    FROM issues.events WHERE kind = 'issue' AND account_id = '${OWNER}' AND namespace = '${namespace.replaceAll("'", "")}') WHERE n = 1 AND NOT indexed`;
  const res = await fetch(`https://api.sql.cloudflarestorage.com/api/v1/accounts/${account}/basin-sql/query/${bucket}`, {
    method: "POST",
    headers: { authorization: `Bearer ${basinToken}`, "content-type": "application/json" },
    body: JSON.stringify({ query }),
  });
  const rows = andThen(json(await res.text()), object({ result: object({ rows: array(object({ key: str })) }) }));
  return getOr(map(rows, (r) => r.result.rows.map((x) => x.key)), []);
};

const call = ({ token, method, path, body }: Readonly<{ token: string; method: string; path: string; body: string }>): Promise<Response> =>
  fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === "" ? {} : { body }) });

const minted = await call({ token: magic, method: "POST", path: "/v1/tokens", body: JSON.stringify({ account_id: OWNER, scope: "*", actions: ["read", "write", "admin"], ttl_seconds: 3600 }) });
const token = getOr(map(andThen(json(await minted.text()), object({ token: str })), (b) => b.token), "");

const keys = await behind();
const started = performance.now();
const worker = (w: number): Promise<number> =>
  keys
    .filter((_, i) => i % width === w)
    .reduce<Promise<number>>(async (sum, key) => {
      const n = await sum;
      const res = await call({ token, method: "GET", path: `/v1/namespaces/${namespace}/issues/${key}`, body: "" });
      await res.text();
      return n + (res.status === 200 ? 1 : 0);
    }, Promise.resolve(0));
const touched = (await Promise.all(Array.from({ length: width }, (_, w) => worker(w)))).reduce((a, n) => a + n, 0);
console.log(`repair ${namespace}: ${keys.length} behind in the event table, ${touched} touched, ${Math.round((performance.now() - started) / 100) / 10} s`);
