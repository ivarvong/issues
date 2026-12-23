// Delete the retired Worker, with everything it stored, for good (docs/production.md). It has the name the new one
// takes over, so the plain command, typed again a day later, would delete production. This one cannot: it deletes
// that name only while the Worker behind it is the retired one, and only when the trial has just passed its smoke.
//   node --env-file=.env bin/retire.ts             says whether it would, and deletes nothing
//   node --env-file=.env bin/retire.ts --delete    deletes it
import { spawnSync } from "node:child_process";
import { getOr, option } from "../src/core/option.ts";
import type { Held } from "../ops/deployment.ts";
import { OURS, RETIRED, TRIAL } from "../ops/deployment.ts";
import { heldIn } from "./held.ts";

const SMOKE_MS = 240_000;
const DELETE_MS = 300_000;
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const classesOf = (worker: string, held: readonly Held[]): readonly string[] => held.filter((one) => one.script === worker).map((one) => one.class);

const held = getOr(heldIn(), []);
const [old, trial] = [classesOf(RETIRED.worker, held), classesOf(TRIAL, held)];
const wrong = [
  ...(old.includes(RETIRED.class) && !old.includes(OURS) ? [] : [`"${RETIRED.worker}" is not the retired Worker (${old.length === 0 ? "nothing is stored under that name, or Cloudflare did not say" : old.join(", ")})`]),
  ...(trial.includes(OURS) ? [] : [`the trial Worker "${TRIAL}" is not there: deploy and test it first`]),
];
const smoke = wrong.length === 0 ? spawnSync("bin/trial.sh", ["node", "--env-file=.env", "bin/smoke.ts"], { encoding: "utf8", timeout: SMOKE_MS }) : { status: 1, stdout: "" };
const problems = wrong.length > 0 ? wrong : smoke.status === 0 ? [] : [`the trial's smoke failed: ${getOr(option(smoke.stdout.trim().split("\n").at(-1)), "")}`];
problems.forEach((problem) => console.error(`NOT DELETING ${problem}`));

const gone = async (left: number): Promise<boolean> => {
  const now = heldIn();
  const is = now.t === "some" && now.value.length > 0 && classesOf(RETIRED.worker, now.value).length === 0;
  await pause(is || left === 0 ? 0 : 5_000);
  return is || (left > 0 && (await gone(left - 1)));
};
const asked = process.argv.includes("--delete");
const deleted = problems.length === 0 && asked ? spawnSync("pnpm", ["exec", "cf", "workers", "delete", RETIRED.worker, "--force"], { stdio: "inherit", timeout: DELETE_MS }).status === 0 : false;
const done = deleted && (await gone(24));
console.log(problems.length > 0 ? "nothing was deleted" : !asked ? `would delete the Worker "${RETIRED.worker}" and its ${old.length} Durable Object classes (${old.join(", ")}): run it with --delete` : done ? `"${RETIRED.worker}" is gone, and the name is free` : `"${RETIRED.worker}" may not be gone: look at the message above, and run this again without --delete`);
process.exitCode = problems.length > 0 || (asked && !done) ? 1 : 0;
