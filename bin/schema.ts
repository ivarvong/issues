// Stored shapes and the naming epoch move together. Every object name carries the epoch (src/core/names.ts),
// so a new epoch is an empty world. If a CREATE statement changes and the epoch does not, objects written
// under the old shape are read with the new code, and that is a 500. This gate makes that impossible to ship:
// schema.lock records the epoch and a hash of every CREATE statement, and the two must change together.
//   node bin/schema.ts           check
//   node bin/schema.ts --write   record the current pair (after bumping EPOCH)
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { getOr, option } from "../src/core/option.ts";

const ddl = readdirSync("src/do")
  .toSorted()
  .flatMap((f) => [...readFileSync(`src/do/${f}`, "utf8").matchAll(/CREATE (TABLE|INDEX)[^`"]*/g)].map((m) => m[0]))
  .map((s) => s.replace(/\s+/g, " ").trim());
const hash = createHash("sha256").update(ddl.join("\n")).digest("hex").slice(0, 16);
const epoch = [...readFileSync("src/core/names.ts", "utf8").matchAll(/const EPOCH = "([^"]+)"/g)].map((m) => getOr(option(m[1]), "")).join("");
const now = `${epoch} ${hash}`;
const held = existsSync("schema.lock") ? readFileSync("schema.lock", "utf8").trim() : "";
const parts = held.split(" ");
const heldEpoch = getOr(option(parts[0]), "");
const heldHash = getOr(option(parts[1]), "");

if (process.argv.includes("--write")) {
  writeFileSync("schema.lock", `${now}\n`);
  console.log(`schema.lock: epoch ${epoch}, ${ddl.length} statements, ${hash}`);
} else if (hash !== heldHash && epoch === heldEpoch) {
  console.error(`schema changed (${heldHash} -> ${hash}) but the epoch is still ${epoch}.\nBump EPOCH in src/core/names.ts, then run: node bin/schema.ts --write`);
  process.exit(1);
} else if (now !== held) {
  console.error(`schema.lock is out of date (${held} -> ${now}). Run: node bin/schema.ts --write`);
  process.exit(1);
} else {
  console.log(`schema ok: epoch ${epoch}, ${ddl.length} statements`);
}
