// The three replicas of the global feature-flag ruleset, as their two callers use them: the ruleset's
// entrypoint behind the cache (entry/config.ts), which needs one answer, and the operator API
// (entry/gateway.ts), which needs two. Design, guarantees and limits: docs/flags.md.
//
// A replica is a Durable Object named flags-0, flags-1 or flags-2, outside any jurisdiction, placed by a
// location hint the first time it is reached. Every call here is bounded (LIMITS.rpc_flag_replica_ms) and
// every replica method is idempotent, so a call may be sent again.
import { canonical } from "../core/decode.ts";
import * as F from "../core/flags.ts";
import type { Option } from "../core/option.ts";
import { getOr, map, none, some, somes } from "../core/option.ts";
import { LIMITS } from "../core/pool.ts";
import type { Location } from "../core/token.ts";
import type { Touched } from "../core/types.ts";
import type { ReplicaReply } from "../do/flag-replica.ts";
import type { ReplicaSite } from "../rpc.ts";
import { ask, call, stubOf } from "../rpc.ts";
import type { Attrs } from "../telemetry.ts";

type Ctx = ExecutionContext;
type Replica = Readonly<{ index: number; name: string; site: ReplicaSite; location_hint: Location }>;
export const REPLICAS: readonly Replica[] = [
  { index: 0, name: "flags-0", site: "flags.replica.0", location_hint: "wnam" },
  { index: 1, name: "flags-1", site: "flags.replica.1", location_hint: "weur" },
  { index: 2, name: "flags-2", site: "flags.replica.2", location_hint: "apac" },
];
// Two of three: any two such sets share a replica, so a read of two sees every write that two confirmed.
const MAJORITY = 2;

const stubFor = (ctx: Ctx, replica: Replica) => stubOf({ namespace: ctx.exports.FlagReplicaDO, place: { jurisdiction: "", location_hint: replica.location_hint }, name: replica.name, bound_ms: LIMITS.rpc_flag_replica_ms });

// One replica's answer to a read. `ruleset`: what it holds, when it answered.
export type ReplicaAnswer = Readonly<{ index: number; outcome: "answered" | "timeout" | "error"; took_ms: number; ruleset: Option<F.Ruleset>; touched: Touched }>;
const never = (): Promise<ReplicaReply> => new Promise<ReplicaReply>(() => none);
// Ask all three at once. `stalled`: replica indices whose read is never sent and never answers (the
// FLAGS_STALL measurement setting), so each runs into its bound exactly as a stalled replica would.
export const asking = (ctx: Ctx, stalled: readonly number[]): readonly Promise<ReplicaAnswer>[] =>
  REPLICAS.map(async (replica): Promise<ReplicaAnswer> => {
    const started = Date.now();
    const asked = await ask(replica.site, () => (stalled.includes(replica.index) ? never() : stubFor(ctx, replica).read({ replica: replica.name })), LIMITS.rpc_flag_replica_ms);
    const reply = asked.t === "answered" ? some(asked.value) : none;
    return { index: replica.index, outcome: asked.t, took_ms: Date.now() - started, ruleset: map(reply, (r) => r.ruleset), touched: getOr(map(reply, (r) => r.touched), []) };
  });
export const askReplicas = (ctx: Ctx, stalled: readonly number[]): Promise<readonly ReplicaAnswer[]> => Promise.all(asking(ctx, stalled));
// The answers so far, as soon as `enough` replicas have answered or every ask has ended. A write is confirmed
// on two of three, so any two answers include every confirmed write: there is nothing to gain by waiting for
// the third, which is the farthest away (measured 2026-12-06: about 85 ms for the nearest two, 280 ms for the third).
export const soonest = (asks: readonly Promise<ReplicaAnswer>[], enough: number): Promise<readonly ReplicaAnswer[]> => {
  const done = Promise.withResolvers<readonly ReplicaAnswer[]>();
  const ended: ReplicaAnswer[] = [];
  asks.forEach((one) =>
    void one.then((answer) => {
      ended.push(answer);
      return ended.filter((a) => a.outcome === "answered").length >= enough || ended.length === asks.length ? done.resolve([...ended]) : void 0;
    }),
  );
  return done.promise;
};
const heldBy = (answers: readonly ReplicaAnswer[]): readonly F.Ruleset[] => somes(answers.map((a) => a.ruleset));
// The greatest (version, change_id) among the replicas that answered. none: none answered.
export const chosenOf = (answers: readonly ReplicaAnswer[]): Option<F.Ruleset> => F.newest(heldBy(answers));

