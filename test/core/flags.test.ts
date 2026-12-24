// Feature flags, the pure part (src/core/flags.ts): how a flag is decided, what an operator may write, and
// the rule by which three replicas settle on one ruleset.
import { expect, test } from "vitest";
import * as F from "../../src/core/flags.ts";
import { none, option, some, somes } from "../../src/core/option.ts";
import type { Option } from "../../src/core/option.ts";

const ruleset = (flags: F.Ruleset["flags"]): Option<F.Ruleset> => some({ version: 1, change_id: "c", flags, faults: [] });
const overrides = (override: Partial<F.Override>): Option<F.Overrides> => some({ version: 1, flags: { index_await_put: { account: none, namespaces: {}, issues: {}, ...override } } });
const context: F.Context = { account_id: "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa", namespace: some("main"), issue_key: some("one") };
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
  expect(decided({ ruleset: off, overrides: none, context: { account_id: "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa", namespace: some("main"), issue_key: none } })).toBe(true);
  expect(decided({ ruleset: off, overrides: overrides({ account: some(false) }), context: { account_id: "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa", namespace: none, issue_key: none } })).toBe(false);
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
  { version: 1, change_id: "writer-a", flags: { index_await_put: { percentage: 10, salt: "" } }, faults: [] },
  { version: 1, change_id: "writer-b", flags: { index_await_put: { percentage: 90, salt: "" } }, faults: [] },
  { version: 2, change_id: "later", flags: {}, faults: [] },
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

// ---- the agreement on one version --------------------------------------------------------------------
// Every interleaving of two writers that both read version 0 and both try to write version 1, over three replicas.
// A writer's message to a replica is either answered or the writer hears nothing, and then the message
// arrived all the same, or never did, or (an accept) may still arrive at any later time, any number of times.
// A writer that stops is one whose remaining messages all go unanswered. A ruleset that two replicas accepted
// for some writer may be stored at any replica at any later time: that covers the writer's own stores, lost
// or late or repeated, and every read repair.
// `choose` is how a writer holding promises picks what to propose: F.proposalFor in the real writer.
type Phase = "prepare" | "accept" | "done";
type Sent = Readonly<{ replica: number; message: F.ReplicaMessage }>;
type Writer = Readonly<{ ballot: F.Ballot; mine: F.Ruleset; phase: Phase; next: number; grants: number; reported: readonly F.Accepted[]; proposed: F.Ruleset }>;
type World = Readonly<{ replicas: readonly F.Replica[]; writers: readonly Writer[]; astray: readonly Sent[]; agreed: readonly F.Ruleset[] }>;
type Choose = (mine: F.Ruleset, reported: readonly F.Accepted[]) => F.Ruleset;
const writerOf = (round: number, writer: string): Writer => {
  const mine: F.Ruleset = { version: 1, change_id: writer, flags: {}, faults: [] };
  return { ballot: { round, writer }, mine, phase: "prepare", next: 0, grants: 0, reported: [], proposed: mine };
};
const messageOf = (w: Writer): F.ReplicaMessage => (w.phase === "prepare" ? { t: "prepare", version: 1, ballot: w.ballot } : { t: "accept", ballot: w.ballot, ruleset: w.proposed });
const deliver = (world: World, sent: Sent): Readonly<{ world: World; step: F.ReplicaStep }> => {
  const step = F.replicaStep({ state: world.replicas[sent.replica] as F.Replica, message: sent.message });
  return { world: { ...world, replicas: world.replicas.map((r, i) => (i === sent.replica ? step.state : r)) }, step };
};
// The writer after its message to one replica: with the reply, or with none. After the third, the next phase.
const advanced = (w: Writer, reply: readonly F.ReplicaStep[], choose: Choose): Readonly<{ writer: Writer; agreed: readonly F.Ruleset[] }> => {
  const grants = w.grants + reply.filter((r) => r.reply.granted).length;
  const reported = [...w.reported, ...(w.phase === "prepare" ? reply.filter((r) => r.reply.granted).flatMap((r) => (r.reply.accepted.t === "some" ? [r.reply.accepted.value] : [])) : [])];
  const going: Writer = { ...w, next: w.next + 1, grants, reported };
  const moved: Writer = going.next < 3 ? going : going.phase === "prepare" && grants >= 2 ? { ...going, phase: "accept", next: 0, grants: 0, proposed: choose(w.mine, reported) } : { ...going, phase: "done" };
  return { writer: moved, agreed: going.next === 3 && w.phase === "accept" && grants >= 2 ? [w.proposed] : [] };
};
const events = (world: World, choose: Choose): readonly World[] => {
  const replace = (base: World, index: number, to: Readonly<{ writer: Writer; agreed: readonly F.Ruleset[] }>): World => ({
    ...base,
    writers: base.writers.map((w, i) => (i === index ? to.writer : w)),
    agreed: [...base.agreed, ...to.agreed.filter((a) => !base.agreed.some((b) => b.change_id === a.change_id))].toSorted((a, b) => (a.change_id < b.change_id ? -1 : 1)),
  });
  const sending = world.writers.map((w, index) => ({ w, index })).filter(({ w }) => w.phase !== "done");
  const sends = sending.flatMap(({ w, index }) => {
    const sent: Sent = { replica: w.next, message: messageOf(w) };
    const answered = deliver(world, sent);
    const astray: World = sent.message.t === "accept" ? { ...world, astray: [...world.astray.filter((other) => other.replica !== sent.replica || JSON.stringify(other) !== JSON.stringify(sent)), sent].toSorted((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)) } : world;
    return [replace(answered.world, index, advanced(w, [answered.step], choose)), replace(answered.world, index, advanced(w, [], choose)), replace(astray, index, advanced(w, [], choose))];
  });
  const late = world.astray.map((sent) => deliver(world, sent).world);
  const stores = world.agreed.flatMap((agreed) => [0, 1, 2].map((replica) => deliver(world, { replica, message: { t: "store", ruleset: agreed } }).world));
  return [...sends, ...late, ...stores];
};
// How many distinct rulesets are, anywhere, version 1: held by a replica, or agreed on by two for some writer.
const versionOnes = (world: World): number => new Set([...world.replicas.filter((r) => r.held.version === 1).map((r) => r.held.change_id), ...world.agreed.map((a) => a.change_id)]).size;
const explore = (writers: readonly Writer[], choose: Choose): Readonly<{ states: number; split: boolean }> => {
  const seen = new Set<string>();
  const stack: World[] = [{ replicas: [F.NEW_REPLICA, F.NEW_REPLICA, F.NEW_REPLICA], writers, astray: [], agreed: [] }];
  const found = { split: false };
  while (stack.length > 0 && !found.split) {
    somes([option(stack.pop())])
      .map((world) => ({ world, key: JSON.stringify(world) }))
      .filter(({ key }) => !seen.has(key))
      .forEach(({ world, key }) => {
        seen.add(key);
        found.split = versionOnes(world) > 1;
        events(world, choose).forEach((next) => stack.push(next));
      });
  }
  return { states: seen.size, split: found.split };
};

