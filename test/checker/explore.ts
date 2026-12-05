// Exhaustive depth-first search over every event ordering, with visited-state pruning.
import type { Option } from "../../src/core/option.ts";
import { none, some } from "../../src/core/option.ts";
import type { Core, Scenario, World } from "./world.ts";
import { events, initialWorld, invariants, quiescent } from "./world.ts";

type Trail = Readonly<{ t: "start" }> | Readonly<{ t: "then"; label: string; before: Trail }>;
const unwind = (t: Trail): readonly string[] => (t.t === "start" ? [] : [...unwind(t.before), t.label]);

export type Violation = Readonly<{ messages: readonly string[]; trace: readonly string[] }>;
export type Report = Readonly<{ states: number; terminals: number; complete: boolean; violation: Option<Violation> }>;

// The wire and a lister's outstanding reads are bags: order them. Other records are kept in key order by
// the world, except inside a lister's state, which is canonicalized here.
const canonical = (_: string, v: unknown): unknown =>
  Array.isArray(v) || !(v instanceof Object)
    ? v
    : Object.fromEntries(Object.entries(v).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const bag = (xs: readonly unknown[]): readonly string[] => xs.map((x) => JSON.stringify(x)).toSorted();
const keyOf = (w: World): string =>
  JSON.stringify({
    ...w,
    wire: bag(w.wire),
    lists: w.lists.map((l) => JSON.stringify({ ...l, pending: bag(l.pending), exempt: bag(l.exempt) }, canonical)).toSorted(),
  });

export const explore = (sc: Scenario, core: Core): Report => {
  const seen = new Set<string>();
  const stack: { world: World; trail: Trail }[] = [{ world: initialWorld(sc), trail: { t: "start" } }];
  let terminals = 0;
  let violation: Option<Violation> = none;
  while (stack.length > 0 && violation.t === "none" && seen.size < sc.max_states) {
    const { world, trail } = stack.pop()!;
    const key = keyOf(world);
    const fresh = !seen.has(key);
    seen.add(key);
    const next = fresh ? events(world, core, sc) : [];
    const terminal = fresh && next.length === 0;
    const broken = fresh ? [...invariants(world), ...(terminal ? quiescent(world, core, sc) : [])] : [];
    terminals += terminal ? 1 : 0;
    violation = broken.length > 0 ? some({ messages: broken, trace: unwind(trail) }) : none;
    next.forEach((e) => stack.push({ world: e.world, trail: { t: "then", label: e.label, before: trail } }));
  }
  return { states: seen.size, terminals, complete: stack.length === 0, violation };
};
