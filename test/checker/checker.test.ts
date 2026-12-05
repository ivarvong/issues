import { expect, test } from "vitest";
import { explore } from "./explore.ts";
import { echo, growth, sync } from "./scenarios.ts";
import { realCore } from "./world.ts";

test.each([sync, growth, echo])("every interleaving of $name keeps the invariants", (sc) => {
  const report = explore(sc, realCore);
  console.log(sc.name, { states: report.states, terminals: report.terminals, complete: report.complete });
  expect(report.violation).toEqual({ t: "none" });
  expect(report.complete).toBe(true);
});
