// The restore drill (docs/export.md): prove, against a running service, that what is exported can be put back.
//   node --env-file=.env bin/drill.ts [--base=https://...] [--jurisdiction=eu] [--keep]
// It makes two namespaces with a handful of issues, labels and comments in the account internal-drill, exports
// that account, restores this run's namespaces into the account internal-drill-restored, exports that, and
// compares the two field by field on everything a restore keeps. It prints a verdict and exits 0 only when the
// two are identical.
//
// Small and bounded: about 70 requests, and never more than CAP, counted where they are sent. It mints its own
// two tokens with the operator's (MAGIC_TOKEN) and prints no token and no body. Its namespaces stay behind
// (there is no delete); every run uses new names, and compares only its own.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Option } from "../src/core/option.ts";
import { getOr, none, option, some } from "../src/core/option.ts";
import type { Api, Got, Held } from "./transfer.ts";
import { exportTo, heldIn } from "./export-file.ts";
import { comparable, differences, errorCode, minted, request, restoreFrom, settled, within } from "./transfer.ts";

const CAP = 200;
const SOURCE = "internal-drill";
const TARGET = "internal-drill-restored";
const given = parseArgs({ options: { base: { type: "string", default: "" }, jurisdiction: { type: "string", default: "" }, keep: { type: "boolean", default: false } } }).values;
const base = given.base === "" ? getOr(option(process.env["ISSUES_URL"]), "http://localhost:8787") : given.base;
const magic = getOr(option(process.env["MAGIC_TOKEN"]), "");
const run = `drill-${Date.now().toString(36)}`;
const spaces = [run, `${run}-archived`];
const budget = { sent: 0, cap: CAP };
const problems: string[] = [];
const say = (text: string): void => console.log(text);

// ---- 1. what is to survive ---------------------------------------------------------------------------------
type Write = Readonly<{ method: string; path: string; body: Option<unknown>; want: readonly number[] }>;
const under = (namespace: string, rest: string): string => `/v1/namespaces/${namespace}${rest}`;
const place = given.jurisdiction === "" ? none : some({ jurisdiction: given.jurisdiction });
const comment = (key: string, body: string, author: string): Write => ({ method: "POST", path: under(run, `/issues/${key}/comments`), body: some({ body, author }), want: [201] });
const writes: readonly Write[] = [
  { method: "PUT", path: under(run, ""), body: place, want: [201] },
  { method: "PUT", path: under(`${run}-archived`, ""), body: place, want: [201] },
  { method: "PUT", path: under(run, "/issues/Alpha-One"), body: some({ title: "Casing, labels and a body", body: "Line one.\nLine two, with \"quotes\", a tab\t and ünïcödé ✓.", labels: ["bug", "p1", "Needs Triage"], assignee: "ada", creator: "grace" }), want: [201] },
  { method: "PUT", path: under(run, "/issues/two"), body: some({ title: "Closed, with other labels" }), want: [201] },
  { method: "PATCH", path: under(run, "/issues/two"), body: some({ state: "closed", labels: ["done"] }), want: [200] },
  { method: "PUT", path: under(run, "/issues/three"), body: some({ title: "A thread with a removed and an edited comment", assignee: "linus" }), want: [201] },
  comment("three", "first", "ada"),
  comment("three", "second, to be removed", "grace"),
  comment("three", "third", "linus"),
  comment("three", "fourth, before its edit", "ada"),
  comment("three", "fifth", "grace"),
  { method: "DELETE", path: under(run, "/issues/three/comments/2"), body: none, want: [204] },
  { method: "PATCH", path: under(run, "/issues/three/comments/4"), body: some({ body: "fourth, edited" }), want: [200] },
  { method: "PUT", path: under(run, "/issues/four"), body: some({ title: "Nothing but a title" }), want: [201] },
  { method: "PUT", path: under(run, "/issues/five"), body: some({ title: "One comment", labels: ["question"] }), want: [201] },
  comment("five", "only", "linus"),
  { method: "PUT", path: under(`${run}-archived`, "/issues/old"), body: some({ title: "In a namespace that is then archived", body: "Kept." }), want: [201] },
  { method: "POST", path: under(`${run}-archived`, "/issues/old/comments"), body: some({ body: "before the archive", author: "ada" }), want: [201] },
  { method: "PATCH", path: under(`${run}-archived`, ""), body: some({ archived: true }), want: [200] },
];
// 2 namespaces, 6 issues, 4 + 1 + 1 comments.
const EXPECTED = 14;
const seed = async (api: Api, left: readonly Write[]): Promise<void> => {
  const next = option(left[0]);
  const got: Got = next.t === "some" ? await settled(() => request({ api, method: next.value.method, path: next.value.path, body: next.value.body, headers: next.value.method === "DELETE" || next.value.path.includes("/comments/") ? {} : { "idempotency-key": `${run}-${writes.length - left.length}` } }), 12) : { status: 0, body: none, link: "", indexed: false };
  (next.t === "some" && !next.value.want.includes(got.status) ? [next.value] : []).forEach((write) => problems.push(`seed: ${write.method} ${write.path} answered ${got.status} ${errorCode(got)}`));
  return next.t === "some" ? seed(api, left.slice(1)) : Promise.resolve();
};

