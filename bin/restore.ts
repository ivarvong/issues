// Put an export file back through the public API, into the account the token is for: the same account or
// another (README "Export", docs/export.md, which lists what a restore does not keep).
//   ISSUES_TOKEN=... node bin/restore.ts --from=account.ndjson [--base=https://...] [--namespace=name ...] [--at-once=4] [--cap=100000]
// The token (write and admin on scope `*`) is taken from ISSUES_TOKEN and never printed. Every write carries an
// Idempotency-Key made from the export's id and the thing's name, so running it again creates nothing twice.
// --namespace, which may be given more than once, restores only those namespaces.
import { parseArgs } from "node:util";
import { getOr, option } from "../src/core/option.ts";
import { existsSync } from "node:fs";
import { heldIn } from "./export-file.ts";
import { apiOf, restoreFrom, within } from "./transfer.ts";

const given = parseArgs({
  options: { from: { type: "string", default: "" }, base: { type: "string", default: "" }, namespace: { type: "string", multiple: true, default: [] }, "at-once": { type: "string", default: "4" }, cap: { type: "string", default: "100000" } },
}).values;
const base = given.base === "" ? getOr(option(process.env["ISSUES_URL"]), "http://localhost:8787") : given.base;
const token = getOr(option(process.env["ISSUES_TOKEN"]), "");
const at_once = Number(given["at-once"]);
const usable = given.from !== "" && existsSync(given.from) && token !== "" && Number.isInteger(at_once) && at_once >= 1 && at_once <= 16 && Number.isInteger(Number(given.cap));

const api = apiOf({ base, token, cap: Number(given.cap) });
const held = usable ? heldIn(given.from) : { id: "", whole: false, namespaces: [], issues: [], comments: [], unread: 0 };
// An export that stopped, or holds lines this tool cannot read, is not restored: finish it with bin/export.ts.
const sound = usable && held.id !== "" && held.whole && held.unread === 0;
const wanted = within(held, given.namespace);
const restored = sound ? await restoreFrom({ api, held: wanted, at_once }) : { namespaces: 0, issues: 0, comments: 0, failures: [usable ? "the file is not a whole export (no `end` line, or lines that are not items): nothing was sent" : "usage: ISSUES_TOKEN=... node bin/restore.ts --from=<file> [--base=<url>] [--namespace=<name>] [--at-once=1..16] [--cap=<requests>]"] };
restored.failures.slice(0, 50).forEach((failure) => console.log(`FAIL ${failure}`));
console.log(`restored ${restored.namespaces} of ${wanted.namespaces.length} namespaces, ${restored.issues} of ${wanted.issues.length} issues, ${restored.comments} of ${wanted.comments.length} comments; ${restored.failures.length} failures; ${api.budget.sent} requests`);
process.exitCode = restored.failures.length === 0 ? 0 : 1;
