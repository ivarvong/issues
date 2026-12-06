// Feature flags, the pure part (src/core/flags.ts): how a flag is decided, what an operator may write, and
// the rule by which three replicas settle on one ruleset.
import { expect, test } from "vitest";
import * as F from "../../src/core/flags.ts";
import { none, some } from "../../src/core/option.ts";
import type { Option } from "../../src/core/option.ts";

const ruleset = (flags: F.Ruleset["flags"]): Option<F.Ruleset> => some({ version: 1, change_id: "c", flags });
const overrides = (override: Partial<F.Override>): Option<F.Overrides> => some({ version: 1, flags: { index_await_put: { account: none, namespaces: {}, issues: {}, ...override } } });
const context: F.Context = { account: "acme", namespace: some("main"), issue_key: some("one") };
const decided = (given: Readonly<{ ruleset: Option<F.Ruleset>; overrides: Option<F.Overrides>; context: F.Context }>): boolean => F.decide({ flag: "index_await_put", ...given });
const off = ruleset({ index_await_put: { percentage: 0, salt: "" } });
const on = ruleset({ index_await_put: { percentage: 100, salt: "" } });

test("the registry lists every flag, and every flag has a decision", () => {
  expect([...F.FLAG_NAMES].toSorted()).toEqual(Object.keys(F.REGISTRY).toSorted());
  expect(Object.keys(F.DEFAULT_DECISIONS).toSorted()).toEqual(Object.keys(F.REGISTRY).toSorted());
  expect(F.decideAll({ ruleset: none, overrides: none, context })).toEqual(F.DEFAULT_DECISIONS);
});

test("most specific wins: the issue, then the namespace, then the account, then the percentage, then the default", () => {
  const all = overrides({ account: some(false), namespaces: { main: true }, issues: { "main/one": false } });
  expect(decided({ ruleset: on, overrides: all, context })).toBe(false); // the issue
  expect(decided({ ruleset: on, overrides: all, context: { ...context, issue_key: some("two") } })).toBe(true); // the namespace
  expect(decided({ ruleset: on, overrides: all, context: { ...context, namespace: some("other"), issue_key: some("one") } })).toBe(false); // the account
  expect(decided({ ruleset: off, overrides: overrides({}), context })).toBe(false); // the percentage
  expect(decided({ ruleset: ruleset({}), overrides: overrides({}), context })).toBe(true); // the default
});

test("a missing record, or a request that lacks the flag's unit, only removes steps", () => {
  expect(decided({ ruleset: off, overrides: none, context })).toBe(false);
  expect(decided({ ruleset: none, overrides: overrides({ account: some(false) }), context })).toBe(false);
  expect(decided({ ruleset: none, overrides: none, context })).toBe(true);
  // index_await_put rolls out by issue: a request about no issue skips the percentage, not the overrides
  expect(decided({ ruleset: off, overrides: none, context: { account: "acme", namespace: some("main"), issue_key: none } })).toBe(true);
  expect(decided({ ruleset: off, overrides: overrides({ account: some(false) }), context: { account: "acme", namespace: none, issue_key: none } })).toBe(false);
  // a stored record may name flags this code does not know, and hold a percentage out of range
  expect(decided({ ruleset: ruleset({ gone: { percentage: 0, salt: "" }, index_await_put: { percentage: 250, salt: "" } }), overrides: none, context })).toBe(true);
});

test("raising a percentage only ever adds units, and the share is about the percentage", () => {
  const units = [...Array(5000).keys()].map((n) => `acme/main/issue-${n}`);
  const steps = [0, 0.01, 1, 12.5, 50, 50.01, 99.99, 100];
  const members = steps.map((percentage) => new Set(units.filter((unit_value) => F.inRollout({ flag: "index_await_put", rule: { percentage, salt: "s1" }, unit_value }))));
  members.slice(1).forEach((wider, i) => expect([...(members[i] as Set<string>)].every((unit) => wider.has(unit))).toBe(true));
  expect([(members[0] as Set<string>).size, (members[members.length - 1] as Set<string>).size]).toEqual([0, units.length]);
  expect(Math.abs((members[4] as Set<string>).size / units.length - 0.5)).toBeLessThan(0.05);
  // another salt draws another set
  const other = new Set(units.filter((unit_value) => F.inRollout({ flag: "index_await_put", rule: { percentage: 50, salt: "s2" }, unit_value })));
  expect([...(members[4] as Set<string>)].filter((unit) => !other.has(unit)).length).toBeGreaterThan(units.length / 10);
});

