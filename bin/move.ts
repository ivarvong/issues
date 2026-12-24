// Move an account, whole, from one deployment of this service to another. docs/production.md is the runbook: what
// each step is for, in which order, and until when going back is free. Every step may be run again.
//
//   ISSUES_TOKEN=<old account's: read, admin on *> node bin/move.ts freeze  --base=<old> --before=before.ndjson
//   ISSUES_TOKEN=<the same>                        node bin/move.ts thaw    --base=<old> --before=before.ndjson
//   MAGIC_TOKEN=<new operator's>                   node bin/move.ts import  --base=<new> --before=… --after=… --name=<account's name> --jurisdiction=<none, us or eu>
//   MAGIC_TOKEN=<new operator's>                   node bin/move.ts compare --base=<new> --before=… --after=… --account=<ID import printed> --jurisdiction=<the same> --moved=moved.ndjson
//
// freeze   archives every namespace that was active in before.ndjson, and only as it was then, and says where the
//          account lives: --jurisdiction, and --location-hint if it has one. thaw puts them back.
// import   makes the account and brings everything in. The new Worker must be deployed with IMPORT=on.
// compare  exports the new account into --moved and compares every field of every item with the two exports.
// Both take --rehearsal in place of --after: one export, of an account that was not frozen, into an account to throw away.
// The exports are bin/export.ts's. No token is taken from the command line, and none is printed.
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { getOr, map, none, option } from "../src/core/option.ts";
import type { Result } from "../src/core/types.ts";
import { err, ok } from "../src/core/types.ts";
import { exportTo, itemsIn } from "./export-file.ts";
import type { Home, Plan } from "./moving.ts";
import { accountFor, differencesFrom, freeze, homeOf, importPlan, planOf, rehearsalOf, sizeOfPlan, wholeOf } from "./moving.ts";
import { apiOf, minted, network } from "./transfer.ts";

const text = { type: "string", default: "" } as const;
const { values: given, positionals } = parseArgs({ allowPositionals: true, options: { base: text, before: text, after: text, moved: text, name: text, account: text, jurisdiction: text, "location-hint": text, cap: { type: "string", default: "1000000" }, "at-once": { type: "string", default: "8" }, rehearsal: { type: "boolean", default: false } } });
const secret = (name: string): string => getOr(option(process.env[name]), "");
const cap = Number(given.cap);
const at_once = Number(given["at-once"]);
const itemsOf = (file: string) => (file !== "" && existsSync(file) ? itemsIn(file) : []);

type Said = Readonly<{ lines: readonly string[]; ok: boolean }>;
const refused = (lines: readonly string[]): Said => ({ lines, ok: false });
const planned = (): Result<Plan, readonly string[]> =>
  given.rehearsal ? (given.after === "" ? rehearsalOf(itemsOf(given.before)) : err(["--rehearsal takes no --after: the move itself takes --after and no --rehearsal"])) : planOf({ before: itemsOf(given.before), after: itemsOf(given.after) });

// An account's jurisdiction is where its data must stay, so it is never assumed: `none` has to be said.
const home: Home = { jurisdiction: given.jurisdiction === "none" ? "" : given.jurisdiction, location_hint: given["location-hint"] };
const NO_HOME = "--jurisdiction is needed: none, us or eu, as freeze printed it";

const freezing = async (on: boolean): Promise<Said> => {
  const before = wholeOf(itemsOf(given.before));
  const token = secret("ISSUES_TOKEN");
  const lives = token === "" ? none : await homeOf(apiOf({ base: given.base, token, cap }));
  const problems = before.t === "err" ? [`--before: ${before.error}`] : token === "" ? ["ISSUES_TOKEN is not set"] : lives.t === "none" ? ["the token was not accepted: check --base and ISSUES_TOKEN"] : await freeze({ api: apiOf({ base: given.base, token, cap }), before: before.value, on });
  return { ok: problems.length === 0, lines: [...problems, ...getOr(map(lives, (h) => [`the account lives at --jurisdiction=${h.jurisdiction === "" ? "none" : h.jurisdiction}${h.location_hint === "" ? "" : ` --location-hint=${h.location_hint}`}`]), []), problems.length === 0 ? (on ? "frozen: every namespace is archived. Wait 60 seconds, then make the second export." : "thawed: every namespace that was active is active again") : `${on ? "NOT FROZEN" : "NOT THAWED"}: ${problems.length} problems`] };
};
const importing = async (): Promise<Said> => {
  const plan = planned();
  const api = apiOf({ base: given.base, token: secret("MAGIC_TOKEN"), cap });
  // The same two exports always find the same account: an import that stopped is gone on with.
  const account_id = plan.t === "ok" && given.name !== "" && given.jurisdiction !== "" ? await accountFor({ api, name: given.name, home, key: `move-${plan.value.import_id}` }) : none;
  const done = plan.t === "ok" && account_id.t === "some" ? await importPlan({ api, account_id: account_id.value, home, plan: plan.value, at_once }) : { namespaces: 0, already: 0, issues: 0, comments: 0, failures: [] };
  return plan.t === "err"
    ? refused(plan.error)
    : account_id.t === "none"
      ? refused([given.jurisdiction === "" ? NO_HOME : given.name === "" ? "--name is needed: what the account is called" : "the account could not be made: check --base and MAGIC_TOKEN"])
      : { ok: done.failures.length === 0, lines: [...done.failures.slice(0, 50), `${done.failures.length === 0 ? "imported" : "NOT FINISHED, run the same command again:"} ${done.namespaces} namespaces, ${done.issues} issues, ${done.comments} comments (${sizeOfPlan(plan.value)} in the export, ${done.already} namespaces finished before this run); ${api.budget.sent} requests`, `account ${account_id.value}`] };
};
const comparing = async (): Promise<Said> => {
  const plan = planned();
  const reader = plan.t === "ok" && !existsSync(given.moved) && given.moved !== "" && given.jurisdiction !== "" ? await minted({ base: given.base, magic: secret("MAGIC_TOKEN"), account_id: given.account, home: Object.fromEntries(Object.entries(home).filter(([, value]) => value !== "")), cap: { sent: 0, cap } }) : none;
  const taken: Result<string, string> =
    reader.t === "none"
      ? err(given.jurisdiction === "" ? NO_HOME : given.moved === "" || existsSync(given.moved) ? "--moved must name a file that is not there yet" : "no token could be minted: check --base, --account and MAGIC_TOKEN")
      : await exportTo({ api: { ...reader.value, send: network }, file: given.moved, per_page: 100 }).then((done) => (done.ok ? ok("") : err(done.why)));
  const found = plan.t === "ok" && taken.t === "ok" ? differencesFrom(plan.value, itemsOf(given.moved)) : [];
  return plan.t === "err"
    ? refused(plan.error)
    : taken.t === "err"
      ? refused([taken.error])
      : { ok: found.length === 0, lines: [...found.slice(0, 50), found.length === 0 ? `IDENTICAL: ${sizeOfPlan(plan.value)}, every field` : `NOT IDENTICAL: ${found.length} differences`] };
};

const command = getOr(option(positionals[0]), "");
const said = await (command === "freeze" ? freezing(true) : command === "thaw" ? freezing(false) : command === "import" ? importing() : command === "compare" ? comparing() : Promise.resolve(refused(["usage: node bin/move.ts freeze | thaw | import | compare (see the head of this file)"])));
said.lines.forEach((line) => console.log(line));
process.exitCode = said.ok ? 0 : 1;
