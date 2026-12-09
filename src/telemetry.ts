// Workers Observability only. A small fixed vocabulary of attributes on the active span, one wide event per
// unit of work, and one structured log line per Durable Object transition. Never a token, a body or free text.
import { AsyncLocalStorage } from "node:async_hooks";
import { tracing } from "cloudflare:workers";
import type { Entity } from "./core/entity.ts";
import { costIn, sum } from "./core/cost.ts";
import type { Armed } from "./core/faults.ts";
import type { Option } from "./core/option.ts";
import { getOr, map, none, option } from "./core/option.ts";
import type { Touched } from "./core/types.ts";

export type Attrs = Readonly<Record<string, string | number | boolean>>;

// ---- one unit of work ------------------------------------------------------------------------------------
// A unit of work is one invocation: a gateway request, a cached entrypoint's fetch, an object's method or alarm.
// `scoped` opens it, and it follows the work through every await, waitUntil included (AsyncLocalStorage). It
// gathers what the unit's ONE wide event says (docs/internals.md "Cost"):
//   noted    every attribute set on the span during the unit, by whichever line set it
//   sums     what happens several times, summed by key: `<key>.count`, `<key>.total_ms`, `<key>.max_ms`
//   spent    storage used: SQL statements and the rows they read and wrote (the counted port, src/do/sql.ts),
//            and alarms set and deleted
//   behind   the work the unit left running when it replied; the unit is over when all of it has ended
//   armed    the fault rules that apply to this unit (docs/chaos.md), and `injected`, the rule of each fault
//            injected into a call it made
type Sum = Readonly<{ count: number; total_ms: number; max_ms: number }>;
export type Spending = Readonly<{ statements: number; rows_read: number; rows_written: number; alarms_set: number; alarms_deleted: number }>;
export const NOTHING_SPENT: Spending = { statements: 0, rows_read: 0, rows_written: 0, alarms_set: 0, alarms_deleted: 0 };
type Unit = { readonly sums: Map<string, Sum>; readonly noted: Map<string, string | number | boolean>; spent: Spending; readonly behind: Promise<unknown>[]; armed: readonly Armed[]; readonly injected: string[] };
const units = new AsyncLocalStorage<Unit>();
const unit = (): Option<Unit> => option(units.getStore());
export const scoped = <T>(work: () => T): T => units.run({ sums: new Map<string, Sum>(), noted: new Map<string, string | number | boolean>(), spent: NOTHING_SPENT, behind: [], armed: [], injected: [] }, work);
// `method` and `outcome` name the line they are on, and a unit has several lines: its wide event states its own.
const OWN = ["method", "outcome"];
const note = (attrs: Attrs): void => void map(unit(), (held) => Object.entries(attrs).forEach(([key, value]) => (OWN.includes(key) ? none : held.noted.set(key, value))));
export const noted = (): Attrs => getOr(map(unit(), (held) => Object.fromEntries(held.noted)), {});

// Attributes only, no log line: for things recorded on every call, where a line each would be too many.
// They go on the invocation's root span (or the active custom span), and into the unit's wide event.
export const mark = (attrs: Attrs): void => {
  map(option(tracing.getActiveSpan()), (active) => active.setAttributes({ ...attrs }));
  note(attrs);
};

// A span of its own under the invocation's, for the work `work` does: while it runs, `mark` and `annotate` set
// attributes on this span and not on the invocation's root. It ends when the work's promise settles; anything
// marked after that is dropped (its log lines are still written). For several units of work in one invocation
// (the canary's requests), so that each has its own span and their attributes do not overwrite each other.
export const spanned = <T>({ name, work }: Readonly<{ name: string; work: () => Promise<T> }>): Promise<T> => tracing.enterSpan(name, () => work());

// Sets attributes as `mark` does, and logs the same line so the local loop and prod read the same vocabulary.
export const annotate = (span: string, attrs: Attrs): void => {
  mark(attrs);
  console.log(JSON.stringify({ span, ...attrs }));
};

// A log line and nothing else: for what happens several times in one invocation, where attributes on the span
// would overwrite each other. The line is in the same trace, under the span it was written from.
export const line = (span: string, attrs: Attrs): void => console.log(JSON.stringify({ span, ...attrs }));

// What happens several times in one unit is summed on its span, by key. Outside any unit there are only the lines.
export const tally = ({ key, took_ms }: Readonly<{ key: string; took_ms: number }>): void =>
  void map(unit(), (held) => {
    const was = getOr(option(held.sums.get(key)), { count: 0, total_ms: 0, max_ms: 0 });
    const now: Sum = { count: was.count + 1, total_ms: was.total_ms + took_ms, max_ms: Math.max(was.max_ms, took_ms) };
    held.sums.set(key, now);
    mark({ [`${key}.count`]: now.count, [`${key}.total_ms`]: now.total_ms, [`${key}.max_ms`]: now.max_ms });
  });
