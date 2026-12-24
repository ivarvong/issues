// The rules that say the error budget is in danger (src/core/slo.ts).
import { expect, test } from "vitest";
import { getOr, map } from "../../src/core/option.ts";
import type { Count, Reading } from "../../src/core/slo.ts";
import { MIN_BAD, RULES, WINDOW_MINUTES, burnOf, fires, noticeOf } from "../../src/core/slo.ts";

const reading = (long: Count, short: Count): Reading => ({ long, short });
const firing = ({ long, short }: Reading): readonly string[] => RULES.filter((rule) => fires(rule, reading(long, short))).map((rule) => rule.severity);

test("burn is the share that failed over the share that may, and a rule's burn is how long the 7-day budget would last", () => {
  expect([burnOf({ all: 0, bad: 0 }), Math.round(burnOf({ all: 1_000, bad: 1 }) * 100) / 100, Math.round(burnOf({ all: 1_000, bad: 14 }) * 100) / 100]).toEqual([0, 1, 14]);
  expect(RULES.map((rule) => [rule.severity, rule.burn, WINDOW_MINUTES / 60 / rule.burn])).toEqual([["page", 14, 12], ["ticket", 3.5, 48]]);
});

test("a rule fires on both windows or not at all, and never on fewer than three failures", () => {
  const bad = { all: 1_000, bad: 20 }; // burn 20
  const slow = { all: 1_000, bad: 5 }; // burn 5
  const clean = { all: 1_000, bad: 0 };
  expect([firing(reading(bad, bad)), firing(reading(slow, slow)), firing(reading(bad, clean)), firing(reading(clean, bad)), firing(reading(clean, clean))]).toEqual([["page", "ticket"], ["ticket"], [], [], []]);
  expect([MIN_BAD, firing(reading({ all: 3, bad: 2 }, { all: 3, bad: 2 })), firing(reading({ all: 3, bad: 3 }, { all: 3, bad: 3 }))]).toEqual([3, [], ["page", "ticket"]]);
});

test("a rule is said when it starts, every third evaluation while it lasts, and when it is over", () => {
  const [on, off] = [reading({ all: 100, bad: 50 }, { all: 100, bad: 50 }), reading({ all: 100, bad: 0 }, { all: 100, bad: 0 })];
  const said = (now: Reading, before: Reading, remind: boolean): readonly string[] => RULES.map((rule) => getOr(map(noticeOf({ rule, now, before, remind }), (notice) => notice.t), "nothing"));
  expect([said(on, off, false), said(on, on, false), said(on, on, true), said(off, on, false), said(off, off, true)]).toEqual([
    ["firing", "firing"],
    ["nothing", "nothing"],
    ["reminder", "reminder"],
    ["resolved", "resolved"],
    ["nothing", "nothing"],
  ]);
});
