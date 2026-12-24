// Fills the three empty secrets of a .env with new random ones, in place. Nothing of them is printed.
//   node bin/new-secrets.ts [file]       default: .env, copied from .env.example first
// It never replaces one that is set: a new TOKEN_KEY_k1 would end every token there is.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { getOr, option } from "../src/core/option.ts";

const file = getOr(option(process.argv[2]), ".env");
const random = (): string => randomBytes(32).toString("base64url");
const magic = random();
const made: Readonly<Record<string, string>> = { TOKEN_KEY_k1: random(), MAGIC_TOKEN_HASHES: createHash("sha256").update(magic).digest("hex"), MAGIC_TOKEN: magic };
const lines = readFileSync(file, "utf8").split("\n");
const names = Object.keys(made);
const ready = names.every((name) => lines.filter((line) => line === `${name}=`).length === 1);
const filled = lines.map((line) => getOr(option(names.filter((name) => ready && line === `${name}=`).map((name) => `${line}${getOr(option(made[name]), "")}`)[0]), line));
writeFileSync(file, filled.join("\n"));
chmodSync(file, 0o600);
console.log(ready ? `${file}: ${names.join(", ")} are new` : `${file} is unchanged: each of ${names.join(", ")} must be there once, and empty`);
process.exitCode = ready ? 0 : 1;
