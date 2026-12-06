// The schema gate (bin/schema.ts, docs/migrations.md), run as bin/ship.sh runs it, against a small tree of its
// own: what must never ship does not pass it.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";

type Tree = Readonly<{ epoch: string; issue: string; steps: string }>;
const SHIPPED: Tree = { epoch: "9", issue: "one INTEGER PRIMARY KEY CHECK (one = 1), title TEXT NOT NULL", steps: "" };
const PRIORITY = '{ name: "issue-priority", table: "issue", column: "priority", statements: ["ALTER TABLE issue ADD COLUMN priority INTEGER NOT NULL DEFAULT 3"] }';

const gate = (root: string, tree: Tree, write: boolean): Readonly<{ status: number; said: string }> => {
  writeFileSync(join(root, "src/core/names.ts"), `const EPOCH = "${tree.epoch}";\nexport const name = EPOCH;\n`);
  writeFileSync(join(root, "src/do/issue.ts"), `export const DDL = \`CREATE TABLE IF NOT EXISTS issue (${tree.issue})\`;\n`);
  writeFileSync(join(root, "src/do/migrations.ts"), `export const MIGRATIONS = [${tree.steps}];\n`);
  const ran = spawnSync(process.execPath, [resolve("bin/schema.ts"), "--root", root, ...(write ? ["--write"] : [])], { encoding: "utf8" });
  return { status: ran.status === 0 ? 0 : 1, said: `${ran.stdout}${ran.stderr}` };
};
const shipped = (): string => {
  const root = mkdtempSync(join(tmpdir(), "schema-gate-"));
  mkdirSync(join(root, "src/core"), { recursive: true });
  mkdirSync(join(root, "src/do"), { recursive: true });
  expect(gate(root, SHIPPED, true).status).toBe(0);
  return root;
};

test("the schema gate: the epoch is frozen, a shipped shape changes only by a step, and a shipped step never changes", () => {
  const root = shipped();
  expect(gate(root, SHIPPED, false).status).toBe(0);
  // The epoch moved: every stored object would be out of reach. Not even --write records it.
  expect(gate(root, { ...SHIPPED, epoch: "10" }, true)).toMatchObject({ status: 1, said: expect.stringContaining("frozen") as unknown });
  // A CREATE statement changed and nothing migrates the objects written before.
  const widened = `${SHIPPED.issue}, priority INTEGER NOT NULL DEFAULT 3`;
  expect(gate(root, { ...SHIPPED, issue: widened }, true)).toMatchObject({ status: 1, said: expect.stringContaining("no migration step") as unknown });
  // A step with no matching CREATE: a migrated object and a new one would differ.
  expect(gate(root, { ...SHIPPED, steps: PRIORITY }, true)).toMatchObject({ status: 1, said: expect.stringContaining("different shapes") as unknown });
  // The step and the CREATE statement together: new until recorded, then accepted.
  const stepped: Tree = { ...SHIPPED, issue: widened, steps: PRIORITY };
  expect(gate(root, stepped, false)).toMatchObject({ status: 1, said: expect.stringContaining("--write") as unknown });
  expect([gate(root, stepped, true).status, gate(root, stepped, false).status]).toEqual([0, 0]);
  // Once recorded, the step is never edited (another default) or removed, and a second step is appended after it.
  expect(gate(root, { ...stepped, steps: PRIORITY.replace("DEFAULT 3", "DEFAULT 4") }, true)).toMatchObject({ status: 1, said: expect.stringContaining("never edited") as unknown });
  expect(gate(root, { ...stepped, steps: "" }, true).status).toBe(1);
  // What a step may be: one NOT NULL column with a default. Anything else is refused by name.
  const dropping = '{ name: "issue-untitled", table: "issue", column: "title", statements: ["ALTER TABLE issue DROP COLUMN title"] }';
  expect(gate(root, { ...stepped, steps: `${PRIORITY}, ${dropping}` }, true)).toMatchObject({ status: 1, said: expect.stringContaining("issue-untitled") as unknown });
});
