// Fault rules (src/core/faults.ts, docs/chaos.md): what may be written, and how one call is decided.
import { expect, test } from "vitest";
import * as C from "../../src/core/faults.ts";
import * as F from "../../src/core/flags.ts";
import type { Option } from "../../src/core/option.ts";
import { none, some } from "../../src/core/option.ts";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const at = (minutes: number): string => new Date(NOW + minutes * 60_000).toISOString();
const base = { id: "one", fault: { t: "stall" }, where: { side: "client", site: "entity" }, target: { accounts: ["internal-chaos"], percentage: 100 }, expires_at: at(10), note_code: "chaos_experiment" };
const written = (rules: readonly unknown[]): string => {
  const made = C.faultsFrom({ given: rules, now: NOW });
  return made.t === "ok" ? "ok" : made.error.reason === "rule refused" ? made.error.message.replace(/^fault rule `[^`]*`: /, "").slice(0, 28) : made.error.reason;
};
const rulesOf = (rules: readonly unknown[]): readonly C.FaultRule[] => {
  const made = C.faultsFrom({ given: rules, now: NOW });
  return made.t === "ok" ? C.rulesIn(made.value) : [];
};
const context = (account_id: string, namespace: Option<string> = none, issue_key: Option<string> = none): Option<F.Context> => some({ account_id, namespace, issue_key });
const ENTITY: C.Call = { side: "client", site: "entity", object: "", message_kind: "", attempt: 1 };
const decided = (asked: Readonly<{ rules: readonly C.FaultRule[]; now: number; context: Option<F.Context>; call: C.Call }>): string =>
  C.decideFault({ ...asked, named: none, random: () => 0 }).t;

test("a rule is written only with an end time at most an hour ahead, a known shape, and internal accounts unless it says widened", () => {
  expect(
    [
      [base],
      [{ ...base, expires_at: at(61) }],
      [{ ...base, expires_at: at(-1) }],
      [{ ...base, expires_at: "2026-12-06 12:10" }],
      [{ id: base.id, fault: base.fault, where: base.where, target: base.target, note_code: base.note_code }], // no end time at all
      [{ ...base, target: { accounts: ["acct_aaaaaaaaaaaaaaaaaaaaaaaaaa"], percentage: 100 } }],
      [{ ...base, target: { accounts: [], percentage: 100 } }],
      [{ ...base, target: { accounts: ["acct_aaaaaaaaaaaaaaaaaaaaaaaaaa"], percentage: 100 }, widened: true }],
      [{ ...base, target: { accounts: [], percentage: 1 }, widened: true }],
      [{ ...base, note_code: "because" }],
      [{ ...base, note: "free text" }],
      [{ ...base, where: { side: "client", site: "entity", stub: 1 } }],
      [{ ...base, fault: { t: "reply_lost" } }], // only a library-based object's call can lose a reply on purpose
      [{ ...base, fault: { t: "reply_lost" }, where: { side: "server", object: "FlagReplicaDO", message_kind: "accept", attempt: 1 } }],
      [{ ...base, where: { side: "server", object: "FlagReplicaDO" } }], // a stall at the object
      [{ ...base, where: { side: "server", site: "entity" } }],
      [{ ...base, fault: { t: "delay", ms: 60_000 } }],
      [{ ...base, target: { accounts: ["internal-chaos"], percentage: 12.345 } }],
      [base, base],
      Array.from({ length: 17 }, (_, index) => ({ ...base, id: `rule-${index}` })),
    ].map(written),
  ).toEqual([
    "ok",
    "`expires_at` is at most 60 m",
    "`expires_at` is in the futur",
    "`expires_at` is an ISO 8601 ",
    "rule malformed",
    "every account in `target.acc",
    "every account in `target.acc",
    "ok",
    "ok",
    "rule malformed",
    "unknown field",
    "unknown field",
    "`unsupported` and `reply_los",
    "ok",
    "a stall is the caller's faul",
    "a fault at the object (`side",
    "a delay is from 1 to 10000 m",
    "`target.percentage` is a num",
    "rule id repeated",
    "too many rules",
  ]);
});

test("a rule injects until it expires and never after, only into the calls it names, only for the requests it is aimed at", () => {
  const rules = rulesOf([{ ...base, where: { side: "client", site: "entity", attempt: 1 }, target: { accounts: ["internal-chaos"], namespaces: ["main"], percentage: 100 } }]);
  const mine = context("internal-chaos", some("main"), some("one"));
  expect(
    [
      { rules, now: NOW, context: mine, call: ENTITY },
      { rules, now: NOW + 10 * 60_000 - 1, context: mine, call: ENTITY },
      { rules, now: NOW + 10 * 60_000, context: mine, call: ENTITY }, // the moment it expires
      { rules, now: NOW, context: mine, call: { ...ENTITY, attempt: 2 } }, // the hedge is not the first send
      { rules, now: NOW, context: mine, call: { ...ENTITY, site: "config" } },
      { rules, now: NOW, context: mine, call: { ...ENTITY, side: "server" as const } },
      { rules, now: NOW, context: context("internal-chaos", some("other"), some("one")), call: ENTITY },
      { rules, now: NOW, context: context("internal-chaos"), call: ENTITY }, // a request about no namespace
      { rules, now: NOW, context: context("acct_aaaaaaaaaaaaaaaaaaaaaaaaaa", some("main"), some("one")), call: ENTITY },
      { rules, now: NOW, context: none, call: ENTITY }, // a call made for no request
    ].map(decided),
  ).toEqual(["some", "some", "none", "none", "none", "none", "none", "none", "none", "none"]);
  // a stored rule whose end time cannot be read is never in force, and is dropped by the next write
  const endless = { ...base, expires_at: "never" };
  expect([decided({ rules: C.rulesIn([endless]), now: NOW, context: context("internal-chaos"), call: ENTITY }), C.pruned({ faults: [endless, base, { ...base, expires_at: at(-1) }, "not a rule"], now: NOW })]).toEqual(["none", [base]]);
});

