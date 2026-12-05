import { LIMITS } from "../../src/core/pool.ts";
import type { Scenario } from "./world.ts";

const roomy = { ...LIMITS, max_shards: 4 };

// One issue, every fault: lost calls, lost answers, a crash, a retried create, a rival create.
export const sync: Scenario = {
  name: "sync",
  clients: [
    [
      { t: "create", id: "a", token: "t1" },
      { t: "create", id: "a", token: "t1" },
      { t: "retitle", id: "a", title: "x" },
    ],
    [{ t: "create", id: "a", token: "t2" }],
  ],
  limits: roomy,
  budget: { lose: 2, crash: 1, lists: 1 },
  op_views: ["default"],
  list_views: ["default"],
  prelude: "fresh",
  max_states: 2_000_000,
};

// Two issues on a pool that grows from two shards to four, with a lost call. Rule 9 is checked in every state.
export const growth: Scenario = {
  name: "growth",
  clients: [
    [
      { t: "create", id: "a", token: "t1" },
      { t: "create", id: "b", token: "t2" },
    ],
  ],
  limits: { ...roomy, byte_cap: 2, growth_fraction: 0.5 },
  budget: { lose: 1, crash: 0, lists: 0 },
  op_views: ["current"],
  list_views: ["default"],
  prelude: "fresh",
  max_states: 2_000_000,
};

// A pool that already grew: a row lands in a new shard while a lister still holds the two-shard record.
export const echo: Scenario = {
  name: "echo",
  clients: [[{ t: "create", id: "a", token: "t1" }]],
  limits: roomy,
  budget: { lose: 1, crash: 0, lists: 2 },
  op_views: ["current"],
  list_views: ["default"],
  prelude: "grown",
  max_states: 2_000_000,
};

export const scenarios: Readonly<Record<string, Scenario>> = { sync, growth, echo };
