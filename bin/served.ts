// Wait until an address is answered by one version and nothing else: after `cf deploy`, before the smoke (bin/ship.sh).
//   node --env-file=.env bin/served.ts --version <id>
// Exit 1 when that has not happened within BOUND_MS. A new workers.dev address took about 2 minutes on 2026-12-23.
import { getOr, option } from "../src/core/option.ts";
import { STEADY, steady } from "./steady.ts";

const BOUND_MS = 600_000;
const REQUEST_MS = 5_000;
const argv = process.argv.slice(2);
const version = getOr(option(argv[argv.indexOf("--version") + 1]), "");
const base = getOr(option(process.env["ISSUES_URL"]), "http://localhost:8787");
const magic = getOr(option(process.env["MAGIC_TOKEN"]), "");

// Refused before anything is touched, and an operator is told the build.
const good = async (): Promise<boolean> => {
  const res = await fetch(`${base}/v1/namespaces`, { headers: { authorization: `Bearer ${magic}` }, signal: AbortSignal.timeout(REQUEST_MS) }).catch(() => new Response("", { status: 599 }));
  await res.text().catch(() => "");
  return res.headers.get("x-build") === version;
};
const started = Date.now();
const is = argv.includes("--version") && version !== "" && (await steady({ ...STEADY, good, bound_ms: BOUND_MS, clock: Date.now, pause: (ms) => new Promise((done) => setTimeout(done, ms)) }));
console.log(is ? `${base} is answered by ${version}: ${STEADY.needed} in a row after ${Math.round((Date.now() - started) / 1000)} s` : `${base} is not answered by "${version}" alone within ${BOUND_MS / 1000} s`);
process.exitCode = is ? 0 : 1;
