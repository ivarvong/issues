// Whether the settings in the environment may be deployed (ops/deployment.ts `problemsOf`), and then the command given,
// run with them. cloudflare.config.ts reads the same settings, so a deploy always goes through here.
//   node --env-file=.env bin/configured.ts                       only says what is wrong, if anything
//   node --env-file=.env bin/configured.ts pnpm exec cf deploy   runs that when nothing is
import { spawnSync } from "node:child_process";
import { getOr, option } from "../src/core/option.ts";
import { deployment, problemsOf } from "../ops/deployment.ts";

const at = deployment(process.env);
const needed = ["TOKEN_KEY_k1", "MAGIC_TOKEN_HASHES", "MAGIC_TOKEN", ...(at.alerts === "" ? [] : ["ALERT_TARGET", "ANALYTICS_TOKEN"])];
const problems = [...problemsOf(at), ...needed.filter((name) => getOr(option(process.env[name]), "") === "").map((name) => `${name} is not set.`)];
problems.forEach((problem) => console.error(`NOT DEPLOYABLE ${problem}`));
console.error(problems.length === 0 ? `deploying to "${at.worker}" at ${at.url}, alerts ${at.alerts === "" ? "off" : `to ${at.alerts}`}` : ".env.example says what each setting is; docs/production.md where its value comes from.");

const [command, ...args] = process.argv.slice(2);
const ran = problems.length === 0 ? getOr(option(command), "") : "";
process.exitCode = problems.length > 0 ? 1 : ran === "" ? 0 : getOr(option(spawnSync(ran, args, { stdio: "inherit" }).status), 1);