test("a rule that names nobody takes `widened`, and is the only kind aimed at a call made for no request", () => {
  const everyone = rulesOf([{ ...base, where: { side: "client", object: "FlagReplicaDO", message_kind: "read" }, target: { accounts: [], percentage: 100 }, widened: true }]);
  const read: C.Call = { side: "client", site: "flags.replica.1", object: "FlagReplicaDO", message_kind: "read", attempt: 1 };
  expect([decided({ rules: everyone, now: NOW, context: none, call: read }), decided({ rules: everyone, now: NOW, context: context("acct_aaaaaaaaaaaaaaaaaaaaaaaaaa"), call: read }), decided({ rules: everyone, now: NOW, context: none, call: { ...read, message_kind: "store" } })]).toEqual(["some", "some", "none"]);
});

test("a percentage draws the same units for as long as the rule stands, every attempt alike; a per-attempt rule draws each attempt again", () => {
  const [half] = rulesOf([{ ...base, id: "half", target: { accounts: ["internal-chaos"], percentage: 50 } }]);
  const issues = Array.from({ length: 2_000 }, (_, index) => context("internal-chaos", some("main"), some(`issue-${index}`)));
  const drawn = (rule: C.FaultRule): readonly boolean[] => issues.map((about) => C.armedFor({ rules: [rule], now: NOW, context: about }).length === 1);
  const first = drawn(half as C.FaultRule);
  const share = first.filter((hit) => hit).length / issues.length;
  expect([share > 0.45 && share < 0.55, drawn(half as C.FaultRule)]).toEqual([true, first]);
  // the same unit, asked about its first send and its retry: one decision
  const one = C.armedFor({ rules: [half as C.FaultRule], now: NOW, context: issues[first.indexOf(true)] as Option<F.Context> });
  expect([1, 2].map((attempt) => C.faultFor({ armed: one, call: { ...ENTITY, attempt }, random: () => 0.99 }).t)).toEqual(["some", "some"]);
  // per attempt: armed for every unit aimed at, and each attempt is its own draw
  const [each] = rulesOf([{ ...base, id: "each", target: { accounts: ["internal-chaos"], percentage: 50, per_attempt: true } }]);
  const armed = C.armedFor({ rules: [each as C.FaultRule], now: NOW, context: issues[0] as Option<F.Context> });
  expect([armed.map((a) => a.chance), [0.49, 0.5].map((random) => C.faultFor({ armed, call: ENTITY, random: () => random }).t)]).toEqual([[50], ["some", "none"]]);
});

test("a rule named by a request applies whatever its target says, until it expires; an armed rule survives the trip in an RPC argument", () => {
  const rules = rulesOf([{ ...base, id: "by-name", target: { accounts: ["internal-chaos"], percentage: 0 } }]);
  const asked = { rules, context: context("internal-other"), call: ENTITY, random: (): number => 0 };
  expect([C.decideFault({ ...asked, now: NOW, named: none }).t, C.decideFault({ ...asked, now: NOW, named: some("by-name") }), C.decideFault({ ...asked, now: NOW, named: some("no-such-rule") }).t, C.decideFault({ ...asked, now: NOW + 11 * 60_000, named: some("by-name") }).t]).toEqual([
    "none",
    some({ rule: "by-name", fault: { t: "stall" } }),
    "none",
    "none",
  ]);
  const armed = C.armedByName({ rules, now: NOW, id: "by-name" });
  expect([C.armedIn({ title: "x", faults: structuredClone(armed.map(C.armedJson)) }), C.armedIn({ title: "x" }), C.armedIn({ faults: [{ rule: "x", fault: { t: "explode" } }] })]).toEqual([armed, [], []]);
});

test("an end time is read as the platform's own clock reads it, and a time that does not exist is not one", () => {
  const times = ["2026-12-06T12:00:00Z", "2026-12-06T12:00:00.123Z", "2026-12-06T12:00:00.123456789Z", "2028-02-29T23:59:59+05:30", "1999-12-31T00:00:00-08:00", "2400-03-01T00:00:00Z", "1970-01-01T00:00:00Z"];
  expect(times.map(C.instantOf)).toEqual(times.map((text) => some(Date.parse(text))));
  expect(["2026-02-29T00:00:00Z", "2026-13-01T00:00:00Z", "2026-12-06T24:00:00Z", "2026-12-06T12:00:00", "2026-12-06", "soon"].map((text) => C.instantOf(text).t)).toEqual(["none", "none", "none", "none", "none", "none"]);
});

test("a ruleset from before it had fault rules decodes with none, and the rules count towards its size", () => {
  expect(F.rulesetOf({ version: 3, change_id: "c", flags: {} })).toEqual(some({ version: 3, change_id: "c", flags: {}, faults: [] }));
  const big = { version: 1, change_id: "c", flags: {}, faults: [base, "x".repeat(F.FLAG_LIMITS.ruleset_bytes)] };
  expect([F.fits({ t: "store", ruleset: { ...big, faults: [base] } }), F.fits({ t: "store", ruleset: big })]).toEqual([true, false]);
});