// One line per read of the replicas: how long each took, whether it answered, and what it held (-1: no answer).
export const replicaAttrs = (answers: readonly ReplicaAnswer[], chosen: Option<F.Ruleset>): Attrs => ({
  ...Object.fromEntries(
    answers.flatMap((a): readonly (readonly [string, string | number])[] => [
      [`replica.${a.index}.ms`, a.took_ms],
      [`replica.${a.index}.outcome`, a.outcome],
      [`replica.${a.index}.version`, getOr(map(a.ruleset, (r) => r.version), -1)],
    ]),
  ),
  "replicas.answered": heldBy(answers).length,
  "flags.version": getOr(map(chosen, (r) => r.version), -1),
});

const storeTo = (ctx: Ctx, replica: Replica, ruleset: F.Ruleset): Promise<Option<ReplicaReply>> => call("flags.store", () => stubFor(ctx, replica).store({ replica: replica.name, ruleset }), LIMITS.rpc_flag_replica_ms);
// Read repair: a replica that answered with less than the chosen ruleset is sent it, behind the answer.
export const repair = (ctx: Ctx, answers: readonly ReplicaAnswer[], chosen: F.Ruleset): void =>
  REPLICAS.filter((replica) => answers.some((a) => a.index === replica.index && getOr(map(a.ruleset, (held) => F.newer(chosen, held)), false))).forEach((replica) => ctx.waitUntil(storeTo(ctx, replica, chosen)));

const distinct = (touched: Touched): Touched => touched.filter((t, i) => touched.findIndex((other) => other.name === t.name) === i);

// ---- the operator's read and write -------------------------------------------------------------------

// The current ruleset: the greatest among at least two replicas. none: fewer than two answered.
export type Current = Readonly<{ ruleset: Option<F.Ruleset>; touched: Touched }>;
export const readRuleset = async (ctx: Ctx): Promise<Current> => {
  const answers = await askReplicas(ctx, []);
  return { ruleset: heldBy(answers).length >= MAJORITY ? chosenOf(answers) : none, touched: distinct(answers.flatMap((a) => a.touched)) };
};

// What became of a write.
//   written      at least two replicas hold it and none that answered holds anything greater
//   stale        If-Match is not the current version: nothing was sent
//   lost         a replica holds a greater change: another writer's change is the one that stands
//   unavailable  fewer than two replicas answered, before or after: the outcome is unknown, retry
export type Written =
  | Readonly<{ t: "written"; ruleset: F.Ruleset }>
  | Readonly<{ t: "stale"; current: F.Ruleset }>
  | Readonly<{ t: "lost"; current: F.Ruleset }>
  | Readonly<{ t: "unavailable" }>;
export type Write = Readonly<{ written: Written; touched: Touched }>;

const sameRules = (a: F.Ruleset["flags"], b: F.Ruleset["flags"]): boolean => canonical(a) === canonical(b);
const holds = (target: F.Ruleset) => (held: F.Ruleset): boolean => held.version === target.version && held.change_id === target.change_id;

// Send `target` to all three, read all three back, and judge.
const settle = async (ctx: Ctx, target: F.Ruleset): Promise<Write> => {
  await Promise.all(REPLICAS.map((replica) => storeTo(ctx, replica, target)));
  const after = await askReplicas(ctx, []);
  const held = heldBy(after);
  const greater = F.newest(held.filter((r) => F.newer(r, target)));
  const written: Written = greater.t === "some" ? { t: "lost", current: greater.value } : held.filter(holds(target)).length >= MAJORITY ? { t: "written", ruleset: target } : { t: "unavailable" };
  return { written, touched: after.flatMap((a) => a.touched) };
};

// A whole-document replace on top of the version the operator read. `change_id` is fresh for every request.
// A retry of a write that happened finds its own document current, one version on, and settles that one
// again instead of writing a second time.
export const writeRuleset = async ({ ctx, if_version, flags, change_id }: Readonly<{ ctx: Ctx; if_version: number; flags: F.Ruleset["flags"]; change_id: string }>): Promise<Write> => {
  const before = await askReplicas(ctx, []);
  const current = heldBy(before).length >= MAJORITY ? chosenOf(before) : none;
  const found = map(current, (held) => ({ held, precondition: F.precondition({ if_version, held_version: held.version, same: sameRules(F.knownRules(held.flags), flags) }) }));
  const settled: Write =
    found.t === "none"
      ? { written: { t: "unavailable" }, touched: [] }
      : found.value.precondition === "stale"
        ? { written: { t: "stale", current: found.value.held }, touched: [] }
        : await settle(ctx, found.value.precondition === "replay" ? found.value.held : { version: found.value.held.version + 1, change_id, flags });
  return { written: settled.written, touched: distinct([...before.flatMap((a) => a.touched), ...settled.touched]) };
};
