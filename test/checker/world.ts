// The interleaving checker's world: real core transitions, a modelled network, and every ordering of
// delivery, acknowledgment, timeout and crash that the budget allows.
//
// Assumptions the model makes (each is a property the shells must provide):
//   A1  A call is delivered at most once after its caller stopped waiting for it: when a caller times out
//       or crashes, an undelivered call is lost, not delayed past the caller's later calls.
//   A2  An object's store effects of one step commit atomically, before its calls leave.
//   A3  A crash loses volatile state only.

import * as E from "../../src/core/entity.ts";
import * as M from "../../src/core/merge.ts";
import type { Option } from "../../src/core/option.ts";
import { getOr, head, is, lookup, match, none, some } from "../../src/core/option.ts";
import * as P from "../../src/core/pool.ts";
import { selectTop } from "../../src/core/query.ts";
import * as S from "../../src/core/shard.ts";
import type { Row } from "../../src/core/types.ts";

export type Core = Readonly<{
  entityStep: typeof E.step;
  put: typeof S.put;
  remove: typeof S.remove;
  setPool: typeof S.setPool;
  poolStep: typeof P.poolStep;
  listStep: typeof M.listStep;
}>;

export const realCore: Core = {
  entityStep: E.step,
  put: S.put,
  remove: S.remove,
  setPool: S.setPool,
  poolStep: P.poolStep,
  listStep: M.listStep,
};

export type Op =
  | Readonly<{ t: "create"; id: string; token: string }>
  | Readonly<{ t: "retitle"; id: string; title: string }>
  | Readonly<{ t: "rebody"; id: string }>
  | Readonly<{ t: "comment"; id: string }>;

export type View = "default" | "current";

export type Scenario = Readonly<{
  name: string;
  clients: readonly (readonly Op[])[];
  limits: P.Limits;
  budget: Budget;
  op_views: readonly View[]; // which pool records a gateway may be holding when it places a write
  list_views: readonly View[]; // which pool records a lister may start from
  prelude: "fresh" | "grown"; // start on the default pool, or after one completed growth to four shards
  max_states: number;
}>;

type Budget = Readonly<{ lose: number; crash: number; lists: number }>;

type Cell = Readonly<{ state: E.State; durable: E.Entity }>;
type ShardModel = Readonly<{ shard: S.Shard; rows: Readonly<Record<string, Row>>; counts: M.Counts }>;

type Wire =
  | Readonly<{ t: "put"; from: string; shard: string; row: Row }>
  | Readonly<{ t: "remove"; from: string; shard: string; id: string; revision: number }>
  | Readonly<{ t: "reply"; to: string; op: "put" | "remove"; shard: string; revision: number; result: E.ShardResult }>
  | Readonly<{ t: "set_pool"; shard: string; pool_version: number; writable: boolean }>
  | Readonly<{ t: "config"; msg: P.ConfigMsg }>;

type ListRun = Readonly<{
  state: M.ListState;
  pending: readonly M.ListEffect[];
  expect: Readonly<Record<string, number>>; // id -> revision acknowledged when the list began
  exempt: readonly string[]; // ids whose row was removed from a shard while the list ran (re-home)
}>;

export type World = Readonly<{
  entities: Readonly<Record<string, Cell>>;
  shards: Readonly<Record<string, ShardModel>>;
  config: P.PoolRecord;
  published: readonly P.PoolRecord[]; // every record version a gateway or lister may still be holding
  wire: readonly Wire[];
  lists: readonly ListRun[];
  clients: readonly (readonly Op[])[];
  budget: Budget;
  clock: number;
  violations: readonly string[];
}>;

export const POOL = "idx:acme/main";
const ALL_SHARDS = [0, 1, 2, 3].map((n) => `${POOL}#${n}`);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const freshWorld = (sc: Scenario): World => ({
  entities: {},
  shards: Object.fromEntries(ALL_SHARDS.map((name, n) => [name, { shard: S.initial(n), rows: {}, counts: {} }])),
  config: P.defaultRecord(POOL),
  published: [P.defaultRecord(POOL)],
  wire: [],
  lists: [],
  clients: sc.clients,
  budget: sc.budget,
  clock: 1,
  violations: [],
});

const cellOf = (w: World, id: string): Cell =>
  getOr(lookup(w.entities, id), { state: E.recover(E.absent), durable: E.absent });