// ---- 2. an export of this run's namespaces -----------------------------------------------------------------
// An export finds issues through the index, which a write normally reaches before it answers and otherwise
// within seconds: the account is exported until this run's things are all there, six times at most, two
// seconds apart. Then once more, in pages small enough that the export crosses several page boundaries.
const directory = mkdtempSync(join(tmpdir(), "issues-drill-"));
const count = (held: Held): number => held.namespaces.length + held.issues.length + held.comments.length;
type Taken = Readonly<{ held: Held; total: number; ok: boolean }>;
const taken = async ({ api, name, per_page }: Readonly<{ api: Api; name: string; per_page: number }>): Promise<Taken> => {
  const file = join(directory, `${name}.ndjson`);
  const done = await exportTo({ api, file, per_page });
  const all = done.ok ? heldIn(file) : { id: "", whole: false, namespaces: [], issues: [], comments: [], unread: 0 };
  (done.ok ? [] : [done.why]).forEach((why) => problems.push(`export ${name}: ${why}`));
  return { held: within(all, spaces), total: count(all), ok: done.ok && all.whole && all.unread === 0 };
};
const awaited = async ({ api, name, attempt }: Readonly<{ api: Api; name: string; attempt: number }>): Promise<Taken> => {
  const got = await taken({ api, name: `${name}-${attempt}`, per_page: 100 });
  const again = got.ok && count(got.held) < EXPECTED && attempt < 6;
  await new Promise((done) => setTimeout(done, again ? 2_000 : 0));
  return again ? awaited({ api, name, attempt: attempt + 1 }) : got;
};
const exported = async (api: Api, name: string): Promise<Taken> => {
  const first = await awaited({ api, name, attempt: 1 });
  return first.ok ? taken({ api, name: `${name}-paged`, per_page: Math.max(1, Math.min(100, Math.ceil(first.total / 4))) }) : first;
};

// ---- the drill ---------------------------------------------------------------------------------------------
const source = magic === "" ? none : await minted({ base, magic, account_id: SOURCE, home: {}, cap: budget });
const target = magic === "" ? none : await minted({ base, magic, account_id: TARGET, home: {}, cap: budget });
const verdict =
  source.t === "none" || target.t === "none"
    ? ["no tokens: MAGIC_TOKEN is missing, or the service refused to mint (run with node --env-file=.env)"]
    : await (async (): Promise<readonly string[]> => {
        say(`drill ${run} against ${base}: ${SOURCE} -> ${TARGET}`);
        await seed(source.value, writes);
        say(`1. seeded ${writes.length} writes (${problems.length} problems)`);
        const before = await exported(source.value, "source");
        say(`2. exported ${SOURCE}: ${before.total} items in the account, ${count(before.held)} of this run (want ${EXPECTED})`);
        const restored = before.ok ? await restoreFrom({ api: target.value, held: before.held, at_once: 3 }) : { namespaces: 0, issues: 0, comments: 0, failures: ["nothing to restore"] };
        say(`3. restored into ${TARGET}: ${restored.namespaces} namespaces, ${restored.issues} issues, ${restored.comments} comments, ${restored.failures.length} failures`);
        const after = await exported(target.value, "target");
        say(`4. exported ${TARGET}: ${after.total} items in the account, ${count(after.held)} of this run`);
        const left = comparable(before.held);
        return [
          ...problems,
          ...restored.failures.map((failure) => `restore: ${failure}`),
          ...(before.ok && after.ok ? [] : ["an export was not whole"]),
          ...(left.size === EXPECTED ? [] : [`the source export holds ${left.size} of this run's ${EXPECTED} things`]),
          ...differences({ source: left, restored: comparable(after.held) }),
        ];
      })();
(given.keep ? [] : [directory]).forEach((gone) => rmSync(gone, { recursive: true, force: true }));
verdict.slice(0, 40).forEach((problem) => say(`  ${problem}`));
say(`${verdict.length === 0 ? `IDENTICAL: ${EXPECTED} things exported, restored and exported again agree on every field a restore keeps` : `NOT IDENTICAL: ${verdict.length} problems`} (${budget.sent} requests, cap ${CAP}${given.keep ? `, files kept in ${directory}` : ""})`);
process.exitCode = verdict.length === 0 ? 0 : 1;
