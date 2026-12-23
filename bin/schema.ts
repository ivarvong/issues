// Stored data survives every deploy, and this gate is what keeps a deploy from stranding it (docs/migrations.md).
//
//   1. Object names are frozen. A name is the only way to an object, so a function in src/core/names.ts that
//      answers differently puts everything stored out of reach. schema.lock records what each of them answers
//      for one fixed example (EXAMPLES there), and an answer that was recorded never changes.
//   2. A table or index keeps the shape it first shipped with, unless a migration step changes it. schema.lock
//      records every CREATE statement as it first shipped. Its statement in the code may differ from that only
//      by what the steps on that table add: this check builds both in SQLite (the first statement plus the
//      steps, and the statement as it is now) and compares their columns. So an object made today and an object
//      made a year ago and migrated on its next wake hold the same shape.
//   3. The migration list only grows. schema.lock records each step's name and hash in order: a recorded step
//      that was edited, moved or removed fails. A step is one added column (src/do/migrations.ts says why), and
//      each is run here to see that it adds exactly the column it names.
//
//   node bin/schema.ts           check (bin/ship.sh runs it first)
//   node bin/schema.ts --write   record what is new: a name, a table or index, a step. It never rewrites what
//                                is recorded, and writes nothing while anything above fails.
//   options: --root <dir> (a tree to read instead of .)   --lock <file>
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { array, json, object, record, str } from "../src/core/decode.ts";
import { andThen, getOr, is, lookup, option } from "../src/core/option.ts";

const argv = process.argv.slice(2);
const argument = (name: string, fallback: string): string => (argv.includes(`--${name}`) ? getOr(option(argv[argv.indexOf(`--${name}`) + 1]), fallback) : fallback);
const root = resolve(argument("root", "."));
const lockFile = resolve(argument("lock", join(root, "schema.lock")));