const shardOf = (w: World, name: string): ShardModel =>
  getOr(lookup(w.shards, name), { shard: S.initial(9), rows: {}, counts: {} });
// Records are kept in key order so equal worlds serialize equally, whatever order they were built in.
const sorted = <V>(r: Readonly<Record<string, V>>): Readonly<Record<string, V>> =>
  Object.fromEntries(Object.entries(r).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const without = <T>(xs: readonly T[], i: number): readonly T[] => xs.filter((_, j) => j !== i);
const flag = (w: World, bad: boolean, message: string): World =>
  bad ? { ...w, violations: [...w.violations, message] } : w;

// ---- entities ----------------------------------------------------------------------------------------

type Told = Readonly<{ world: World; reply: E.Reply }>;

const tell = (w: World, core: Core, id: string, msg: E.Msg): Told => {
  const cell = cellOf(w, id);
  const step = core.entityStep(cell.state, msg, { now: w.clock });
  const durable = step.effects.reduce<E.Entity>((d, e) => (e.t === "store" ? e.live : d), cell.durable);
  const firstCall = step.effects.findIndex((e) => e.t === "call_shard");
  const lastStore = step.effects.findLastIndex((e) => e.t === "store" || e.t === "store_identity");
  const calls: readonly Wire[] = step.effects.flatMap((e): readonly Wire[] =>
    e.t !== "call_shard"
      ? []
      : e.op === "put"
        ? [{ t: "put", from: id, shard: e.shard, row: e.row }]
        : [{ t: "remove", from: id, shard: e.shard, id: e.id, revision: e.revision }],
  );
  const next: World = {
    ...w,
    entities: sorted({ ...w.entities, [id]: { state: step.state, durable } }),
    wire: [...w.wire, ...calls],
  };
  const identityChanged =
    cell.durable.t === "live" && (durable.t !== "live" || !same(cell.durable.identity, durable.identity));
  return {
    world: [
      [identityChanged, `identity of ${id} changed`],
      [!same(step.state.entity, durable), `${id}: state not stored (entity first)`],
      [firstCall >= 0 && firstCall < lastStore, `${id}: shard called before commit`],
      [calls.length > 1, `${id}: more than one shard call in flight`],
    ].reduce<World>((acc, [bad, message]) => flag(acc, bad === true, String(message)), next),
    reply: step.reply,
  };
};

const candidates = (w: World, view: View): readonly string[] => {
  switch (view) {
    case "default":
      return P.defaultRecord(POOL).writable;
    case "current":
      return w.config.writable.slice(-2).toReversed();
  }
};

const msgOf = (w: World, op: Op, shards: readonly string[]): E.Msg => {
  const unchanged: E.IssueChange = { t: "issue", title: none, body: none, state: none, labels: none, assignee: none };
  switch (op.t) {
    case "create":
      return {
        t: "create",
        address_ok: true,
        identity: { acc: "acme", ns: "main", id: op.id, display: op.id.toUpperCase(), create_token: op.token, creator: "u" },
        data: { t: "issue", title: "t", body: "", state: "open", labels: [], assignee: none, comment_count: 0, next_comment_seq: 1 },
        shards,
      };
    case "retitle":
      return { t: "patch", op: `op${w.clock}`, if_revision: none, change: { ...unchanged, title: some(op.title) }, shards };
    case "rebody":
      return { t: "patch", op: `op${w.clock}`, if_revision: none, change: { ...unchanged, body: some(`b${w.clock}`) }, shards };
    case "comment":
      return { t: "comment_add", op: `op${w.clock}`, author: "u", body: "c", replay: none };
  }
};

// Uniqueness: a create answers with the stored entity for the same token, and conflicts for another.
const createdRight = (w: World, op: Op, reply: E.Reply): boolean => {
  const durable = cellOf(w, op.id).durable;
  const token = durable.t === "live" ? durable.identity.create_token : "";
  switch (reply.t) {
    case "entity":
      return op.t !== "create" || token === op.token;
    case "fail":
      return op.t !== "create" || (reply.outcome === "conflict" && token !== op.token && token !== "");
    case "none":
    case "comment":
    case "removed":
      return op.t !== "create";
  }
};

// ---- shards and config ---------------------------------------------------------------------------

const bumpCount = (counts: M.Counts, state: string, by: number): M.Counts => {
  const n = getOr(lookup(counts, state), 0) + by;
  const rest = Object.fromEntries(Object.entries(counts).filter(([k]) => k !== state));
  return sorted(n === 0 ? rest : { ...rest, [state]: n });
};

const applyShard = (m: ShardModel, shard: S.Shard, effects: readonly S.ShardEffect[]): ShardModel =>
  effects.reduce<ShardModel>(
    (acc, e) => {
      switch (e.t) {
        case "row_put":
          return { ...acc, rows: sorted({ ...acc.rows, [e.row.id]: e.row }) };
        case "row_del":
          return { ...acc, rows: Object.fromEntries(Object.entries(acc.rows).filter(([id]) => id !== e.id)) };
        case "count":
          return { ...acc, counts: bumpCount(acc.counts, e.state, e.by) };
        case "meta":
        case "label_add":
        case "label_del":
        case "ask_grow":
        case "ask_seal":
          return acc;
      }
    },
    { ...m, shard },
  );

const asks = (name: string, effects: readonly S.ShardEffect[]): readonly Wire[] =>
  effects.flatMap((e): readonly Wire[] => {
    switch (e.t) {
      case "ask_grow":
        return [{ t: "config", msg: { t: "grow", seen_version: e.seen_version } }];
      case "ask_seal":
        return [{ t: "config", msg: { t: "seal", shard: name } }];
      case "row_put":
      case "row_del":
      case "count":
      case "meta":
      case "label_add":
      case "label_del":
        return [];
    }
  });

// The control plane is not where the interesting races are: a message to AccountConfigDO is applied
// at once, and a setPool is acknowledged in the same event. What stays interleaved is WHICH shards
// have heard of a pool version, against every put, remove and read.
const configure = (w: World, core: Core, sc: Scenario, msg: P.ConfigMsg): World => {
  const st = core.poolStep(POOL, w.config, msg, sc.limits);
  return {
    ...w,
    config: st.record,
    published: st.record.version === w.config.version ? w.published : [...w.published, st.record],
    wire: [
      ...w.wire,
      ...st.effects.flatMap((e): readonly Wire[] =>
        e.t === "set_pool" ? [{ t: "set_pool", shard: e.shard, pool_version: e.pool_version, writable: e.writable }] : [],
      ),
    ],
  };
};

const settleConfig = (w: World, core: Core, sc: Scenario): World =>
  w.wire.reduce<World>(
    (acc, m) => (m.t === "config" ? configure(acc, core, sc, m.msg) : acc),
    { ...w, wire: w.wire.filter((m) => m.t !== "config") },
  );

const deliver = (w0: World, core: Core, sc: Scenario, i: number): World => {
  const w: World = { ...w0, wire: without(w0.wire, i) };
  const next = match(head(w0.wire.slice(i)), {
    none: () => w0,
    some: (msg): World => {
      switch (msg.t) {
        case "put": {
          const m = shardOf(w, msg.shard);
          const existing = lookup(m.rows, msg.row.id);
          const st = core.put(m.shard, existing, msg.row, { now: w.clock }, sc.limits);
          const after = applyShard(m, st.shard, st.effects);
          const went = match(existing, {
            some: (old) => getOr(lookup(after.rows, old.id), old).revision < old.revision,
            none: () => false,
          });
          return flag(
            {
              ...w,
              shards: { ...w.shards, [msg.shard]: after },
              wire: [
                ...w.wire,
                { t: "reply", to: msg.from, op: "put", shard: msg.shard, revision: msg.row.revision, result: st.reply.outcome },
                ...asks(msg.shard, st.effects),
              ],
            },
            went,
            `${msg.shard}: revision of ${msg.row.id} decreased`,
          );
        }
        case "remove": {
          const m = shardOf(w, msg.shard);
          const st = core.remove(m.shard, lookup(m.rows, msg.id), msg.revision);
          return {
            ...w,
            shards: { ...w.shards, [msg.shard]: applyShard(m, st.shard, st.effects) },
            lists: st.reply.outcome === "ok" ? w.lists.map((l) => ({ ...l, exempt: [...l.exempt, msg.id] })) : w.lists,
            wire: [
              ...w.wire,
              { t: "reply", to: msg.from, op: "remove", shard: msg.shard, revision: msg.revision, result: st.reply.outcome },
            ],
          };
        }
        case "reply":
          return tell(w, core, msg.to, {
            t: "shard_reply",
            op: msg.op,
            shard: msg.shard,
            revision: msg.revision,
            result: msg.result,
          }).world;
        case "set_pool": {
          const m = shardOf(w, msg.shard);
          const st = core.setPool(m.shard, { pool_version: msg.pool_version, writable: msg.writable }, sc.limits);
          return {
            ...w,
            shards: { ...w.shards, [msg.shard]: applyShard(m, st.shard, st.effects) },
            wire: [...w.wire, { t: "config", msg: { t: "ack", shard: msg.shard, version: msg.pool_version } }],
          };
        }
        case "config":
          return configure(w, core, sc, msg.msg);
      }
    },
  });
  return next.wire.some((m) => m.t === "config") ? settleConfig(next, core, sc) : next;
};

// ---- lists ---------------------------------------------------------------------------------------

const ALL: M.ListQ = { ...M.firstPage(50), filter: M.noFilter };

const acknowledged = (w: World): Readonly<Record<string, number>> =>
  Object.fromEntries(
    Object.entries(w.entities).flatMap(([id, c]) =>
      c.durable.t === "live" && c.durable.sync.indexed_revision > 0 ? [[id, c.durable.sync.indexed_revision] as const] : [],
    ),
  );

const answer = (w: World, e: M.ListEffect): M.ListMsg => {
  switch (e.t) {
    case "top": {
      const m = shardOf(w, e.shard);
      return {
        t: "read",
        shard: e.shard,
        result: some({
          rows: selectTop(Object.values(m.rows), e.q),
          version: m.shard.meta.version,
          pool_version: m.shard.meta.pool_version,
          counts: m.counts,
        }),
      };
    }
    case "summary": {
      const m = shardOf(w, e.shard);
      return {
        t: "read",
        shard: e.shard,
        result: some({ rows: [], version: m.shard.meta.version, pool_version: m.shard.meta.pool_version, counts: m.counts }),
      };
    }
    case "fetch_pool":
      return { t: "pool", record: w.config.version >= e.version ? some(w.config) : none };
  }
};

const missing = (run: ListRun, page: M.Page): readonly string[] =>
  Object.entries(run.expect)
    .filter(([id]) => !run.exempt.includes(id))
    .filter(([id, revision]) => !page.rows.some((r) => r.id === id && r.revision >= revision))
    .map(([id]) => id);

const advanceList = (w: World, core: Core, li: number, ei: number): World =>
  match(head(w.lists.slice(li)), {
    none: () => w,
    some: (run) =>
      match(head(run.pending.slice(ei)), {
        none: () => w,
        some: (effect): World => {
          const st = core.listStep(run.state, answer(w, effect));
          const next: ListRun = { ...run, state: st.state, pending: [...without(run.pending, ei), ...st.effects] };
          switch (st.reply.t) {
            case "pending":
              return { ...w, lists: w.lists.map((l, j) => (j === li ? next : l)) };
            case "failed":
              return { ...w, lists: without(w.lists, li) };
            case "page": {
              const lost = missing(run, st.reply.page);
              const ghosts = st.reply.page.rows.filter((r) => cellOf(w, r.id).durable.t !== "live");
              return flag(
                flag({ ...w, lists: without(w.lists, li) }, lost.length > 0, `list omitted acknowledged ${lost.join(",")}`),
                ghosts.length > 0,
                "list returned a row with no entity",
              );
            }
          }
        },
      }),
  });

const recordOf = (w: World, view: View): P.PoolRecord => {
  switch (view) {
    case "default":
      return P.defaultRecord(POOL);
    case "current":
      return w.config;
  }
};

// ---- events --------------------------------------------------------------------------------------

export type Event = Readonly<{ label: string; world: World }>;

const distinct = (views: readonly View[], of: (v: View) => unknown): readonly View[] =>
  views.filter((v, i) => !views.slice(0, i).some((u) => same(of(u), of(v))));

const spend = (w: World, what: keyof Budget): World => ({ ...w, budget: { ...w.budget, [what]: w.budget[what] - 1 } });

export const events = (w: World, core: Core, sc: Scenario): readonly Event[] => [
  // A client sends its next request.
  ...w.clients.flatMap((ops, c) =>
    match(head(ops), {
      none: (): readonly Event[] => [],
      some: (op) =>
        distinct(sc.op_views, (v) => candidates(w, v)).map((view): Event => {
          const told = tell(w, core, op.id, msgOf(w, op, candidates(w, view)));
          const next: World = {
            ...told.world,
            clients: told.world.clients.map((rest, j) => (j === c ? rest.slice(1) : rest)),
            clock: w.clock + 1,
          };
          return {
            label: `client${c} ${op.t} ${op.id} via ${view}`,
            world: flag(next, !createdRight(told.world, op, told.reply), `create of ${op.id} answered wrongly`),
          };
        }),
    }),
  ),
  // The network delivers a message.
  ...w.wire.map((m, i): Event => ({ label: `deliver ${m.t} ${JSON.stringify(m)}`, world: deliver(w, core, sc, i) })),
  // The network loses a call before delivery, or its answer after: the caller sees a timeout.
  ...w.wire.flatMap((m, i): readonly Event[] => {
    const lost = (to: string, op: "put" | "remove", shard: string, revision: number): World => ({
      ...spend(w, "lose"),
      wire: [...without(w.wire, i), { t: "reply", to, op, shard, revision, result: "error" }],
    });
    switch (m.t) {
      case "put":
        return w.budget.lose > 0 ? [{ label: `lose put to ${m.shard}`, world: lost(m.from, "put", m.shard, m.row.revision) }] : [];
      case "remove":
        return w.budget.lose > 0 ? [{ label: `lose remove to ${m.shard}`, world: lost(m.from, "remove", m.shard, m.revision) }] : [];
      case "reply":
        return w.budget.lose > 0 && m.result !== "error"
          ? [{ label: `lose reply from ${m.shard}`, world: lost(m.to, m.op, m.shard, m.revision) }]
          : [];
      case "set_pool":
      case "config":
        return [];
    }
  }),
  // An entity crashes mid-call: volatile state is gone, its undelivered call is lost (A1).
  ...Object.entries(w.entities).flatMap(([id, cell]): readonly Event[] =>
    w.budget.crash > 0 && cell.state.activity.t !== "idle"
      ? [
          {
            label: `crash ${id}`,
            world: {
              ...spend(w, "crash"),
              entities: { ...w.entities, [id]: { ...cell, state: E.recover(cell.durable) } },
              wire: w.wire.filter(
                (m) => !((m.t === "put" || m.t === "remove") && m.from === id) && !(m.t === "reply" && m.to === id),
              ),
            },
          },
        ]
      : [],
  ),
  // A lister starts, holding either pool record.
  ...(w.budget.lists > 0
    ? distinct(sc.list_views, (v) => recordOf(w, v)).map((view): Event => {
        const st = M.listStart(ALL, recordOf(w, view));
        return {
          label: `list starts via ${view}`,
          world: {
            ...spend(w, "lists"),
            lists: [...w.lists, { state: st.state, pending: st.effects, expect: acknowledged(w), exempt: [] }],
          },
        };
      })
    : []),
  // A lister's read reaches a shard, or its pool refetch is answered.
  ...w.lists.flatMap((run, li) =>
    run.pending.map((e, ei): Event => ({ label: `list${li} ${JSON.stringify(e)}`, world: advanceList(w, core, li, ei) })),
  ),
];

// ---- invariants ----------------------------------------------------------------------------------

const holders = (w: World, id: string): readonly string[] =>
  Object.entries(w.shards).flatMap(([name, m]) => (Object.hasOwn(m.rows, id) ? [name] : []));

const countsOf = (rows: readonly Row[]): M.Counts => rows.reduce<M.Counts>((c, r) => bumpCount(c, r.state, 1), {});

export const invariants = (w: World): readonly string[] => [
  ...w.violations,
  ...Object.entries(w.shards).flatMap(([name, m]) => [
    ...Object.values(m.rows).flatMap((r) => {
      const d = cellOf(w, r.id).durable;
      return d.t !== "live"
        ? [`existence: ${name} lists ${r.id}, which does not exist`]
        : r.revision > d.sync.revision
          ? [`revisions: ${name} holds ${r.id}@${r.revision}, ahead of its entity`]
          : [];
    }),
    ...(same(sorted(m.counts), sorted(countsOf(Object.values(m.rows))))
      ? []
      : [`counts: ${name} counts disagree with its rows`]),
  ]),
  ...Object.entries(w.entities).flatMap(([id, c]) => {
    const d = c.durable;
    const held = holders(w, id);
    const home = d.t === "live" ? E.homeOf(d.sync.placement) : none;
    const stray = d.t === "live" ? E.strayOf(d.sync.placement) : none;
    const acked = d.t === "live" ? d.sync.indexed_revision : 0;
    return d.t !== "live"
      ? []
      : [
          ...(held.every((s) => is(home, s) || is(stray, s)) ? [] : [`single home: ${id} has a row outside its placement`]),
          ...(acked === 0 ||
          match(home, {
            some: (h) => match(lookup(shardOf(w, h).rows, id), { some: (r) => r.revision >= acked, none: () => false }),
            none: () => false,
          })
            ? []
            : [`awaited writes: ${id} acknowledged @${acked} but its home does not hold it`]),
          ...(held.length === 0 && d.sync.indexed_revision >= d.sync.revision ? [`repairability: ${id} is unlisted and thinks it is indexed`] : []),
        ];
  }),
  ...(w.config.writable.every((s) => w.config.listable.includes(s)) ? [] : ["pool: writable is not a subset of listable"]),
  // Rule 9, as a state invariant: once a shard can hold a row, a lister holding ANY record that does not
  // list it must be told so by every shard it reads (each echoes a newer pool version).
  ...Object.entries(w.shards).flatMap(([name, m]) =>
    (m.shard.meta.writable || Object.keys(m.rows).length > 0) &&
    w.published.some(
      (r) => !r.listable.includes(name) && r.listable.some((s) => shardOf(w, s).shard.meta.pool_version <= r.version),
    )
      ? [`growth: ${name} takes rows while a lister with an older record would not be told to refetch`]
      : [],
  ),
];

// ---- quiescence: with no more faults, the world must converge ------------------------------------------

const drain = (w: World, core: Core, sc: Scenario, fuel: number): World =>
  w.wire.length === 0 || fuel === 0 ? w : drain(deliver(w, core, sc, 0), core, sc, fuel - 1);

const nudge = (w: World, core: Core, sc: Scenario): World => {
  const poked = Object.keys(w.entities).reduce<World>(
    (acc, id) => tell(acc, core, id, { t: "ensure_indexed", shards: acc.config.writable }).world,
    { ...w, wire: [...w.wire, { t: "config", msg: { t: "get" } }] },
  );
  return drain(poked, core, sc, 500);
};

const walk = (w: World, core: Core, after: Option<readonly [number, string]>, seen: readonly string[], fuel: number): readonly string[] => {
  const start = M.listStart({ ...ALL, per_page: 1, after }, w.config);
  const run = (st: M.ListStep, pending: readonly M.ListEffect[], n: number): M.ListReply =>
    st.reply.t !== "pending" || n === 0
      ? st.reply
      : match(head(pending), {
          none: () => st.reply,
          some: (e) => {
            const next = core.listStep(st.state, answer(w, e));
            return run(next, [...pending.slice(1), ...next.effects], n - 1);
          },
        });
  const reply = run(start, start.effects, 200);
  const ids = reply.t === "page" ? reply.page.rows.map((r) => r.id) : [];
  const next = reply.t === "page" ? reply.page.next : none;
  return next.t === "some" && fuel > 0 ? walk(w, core, next, [...seen, ...ids], fuel - 1) : [...seen, ...ids];
};

export const initialWorld = (sc: Scenario): World => {
  const fresh = freshWorld(sc);
  switch (sc.prelude) {
    case "fresh":
      return fresh;
    case "grown":
      return drain(configure(fresh, realCore, sc, { t: "grow", seen_version: 0 }), realCore, sc, 500);
  }
};

export const quiescent = (w0: World, core: Core, sc: Scenario): readonly string[] => {
  const w = [1, 2, 3, 4].reduce<World>((acc) => nudge(acc, core, sc), drain(w0, core, sc, 500));
  const live = Object.entries(w.entities).flatMap(([id, c]) => (c.durable.t === "live" ? [[id, c.durable] as const] : []));
  const paged = walk(w, core, none, [], 20);
  return [
    ...invariants(w),
    ...live.flatMap(([id, d]) => {
      const held = holders(w, id);
      const settled = d.sync.indexed_revision === d.sync.revision && !E.hasStray(d) && held.length === 1 && held.every((s) => E.isHome(d, s));
      return settled ? [] : [`single home: ${id} did not converge to one row at its home (${JSON.stringify(d.sync)} in ${held.join(",")})`];
    }),
    ...(paged.length === new Set(paged).size ? [] : [`paging: an id was returned twice (${paged.join(",")})`]),
    ...(live.every(([id]) => paged.includes(id)) ? [] : [`paging: a walk missed an entity (${paged.join(",")})`]),
  ];
};
