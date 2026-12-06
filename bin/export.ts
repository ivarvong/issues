// Write everything an account owns to a local file (README "Export", docs/export.md).
//   ISSUES_TOKEN=... node bin/export.ts --out=account.ndjson [--base=https://...] [--per-page=100] [--cap=100000]
// The token (read on scope `*`) is taken from ISSUES_TOKEN and never printed. Run again with the same --out
// after a failure and the export goes on from the last whole page in the file. Pages are asked for one after
// another: each page's cursor comes from the page before, and the service reads in parallel inside a page.
import { parseArgs } from "node:util";
import { getOr, option } from "../src/core/option.ts";
import { exportTo } from "./export-file.ts";
import { apiOf } from "./transfer.ts";

const given = parseArgs({ options: { out: { type: "string", default: "" }, base: { type: "string", default: "" }, "per-page": { type: "string", default: "100" }, cap: { type: "string", default: "100000" } } }).values;
const base = given.base === "" ? getOr(option(process.env["ISSUES_URL"]), "http://localhost:8787") : given.base;
const token = getOr(option(process.env["ISSUES_TOKEN"]), "");
const per_page = Number(given["per-page"]);
const usable = given.out !== "" && token !== "" && Number.isInteger(per_page) && per_page >= 1 && per_page <= 100 && Number.isInteger(Number(given.cap));

const api = apiOf({ base, token, cap: Number(given.cap) });
const done = usable ? await exportTo({ api, file: given.out, per_page }) : { ok: false, items: 0, pages: 0, why: "usage: ISSUES_TOKEN=... node bin/export.ts --out=<file> [--base=<url>] [--per-page=1..100] [--cap=<requests>]" };
console.log(done.ok ? `export whole: ${done.items} items in ${given.out} (${done.pages} pages read now, ${api.budget.sent} requests)` : `export NOT whole: ${done.why}. ${done.items} items are in the file; run the same command again to go on (${api.budget.sent} requests sent)`);
process.exitCode = done.ok ? 0 : 1;