// ---- what the code says ------------------------------------------------------------------------------------
const loaded = async (file: string): Promise<Readonly<Record<string, unknown>>> => (await import(pathToFileURL(join(root, file)).href)) as Readonly<Record<string, unknown>>;
const examples = andThen(lookup(await loaded("src/core/names.ts"), "EXAMPLES"), record(str));
const named: Readonly<Record<string, string>> = getOr(examples, {});
// Every CREATE statement of every Durable Object class, by the name of what it makes.
const statements: readonly Readonly<{ name: string; text: string }>[] = readdirSync(join(root, "src/do"))
  .toSorted()
  .flatMap((file) => [...readFileSync(join(root, "src/do", file), "utf8").matchAll(/CREATE (TABLE|INDEX)[^`"]*/g)].map((found) => found[0].replaceAll(/\s+/g, " ").trim()))
  .map((text) => ({ name: getOr(andThen(option(/^CREATE (?:TABLE|INDEX) IF NOT EXISTS (\w+)/.exec(text)), (found) => option(found[1])), ""), text }));
const created: Readonly<Record<string, string>> = Object.fromEntries(statements.map((statement) => [statement.name, statement.text]));

const stepOf = object({ name: str, table: str, column: str, statements: array(str) });
type Step = Readonly<{ name: string; table: string; column: string; statements: readonly string[] }>;
const listed = andThen(lookup(await loaded("src/do/migrations.ts"), "MIGRATIONS"), array(stepOf));
const steps: readonly Step[] = getOr(listed, []);
const hashOf = (step: Step): string => createHash("sha256").update(JSON.stringify([step.name, step.table, step.column, step.statements.map((statement) => statement.replaceAll(/\s+/g, " ").trim())])).digest("hex").slice(0, 16);

// ---- what is recorded --------------------------------------------------------------------------------------
const lockOf = object({ names: record(str), created: record(str), migrations: array(object({ name: str, hash: str })) });
const held = existsSync(lockFile) ? andThen(json(readFileSync(lockFile, "utf8")), lockOf) : option({ names: {}, created: {}, migrations: [] });
const lock = getOr(held, { names: {}, created: {}, migrations: [] });

// ---- the checks --------------------------------------------------------------------------------------------
// The columns of a table after `run`, as SQLite describes them: name, type, NOT NULL, default, key, in order.
const columnsAfter = (run: readonly string[]): Readonly<{ columns: string; error: string }> => {
  const database = new DatabaseSync(":memory:");
  const built = { columns: "", error: "" };
  try {
    run.forEach((statement) => database.exec(statement));
    const table = getOr(andThen(option(/^CREATE TABLE IF NOT EXISTS (\w+)/.exec(getOr(option(run[0]), ""))), (found) => option(found[1])), "");
    built.columns = JSON.stringify(database.prepare(`PRAGMA table_info(${table})`).all());
  } catch (thrown) {
    built.error = thrown instanceof Error ? thrown.message : "failed";
  } finally {
    database.close();
  }
  return built;
};
const columnNames = (columns: string): readonly string[] => getOr(andThen(json(columns), array(object({ name: str }))), []).map((column) => column.name);

const IDENTIFIER = /^[a-z][a-z0-9_]*$/;
const stepsOn = (table: string): readonly Step[] => steps.filter((step) => step.table === table);
// What a table held before step number `index` of its own steps: its first statement, then the steps before.
const before = (first: string, table: string, index: number): readonly string[] => [first, ...stepsOn(table).slice(0, index).flatMap((step) => step.statements)];

const problems: readonly string[] = [
  ...(examples.t === "some" ? [] : ["src/core/names.ts must export EXAMPLES: what each naming function answers for a fixed example."]),
  ...(held.t === "some" ? [] : [`${lockFile} is not a schema lock. Restore it from git: it is the record of what is deployed.`]),
  // 1. Names.
  ...Object.entries(lock.names).flatMap(([what, first]): readonly string[] => (is(lookup(named, what), first) ? [] : [`the object name \`${what}\` was \`${first}\` and src/core/names.ts now makes it \`${getOr(lookup(named, what), "(nothing)")}\`. Object names are frozen: every object stored under the old one would be out of reach. Put it back (docs/migrations.md).`])),
  ...(listed.t === "some" ? [] : ["src/do/migrations.ts must export MIGRATIONS: a list of { name, table, column, statements }."]),
  ...statements.filter((statement) => statement.name === "").map((statement) => `a CREATE statement in src/do is not \`CREATE TABLE|INDEX IF NOT EXISTS <name>\`: ${statement.text.slice(0, 60)}`),
  ...statements.filter((statement, index) => statements.findIndex((other) => other.name === statement.name) !== index).map((statement) => `two CREATE statements in src/do make \`${statement.name}\`: a name is one shape, in every class.`),
  // 2. Shapes.
  ...Object.entries(lock.created).flatMap(([name, first]): readonly string[] => {
    const now = lookup(created, name);
    const mine = stepsOn(name);
    const migrated = columnsAfter(before(first, name, mine.length));
    const current = columnsAfter([getOr(now, "")]);
    return now.t === "none"
      ? [`\`${name}\` is recorded as shipped and its CREATE statement is gone from src/do: objects out there hold it. Keep the statement.`]
      : mine.length === 0
        ? now.value === first
          ? []
          : [`the CREATE statement of \`${name}\` changed and no migration step changes \`${name}\`: an object written before holds the old shape, and the new code would read it wrong. Put the statement back, or add a step to src/do/migrations.ts (docs/migrations.md).\n    shipped: ${first}\n    now:     ${now.value}`]
        : migrated.error !== "" || current.error !== ""
          ? [`\`${name}\` could not be built to compare its shapes: ${migrated.error}${current.error}`]
          : migrated.columns === current.columns
            ? []
            : [`\`${name}\` as first shipped plus its migration steps is not \`${name}\` as its CREATE statement makes it now: a migrated object and a new one would hold different shapes.\n    migrated: ${columnNames(migrated.columns).join(", ")}\n    created:  ${columnNames(current.columns).join(", ")}\n    (the same columns in the same order, each with the same type, NOT NULL and default)`];
  }),
  // 3. The list.
  ...lock.migrations.flatMap((recorded, index): readonly string[] => {
    const step = option(steps[index]);
    return step.t === "some" && step.value.name === recorded.name && hashOf(step.value) === recorded.hash
      ? []
      : [`migration step ${index + 1} is recorded as \`${recorded.name}\` (${recorded.hash}) and src/do/migrations.ts has ${step.t === "some" ? `\`${step.value.name}\` (${hashOf(step.value)})` : "nothing"} there: a step that has shipped is never edited, moved or removed. Objects have applied it as it was. Put it back, and append a new step.`];
  }),
  ...steps.filter((step, index) => steps.findIndex((other) => other.name === step.name) !== index).map((step) => `two migration steps are named \`${step.name}\`.`),
  ...steps.flatMap((step): readonly string[] => {
    const first = getOr(lookup(lock.created, step.table), "");
    const index = stepsOn(step.table).indexOf(step);
    const was = columnsAfter(before(first, step.table, index));
    const after = columnsAfter(before(first, step.table, index + 1));
    const single = /\bone INTEGER PRIMARY KEY CHECK \(one = 1\)/.test(first);
    const [adding, ...filling] = step.statements.map((statement) => statement.replaceAll(/\s+/g, " ").trim());
    const said = (problem: string): readonly string[] => [`migration step \`${step.name}\`: ${problem}`];
    return !IDENTIFIER.test(step.table) || !IDENTIFIER.test(step.column) || step.name === ""
      ? said("needs a name, and a table and a column in lower case (a-z, 0-9, _).")
      : first === "" || !first.startsWith("CREATE TABLE")
        ? said(`\`${step.table}\` is not a table that has shipped. A new table needs no step: its first write makes it.`)
        : !new RegExp(`^ALTER TABLE ${step.table} ADD COLUMN ${step.column} \\w+ NOT NULL DEFAULT \\S.*$`).test(getOr(option(adding), ""))
          ? said(`its first statement must be \`ALTER TABLE ${step.table} ADD COLUMN ${step.column} <type> NOT NULL DEFAULT <constant>\`: a row written before the step reads as the default, and code from before the step can still write the row.`)
          : filling.some((statement) => !statement.startsWith(`UPDATE ${step.table} SET `)) || (filling.length > 0 && !single)
            ? said(`after the ALTER it may only \`UPDATE ${step.table} SET ...\`, and only when \`${step.table}\` is a table of one row (\`one INTEGER PRIMARY KEY CHECK (one = 1)\`): a step runs inside the call that woke the object, and a statement over a table of any size is not bounded.`)
            : was.error !== "" || after.error !== ""
              ? said(`does not run on \`${step.table}\` as it was before it: ${was.error}${after.error}`)
              : columnNames(was.columns).includes(step.column) || !columnNames(after.columns).includes(step.column) || columnNames(after.columns).length !== columnNames(was.columns).length + 1
                ? said(`must add exactly the column \`${step.column}\`: that column is how an object knows it has applied the step.`)
                : [];
  }),
];

const fresh = [...Object.keys(named).filter((what) => lookup(lock.names, what).t === "none").map((what) => `name ${what}`), ...statements.filter((statement) => lookup(lock.created, statement.name).t === "none").map((statement) => statement.name), ...steps.slice(lock.migrations.length).map((step) => `step ${step.name}`)];
const summary = `${Object.keys(named).length} names, ${statements.length} statements, ${steps.length} migration steps`;

if (problems.length > 0) {
  console.error(["schema: this deploy would strand or misread stored data.", ...problems.map((problem) => `  ${problem}`)].join("\n"));
  process.exit(1);
} else if (argv.includes("--write")) {
  // Recorded statements stay as they were first recorded; new ones are added; the step list is the code's.
  const next = { names: { ...named, ...lock.names }, created: { ...Object.fromEntries(statements.map((statement) => [statement.name, statement.text])), ...lock.created }, migrations: steps.map((step) => ({ name: step.name, hash: hashOf(step) })) };
  writeFileSync(lockFile, `${JSON.stringify(next, (_key, value: unknown) => value, 1)}\n`);
  console.log(`schema.lock: ${summary}${fresh.length > 0 ? `\n  recorded: ${fresh.join(", ")}` : ""}`);
} else if (fresh.length > 0) {
  console.error(`schema.lock does not record: ${fresh.join(", ")}.\nRun: node bin/schema.ts --write   and commit schema.lock with the change.`);
  process.exit(1);
} else {
  console.log(`schema ok: ${summary}`);
}
