// Whether the settings in the environment may be deployed (ops/deployment.ts `problemsOf`), and then the command given,
// run with them. cloudflare.config.ts reads the same settings, so a deploy always goes through here.
//   node --env-file=.env bin/configured.ts                       only says what is wrong, if anything
//   node --env-file=.env bin/configured.ts pnpm exec cf deploy   runs that when nothing is
// The retired Worker's name is allowed only when Cloudflare says that Worker is gone, or that this code has taken its
// place (`nameProblems`): it is asked every time, and only then is the command told so (NAME_CHECKED, which
// cloudflare.config.ts wants to see).
import { spawnSync } from "node:child_process";
import { getOr, option } from "../src/core/option.ts";
import { RETIRED, deployment, nameProblems, problemsOf } from "../ops/deployment.ts";
import { heldIn } from "./held.ts";

const at = deployment(process.env);
const needed = ["TOKEN_KEY_k1", "MAGIC_TOKEN_HASHES", "MAGIC_TOKEN", ...(at.alerts === "" ? [] : ["ALERT_TARGET", "ANALYTICS_TOKEN"])];
const unset = [...problemsOf(at), ...needed.filter((name) => getOr(option(process.env[name]), "") === "").map((name) => `${name} is not set.`)];
// Cloudflare is asked last, and only about the one name that needs it.
const problems = unset.length > 0 || at.worker !== RETIRED.worker ? unset : nameProblems({ worker: at.worker, listed: heldIn() });
problems.forEach((problem) => console.error(`NOT DEPLOYABLE ${problem}`));
console.error(problems.length === 0 ? `deploying to "${at.worker}" at ${at.url}, alerts ${at.alerts === "" ? "off" : `to ${at.alerts}`}` : ".env.example says what each setting is; docs/production.md where its value comes from.");

const [command, ...args] = process.argv.slice(2);
const ran = problems.length === 0 ? getOr(option(command), "") : "";
process.exitCode = problems.length > 0 ? 1 : ran === "" ? 0 : getOr(option(spawnSync(ran, args, { stdio: "inherit", env: { ...process.env, NAME_CHECKED: at.worker } }).status), 1);