test("an operator's document: registry names only, a percentage of at most two decimals, exact lower-case names, bounded", () => {
  expect(F.rulesFrom({ index_await_put: { percentage: 12.25 } })).toEqual({ t: "ok", value: { index_await_put: { percentage: 12.25, salt: "" } } });
  const refusals = [{ nope: { percentage: 1 } }, { index_await_put: { percentage: 100.5 } }, { index_await_put: { percentage: 1.234 } }, { index_await_put: { percentage: 1, extra: 1 } }, { index_await_put: { percentage: 1, salt: "a b" } }, [], "x"].map(F.rulesFrom);
  expect(refusals.map((r) => (r.t === "err" ? r.error.reason : "accepted"))).toEqual(["unknown flag", "percentage out of range", "percentage out of range", "unknown field", "salt malformed", "flags is not an object", "flags is not an object"]);
  expect(refusals.map((r) => r.t === "err" && r.error.message.includes("nope"))[0]).toBe(true);
  expect(F.overridesFrom({ index_await_put: { account: false, issues: { "main/one": true } } }).t).toBe("ok");
  const many = Object.fromEntries([...Array(101).keys()].map((n) => [`main/k${n}`, true]));
  const wide = Object.fromEntries([...Array(400).keys()].map((n) => [`${"n".repeat(60)}${n}`, true]));
  const refused = [{ index_await_put: { issues: { "Main/one": true } } }, { index_await_put: { namespaces: { "a/b": true } } }, { index_await_put: { issues: many } }, { index_await_put: { namespaces: wide } }, { index_await_put: { account: "yes" } }].map(F.overridesFrom);
  expect(refused.map((r) => (r.t === "err" ? r.error.reason : "accepted"))).toEqual(["issues name malformed", "namespaces name malformed", "too many issues", "too large", "account malformed"]);
});

// ---- the replicas ------------------------------------------------------------------------------------
// Three replicas, two writers that both read version 0 and both write version 1, and a later version 2.
// Every store may be lost, repeated or arrive in any order. Checked over many random deliveries:
//   - a replica never goes back: what it holds only ever grows by (version, change_id);
//   - a replica holds exactly the greatest ruleset it was ever handed, whatever the order and the repeats;
//   - after one round of read repair (the greatest held anywhere is sent to all), all three hold the same.
const mulberry32 = (seed: number): (() => number) => {
  const state = { a: seed >>> 0 };
  return () => {
    state.a = (state.a + 0x6d2b79f5) >>> 0;
    const t = Math.imul(state.a ^ (state.a >>> 15), state.a | 1);
    const u = t ^ (t + Math.imul(t ^ (t >>> 7), t | 61));
    return ((u ^ (u >>> 14)) >>> 0) / 4_294_967_296;
  };
};
const OFFERS: readonly F.Ruleset[] = [
  { version: 1, change_id: "writer-a", flags: { index_await_put: { percentage: 10, salt: "" } } },
  { version: 1, change_id: "writer-b", flags: { index_await_put: { percentage: 90, salt: "" } } },
  { version: 2, change_id: "later", flags: {} },
];

test("replicas converge: lost, repeated and reordered stores from two concurrent writers leave one ruleset", () => {
  const outcomes = [...Array(3000).keys()].map((run) => {
    const random = mulberry32(run + 1);
    // each of the 9 stores is delivered 0, 1 or 2 times, in a random order
    const sent = [0, 1, 2].flatMap((replica) => OFFERS.flatMap((offer) => [...Array(Math.floor(random() * 3)).keys()].map(() => ({ replica, offer, at: random() }))));
    const delivered = sent.toSorted((a, b) => a.at - b.at);
    const walk = delivered.reduce<Readonly<{ held: readonly F.Ruleset[]; went_back: boolean }>>(
      (state, { replica, offer }) => {
        const before = state.held[replica] as F.Ruleset;
        const after = F.storeStep(before, offer);
        return { held: state.held.map((h, i) => (i === replica ? after : h)), went_back: state.went_back || F.newer(before, after) };
      },
      { held: [F.EMPTY_RULESET, F.EMPTY_RULESET, F.EMPTY_RULESET], went_back: false },
    );
    const expected = [0, 1, 2].map((replica) => F.newest([F.EMPTY_RULESET, ...delivered.filter((d) => d.replica === replica).map((d) => d.offer)]));
    const greatest = F.newest(walk.held);
    const repaired = walk.held.map((held) => (greatest.t === "some" ? F.storeStep(held, greatest.value) : held));
    return { went_back: walk.went_back, exact: JSON.stringify(walk.held.map(some)) === JSON.stringify(expected), agreed: new Set(repaired.map((r) => `${r.version}/${r.change_id}`)).size === 1 };
  });
  expect(outcomes.filter((o) => o.went_back || !o.exact || !o.agreed)).toEqual([]);
  // two writers of the same version: every replica that saw both keeps the same one
  expect(F.storeStep(F.storeStep(F.EMPTY_RULESET, OFFERS[0] as F.Ruleset), OFFERS[1] as F.Ruleset)).toEqual(F.storeStep(F.storeStep(F.EMPTY_RULESET, OFFERS[1] as F.Ruleset), OFFERS[0] as F.Ruleset));
});

test("a conditional write applies on the version it read, replays as itself, and is stale otherwise", () => {
  expect(F.precondition({ if_version: 3, held_version: 3, same: false })).toBe("apply");
  expect(F.precondition({ if_version: 3, held_version: 4, same: true })).toBe("replay");
  expect([F.precondition({ if_version: 3, held_version: 4, same: false }), F.precondition({ if_version: 2, held_version: 4, same: true }), F.precondition({ if_version: 5, held_version: 4, same: true })]).toEqual(["stale", "stale", "stale"]);
});