test("the agreement: whatever is lost, late, repeated or interleaved, only one ruleset is ever version n + 1", () => {
  // two writers that saw the same round: the ballot of "b" outranks that of "a"
  const safe = explore([writerOf(1, "a"), writerOf(1, "b")], F.proposalFor);
  expect([safe.split, safe.states > 10_000]).toEqual([false, true]);
  // the control: a writer that proposes its own ruleset whatever the promising replicas report splits version 1
  expect(explore([writerOf(1, "a"), writerOf(2, "b")], (mine) => mine).split).toBe(true);
  // a replica takes no part in an agreement about a version that is not the one after the one it holds
  const behind = F.replicaStep({ state: F.NEW_REPLICA, message: { t: "prepare", version: 2, ballot: { round: 1, writer: "a" } } });
  const ahead = F.replicaStep({ state: { held: { version: 1, change_id: "a", flags: {}, faults: [] }, proposal: F.NEW_REPLICA.proposal }, message: { t: "accept", ballot: { round: 9, writer: "z" }, ruleset: { version: 1, change_id: "z", flags: {}, faults: [] } } });
  expect([behind.reply.granted, ahead.reply.granted, ahead.state.held.change_id]).toEqual([false, false, "a"]);
});

test("a conditional write applies on the version it read, replays as itself, and is stale otherwise", () => {
  expect(F.precondition({ if_version: 3, held_version: 3, same: false })).toBe("apply");
  expect(F.precondition({ if_version: 3, held_version: 4, same: true })).toBe("replay");
  expect([F.precondition({ if_version: 3, held_version: 4, same: false }), F.precondition({ if_version: 2, held_version: 4, same: true }), F.precondition({ if_version: 5, held_version: 4, same: true })]).toEqual(["stale", "stale", "stale"]);
});
