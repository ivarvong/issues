// Run one checker scenario with a chosen budget: node bin/check.ts <scenario> <lose> <crash> <lists> <max_states>
import { getOr, lookup } from "../src/core/option.ts";
import { explore } from "../test/checker/explore.ts";
import { scenarios, sync } from "../test/checker/scenarios.ts";
import { realCore } from "../test/checker/world.ts";

const [name = "sync", ...rest] = process.argv.slice(2);
const chosen = getOr(lookup(scenarios, name), sync);
const [lose = chosen.budget.lose, crash = chosen.budget.crash, lists = chosen.budget.lists, max_states = chosen.max_states] =
  rest.map(Number);
const started = performance.now();
const report = explore({ ...chosen, budget: { lose, crash, lists }, max_states }, realCore);
console.log(JSON.stringify({ ...report, ms: Math.round(performance.now() - started) }).slice(0, 4000));
