// The checker has teeth: break one rule in the core and at least one invariant must fail.
import { expect, test } from "vitest";
import * as E from "../../src/core/entity.ts";
import { map, none } from "../../src/core/option.ts";
import { explore } from "./explore.ts";
import { echo, growth, sync } from "./scenarios.ts";
import type { Core, Scenario } from "./world.ts";
import { realCore } from "./world.ts";

type Mutation = Readonly<{ rule: string; scenario: Scenario; core: Core; fails: RegExp }>;

const mutations: readonly Mutation[] = [
  {
    rule: "entity first, index second (rule 6): the entity calls a shard without committing",
    scenario: sync,
    core: {
      ...realCore,
      entityStep: (s, m, env) => {
        const st = E.step(s, m, env);
        return { ...st, effects: st.effects.filter((e) => e.t !== "store") };
      },
    },
    fails: /state not stored/,
  },
  {
    rule: "uniqueness (rule 4): a create with another token is answered as if it were the creator's",
    scenario: sync,
    core: {
      ...realCore,
      entityStep: (s, m, env) =>
        E.step(
          s,
          m.t === "create" && s.entity.t === "live"
            ? { ...m, identity: { ...m.identity, create_token: s.entity.identity.create_token } }
            : m,
          env,
        ),
    },
    fails: /answered wrongly/,
  },
  {
    rule: "write-ahead placement: the entity forgets a shard it sent a row to when the answer is lost",
    scenario: sync,
    core: {
      ...realCore,
      entityStep: (s, m, env) => {
        const st = E.step(s, m, env);
        const l = st.state.entity;
        const forgot: E.Entity =
          l.t === "live" ? { ...l, sync: { ...l.sync, placement: E.placement(E.homeOf(l.sync.placement), none) } } : l;
        return m.t === "shard_reply" && m.result === "error" && s.activity.t === "put_stray" && forgot.t === "live"
          ? { ...st, state: { ...st.state, entity: forgot }, effects: [...st.effects, { t: "store", live: forgot }] }
          : st;
      },
    },
    fails: /single home/,
  },
  {
    rule: "counts move with rows: the shard drops its count updates",
    scenario: sync,
    core: {
      ...realCore,
      put: (...args) => {
        const st = realCore.put(...args);
        return { ...st, effects: st.effects.filter((e) => e.t !== "count") };
      },
    },
    fails: /counts/,
  },
  {
    rule: "listable before writable (rule 9): a new shard opens for writes in one step",
    scenario: growth,
    core: {
      ...realCore,
      poolStep: (...args) => {
        const st = realCore.poolStep(...args);
        return st.record.growth.t === "announcing"
          ? {
              record: { ...st.record, writable: st.record.listable },
              effects: st.effects.map((e) => (e.t === "set_pool" ? { ...e, writable: true } : e)),
            }
          : st;
      },
    },
    fails: /growth/,
  },
  {
    rule: "version echo: the lister ignores a shard that reports a newer pool",
    scenario: echo,
    core: {
      ...realCore,
      listStep: (s, m) =>
        realCore.listStep(s, m.t === "read" ? { ...m, result: map(m.result, (r) => ({ ...r, pool_version: 0 })) } : m),
    },
    fails: /list omitted acknowledged/,
  },
];

test.each(mutations)("breaking $rule is caught", ({ scenario, core, fails }) => {
  const report = explore(scenario, core);
  expect(report.violation.t).toBe("some");
  expect(JSON.stringify(report.violation)).toMatch(fails);
});