// The sums whose key `chosen` picks, added up: how many, and how long in all. The times of things that ran at
// once add up to more than the clock did.
export const summed = (chosen: (key: string) => boolean): Readonly<{ count: number; total_ms: number }> =>
  getOr(map(unit(), (held) => [...held.sums].filter(([key]) => chosen(key))), []).reduce((total, [, each]) => ({ count: total.count + each.count, total_ms: total.total_ms + each.total_ms }), { count: 0, total_ms: 0 });

// ---- fault injection (docs/chaos.md) -----------------------------------------------------------------------
// The fault rules that apply to this unit of work, decided once by whoever started it (src/rpc.ts `arming`),
// and read by every call it makes. Outside any unit nothing is armed.
export const arm = (armed: readonly Armed[]): void =>
  void map(unit(), (held) => {
    held.armed = [...held.armed, ...armed];
  });
export const armedHere = (): readonly Armed[] => getOr(map(unit(), (held) => held.armed), []);
// A fault was injected into a call of this unit: counted on its span, and so on its wide event, as
// `fault.count` and `fault.rules` (the rules that injected, each once).
export const injectedHere = (rule: string): void =>
  void map(unit(), (held) => {
    held.injected.push(rule);
    mark({ "fault.count": held.injected.length, "fault.rules": [...new Set(held.injected)].join(",") });
  });

// Storage used by this unit. Outside any unit it is not counted.
export const spend = (more: Spending): void =>
  void map(unit(), (held) => {
    held.spent = {
      statements: held.spent.statements + more.statements,
      rows_read: held.spent.rows_read + more.rows_read,
      rows_written: held.spent.rows_written + more.rows_written,
      alarms_set: held.spent.alarms_set + more.alarms_set,
      alarms_deleted: held.spent.alarms_deleted + more.alarms_deleted,
    };
  });
export const spent = (): Spending => getOr(map(unit(), (held) => held.spent), NOTHING_SPENT);
// Work this unit leaves running behind its reply. `ended` resolves when all of it has, whatever became of it,
// including work that such work started in turn.
export const behind = (work: Promise<unknown>): void =>
  void map(unit(), (held) =>
    held.behind.push(
      work.then(
        () => none,
        () => none,
      ),
    ),
  );
export const ended = (): Promise<void> => {
  const running = getOr(map(unit(), (held) => held.behind.splice(0)), []);
  return running.length === 0 ? Promise.resolve() : Promise.all(running).then(ended);
};

// What a request cost in Durable Objects, added up from what each object it reached reported back on its entry
// in `touched` (core/cost.ts): in all, and by class, for the classes it reached. Only what was reported back: an object's work after its
// reply, a call that was not answered and the losing send of a hedged call are on the objects' own wide events.
const CLASSES = ["issue", "namespace", "shard", "config"] as const;
export const costAttrs = (touched: Touched): Attrs => {
  const all = sum(touched.map(costIn));
  return {
    "cost.do_requests": all.requests,
    "cost.statements": all.statements,
    "cost.rows_read": all.rows_read,
    "cost.rows_written": all.rows_written,
    "cost.alarms_set": all.alarms_set,
    ...Object.fromEntries(
      CLASSES.flatMap((cls) => {
        const reached = touched.filter((touch) => touch.cls === cls);
        const cost = sum(reached.map(costIn));
        return reached.length === 0 ? [] : [[`cost.${cls}.requests`, cost.requests] as const, [`cost.${cls}.rows_read`, cost.rows_read] as const, [`cost.${cls}.rows_written`, cost.rows_written] as const];
      }),
    ),
  };
};

export const touchCounts = (touched: Touched): Attrs => {
  const count = (cls: string): number => touched.filter((t) => t.cls === cls && t.via === "direct").length;
  return {
    "touch.issue": count("issue"),
    "touch.namespace": count("namespace"),
    "touch.shard": count("shard"),
    "touch.config": count("config"),
    // Precomputed: the query builder cannot add two keys.
    "touch.entities": count("issue") + count("namespace"),
    "touch.total": touched.filter((t) => t.via === "direct").length,
    // Calls made because a cached config read missed. Not touches of the request path (see the ledger).
    "config.miss": touched.filter((t) => t.via === "cache_miss").length,
  };
};

// One line per transition: class, message type, outcome, the effects the core returned.
// `jurisdiction`: read from the object's own id, so it is where the object is, not where it was asked to be.
export const transition = ({ cls, message, outcome, effects, entity, jurisdiction }: Readonly<{ cls: string; message: string; outcome: string; effects: readonly string[]; entity: Entity; jurisdiction: string }>): void =>
  annotate(`${cls}.transition`, {
    jurisdiction,
    method: message,
    outcome,
    effects: effects.join(","),
    revision: entity.t === "live" ? entity.sync.revision : 0,
    indexed_revision: entity.t === "live" ? entity.sync.indexed_revision : 0,
  });
