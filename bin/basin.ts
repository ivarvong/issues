// Basin SQL over REST, for the event table issues.events (the stream and the bucket are settings: ops/deployment.ts).
//   node --env-file=.env bin/basin.ts "<SELECT ...>"     prints rows as JSON
//   node --env-file=.env bin/basin.ts                    current state per namespace (highest revision per key)
// There is no Worker binding and no cf command for Basin SQL. The token is an R2 account token read from
// BASIN_TOKEN_FILE (default: ephem's, shared). It is sent only in the Authorization header and never printed.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { getOr, option } from "../src/core/option.ts";
import { deployment } from "../ops/deployment.ts";

const { account, bucket } = deployment(process.env);
const DEFAULT = `SELECT account_id, namespace, count(*) AS issues, sum(CASE WHEN state = 'open' THEN 1 ELSE 0 END) AS open
FROM (SELECT account_id, namespace, key, state, row_number() OVER (PARTITION BY namespace_id, key ORDER BY revision DESC) AS n FROM issues.events WHERE kind = 'issue')
WHERE n = 1 GROUP BY account_id, namespace ORDER BY issues DESC LIMIT 20`;

const token = readFileSync(getOr(option(process.env["BASIN_TOKEN_FILE"]), `${homedir()}/.config/ephem/r2-admin-token`), "utf8").trim();
const query = getOr(option(process.argv[2]), DEFAULT);
const started = performance.now();
const res = await fetch(`https://api.sql.cloudflarestorage.com/api/v1/accounts/${account}/basin-sql/query/${bucket}`, {
  method: "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  body: JSON.stringify({ query }),
});
const text = (await res.text()).replaceAll(token, "<redacted>");
console.log(res.ok ? text.slice(0, 400_000) : `basin sql ${res.status}: ${text.slice(0, 600)}`);
console.error(`${Math.round(performance.now() - started)} ms`);
process.exitCode = res.ok ? 0 : 1;
