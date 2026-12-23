// The service's objective and the rules that say it is in danger (docs/internals.md "Alerts"). Pure: counts in,
// decisions out. src/entry/alerts.ts evaluates them on the cron and tells somebody; bin/q.ts prints them.
//
// The objective: 99.9% of requests answered without a server error, over a rolling 7 days. A 4xx is the client's and
// counts as good; any 5xx is bad. The error budget is the 0.1% that may fail.
// Burn rate is how fast the budget is being spent: at 1 the week's budget lasts exactly the week, at 14 it lasts
// 12 hours. Everything here is said of the 7-day budget. (The figures often quoted, 14.4 and 6, are shares of a
// 30-day one: on this budget they would be gone in 12 and 28 hours, not in 2 and 5 days.)
import type { Option } from "./option.ts";
import { none, some } from "./option.ts";

export const OBJECTIVE = 0.999;
export const WINDOW_MINUTES = 7 * 24 * 60;
export type Count = Readonly<{ all: number; bad: number }>;
export const burnOf = ({ all, bad }: Count): number => (all === 0 ? 0 : bad / all / (1 - OBJECTIVE));

// A rule fires while a long and a short window both burn at `burn` or more: the long one says it matters, the short
// one that it is still going on, so an alert ends minutes after its cause does.
//   page    the budget would be gone in 12 hours: somebody is needed now. An hour of it is a twelfth of the budget.
//   ticket  gone in two days: somebody is needed today.
export type Severity = "page" | "ticket";
export type Rule = Readonly<{ severity: Severity; long_minutes: number; short_minutes: number; burn: number }>;
export const RULES: readonly Rule[] = [
  { severity: "page", long_minutes: 60, short_minutes: 5, burn: WINDOW_MINUTES / (12 * 60) },
  { severity: "ticket", long_minutes: 360, short_minutes: 30, burn: WINDOW_MINUTES / (48 * 60) },
];
// The fewest failures that can fire a rule. With little traffic one failure is any burn rate you like: one of a
// hundred requests is 10. Two may be one client trying again. A quiet service is watched by the canary instead.
export const MIN_BAD = 3;
export type Reading = Readonly<{ long: Count; short: Count }>;
export const fires = (rule: Rule, { long, short }: Reading): boolean => long.bad >= MIN_BAD && burnOf(long) >= rule.burn && burnOf(short) >= rule.burn;

// What to say about a rule now, given what it read now and what it read one evaluation ago. Nothing is remembered
// between evaluations: both readings come from the same data, so there is no state to lose and none to grow.
//   firing    it fires and did not before
//   reminder  it still fires, said again at every third evaluation (`remind`), in case the first was not delivered
//   resolved  it fired before and does not now
export type Notice = Readonly<{ t: "firing" | "reminder" | "resolved"; rule: Rule; reading: Reading }>;
export const noticeOf = ({ rule, now, before, remind }: Readonly<{ rule: Rule; now: Reading; before: Reading; remind: boolean }>): Option<Notice> => {
  const [is, was] = [fires(rule, now), fires(rule, before)];
  return is && !was ? some({ t: "firing", rule, reading: now }) : is && remind ? some({ t: "reminder", rule, reading: now }) : !is && was ? some({ t: "resolved", rule, reading: now }) : none;
};
