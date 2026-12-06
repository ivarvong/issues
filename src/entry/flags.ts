// The three replicas of the global feature-flag ruleset, as their two callers use them: the ruleset's
// entrypoint behind the cache (entry/config.ts), which needs one answer, and the operator API
// (entry/gateway.ts), which needs two. Design, guarantees and limits: docs/flags.md.
//
// A replica is a Durable Object named flags-0, flags-1 or flags-2, outside any jurisdiction, placed by a
// location hint the first time it is reached. Every call here is bounded (LIMITS.rpc_flag_replica_ms) and
// every replica method is idempotent, so a call may be sent again.
//
// A read is one step: ask, and take the greatest ruleset held. A write is an agreement among the replicas on
// which ruleset is the next version, and nothing is stored anywhere until two of the three have agreed.
import { canonical } from "../core/decode.ts";
import * as F from "../core/flags.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, map, none, option, some, somes } from "../core/option.ts";
import { LIMITS } from "../core/pool.ts";
import type { Location } from "../core/token.ts";
import type { Touched } from "../core/types.ts";
import type { AgreementReply, ReplicaReply } from "../do/flag-replica.ts";
import type { ReplicaSite } from "../rpc.ts";
import { ask, call, stubOf } from "../rpc.ts";
import { policy } from "../rpc/policy.ts";
import type { Attrs } from "../telemetry.ts";

type Ctx = ExecutionContext;
type Replica = Readonly<{ index: number; name: string; site: ReplicaSite; location_hint: Location }>;
export const REPLICAS: readonly Replica[] = [
  { index: 0, name: "flags-0", site: "flags.replica.0", location_hint: "wnam" },
  { index: 1, name: "flags-1", site: "flags.replica.1", location_hint: "weur" },
  { index: 2, name: "flags-2", site: "flags.replica.2", location_hint: "apac" },
];
// Every call to a replica: an outcome within 300 ms. A send that fails at once with a transient error is made
// once more, on a new stub, inside the same 300 ms; nothing else is tried again (docs/rpc.md has the table).
export const REPLICA_POLICY = policy({ total_ms: LIMITS.rpc_flag_replica_ms, attempt_ms: LIMITS.rpc_flag_replica_ms, attempts: 2, backoff: { base_ms: 10, max_ms: 50, jitter: "full" }, hedge: none, runtime_retries: 0 });
// Two of three: any two such sets share a replica, so a read of two sees every write that two confirmed.
const MAJORITY = 2;

const stubFor = (ctx: Ctx, replica: Replica) => stubOf({ namespace: ctx.exports.FlagReplicaDO, place: { jurisdiction: "", location_hint: replica.location_hint }, name: replica.name, bound_ms: LIMITS.rpc_flag_replica_ms });

// One replica's answer to a read. `ruleset`: what it holds, when it answered. `promised`: the greatest ballot
// it has promised for the next version (none also from a replica still running the code before ballots: rpc.ts).
export type ReplicaAnswer = Readonly<{ index: number; outcome: "answered" | "timeout" | "error"; took_ms: number; ruleset: Option<F.Ruleset>; promised: Option<F.Ballot>; touched: Touched }>;
const never = (): Promise<ReplicaReply> => new Promise<ReplicaReply>(() => none);
// Ask all three at once. `stalled`: replica indices whose read is never sent and never answers (the
// FLAGS_STALL measurement setting), so each runs into its bound exactly as a stalled replica would.
export const asking = (ctx: Ctx, stalled: readonly number[]): readonly Promise<ReplicaAnswer>[] =>
  REPLICAS.map(async (replica): Promise<ReplicaAnswer> => {
    const started = Date.now();
    const asked = await ask(replica.site, () => (stalled.includes(replica.index) ? never() : stubFor(ctx, replica).read({ replica: replica.name })), LIMITS.rpc_flag_replica_ms);
    const reply = asked.t === "answered" ? some(asked.value) : none;
    return { index: replica.index, outcome: asked.t, took_ms: Date.now() - started, ruleset: map(reply, (r) => r.ruleset), promised: andThen(reply, (r) => option(r.promised)), touched: getOr(map(reply, (r) => r.touched), []) };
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

// A store only ever carries a ruleset that some replica holds, or that two replicas have just accepted.
const storeTo = (ctx: Ctx, replica: Replica, ruleset: F.Ruleset): Promise<Option<ReplicaReply>> => call("flags.store", () => stubFor(ctx, replica).store({ replica: replica.name, ruleset }), LIMITS.rpc_flag_replica_ms);
// The replicas that answered with less than the chosen ruleset.
const lagging = (answers: readonly ReplicaAnswer[], chosen: F.Ruleset): readonly Replica[] =>
  REPLICAS.filter((replica) => answers.some((a) => a.index === replica.index && getOr(map(a.ruleset, (held) => F.newer(chosen, held)), false)));
// Read repair: each of them is sent it, behind the answer. What a replica holds was agreed on before it was
// stored, so repair never spreads a ruleset that was not chosen.
export const repair = (ctx: Ctx, answers: readonly ReplicaAnswer[], chosen: F.Ruleset): void => lagging(answers, chosen).forEach((replica) => ctx.waitUntil(storeTo(ctx, replica, chosen)));

const distinct = (touched: Touched): Touched => touched.filter((t, i) => touched.findIndex((other) => other.name === t.name) === i);

// ---- the operator's read and write -------------------------------------------------------------------

// The current ruleset: the greatest among at least two replicas. none: fewer than two answered.
export type Current = Readonly<{ ruleset: Option<F.Ruleset>; touched: Touched }>;
export const readRuleset = async (ctx: Ctx): Promise<Current> => {
  const answers = await askReplicas(ctx, []);
  return { ruleset: heldBy(answers).length >= MAJORITY ? chosenOf(answers) : none, touched: distinct(answers.flatMap((a) => a.touched)) };
};

// What became of a write.
//   written      the replicas agreed on it and at least two hold it: it is the version after the one read, for good
//   stale        If-Match is not the current version: nothing was sent
//   lost         the replicas agreed on another writer's change for that version
//   contended    another writer's ballot outranked this one before any replica accepted this change: not written
//   unavailable  too few replicas answered at some step: the outcome is unknown, retry
export type Written =
  | Readonly<{ t: "written"; ruleset: F.Ruleset }>
  | Readonly<{ t: "stale"; current: F.Ruleset }>
  | Readonly<{ t: "lost"; current: F.Ruleset }>
  | Readonly<{ t: "contended" }>
  | Readonly<{ t: "unavailable" }>;
export type Write = Readonly<{ written: Written; touched: Touched }>;

const sameRules = (a: F.Ruleset["flags"], b: F.Ruleset["flags"]): boolean => canonical(a) === canonical(b);
const holds = (target: F.Ruleset) => (held: F.Ruleset): boolean => held.version === target.version && held.change_id === target.change_id;
const touchedBy = (replies: readonly ReplicaReply[]): Touched => replies.flatMap((r) => r.touched);

// Store a ruleset the replicas agreed on to all three, and judge by what each then holds.
const settle = async (ctx: Ctx, target: F.Ruleset): Promise<Write> => {
  const stored = somes(await Promise.all(REPLICAS.map((replica) => storeTo(ctx, replica, target))));
  const held = stored.map((s) => s.ruleset);
  const greater = F.newest(held.filter((r) => F.newer(r, target)));
  const written: Written = greater.t === "some" ? { t: "lost", current: greater.value } : held.filter(holds(target)).length >= MAJORITY ? { t: "written", ruleset: target } : { t: "unavailable" };
  return { written, touched: touchedBy(stored) };
};

// One step of the agreement, asked of all three: the replies of those that answered.
type Step = Readonly<{ ctx: Ctx; ballot: F.Ballot; ruleset: F.Ruleset }>;
const prepare = async ({ ctx, ballot, ruleset }: Step): Promise<readonly AgreementReply[]> =>
  somes(await Promise.all(REPLICAS.map((replica) => call(replica.site, () => stubFor(ctx, replica).prepare({ replica: replica.name, version: ruleset.version, ballot }), LIMITS.rpc_flag_replica_ms))));
const accept = async ({ ctx, ballot, ruleset }: Step): Promise<readonly AgreementReply[]> =>
  somes(await Promise.all(REPLICAS.map((replica) => call(replica.site, () => stubFor(ctx, replica).accept({ replica: replica.name, ballot, ruleset }), LIMITS.rpc_flag_replica_ms))));
const granted = (replies: readonly AgreementReply[]): readonly AgreementReply[] => replies.filter((r) => r.granted);

// A step that fewer than two replicas granted. A replica already holds that version: another change is that
// version. `surely`: no replica accepted this change and none will (nothing was proposed yet, or all three
// answered and refused), so if a greater ballot was the reason, the change is known not to be written.
type Refused = Readonly<{ replies: readonly AgreementReply[]; ballot: F.Ballot; version: number; surely: boolean }>;
const refusal = ({ replies, ballot, version, surely }: Refused): Written => {
  const ahead = F.newest(replies.map((r) => r.ruleset).filter((held) => held.version >= version));
  const outranked = replies.some((r) => F.outranks(r.promised, ballot));
  return ahead.t === "some" ? { t: "lost", current: ahead.value } : surely && outranked ? { t: "contended" } : { t: "unavailable" };
};

// Agree on `mine` as the next version, then store it.
//   1. prepare: two replicas promise to accept nothing under a lesser ballot, and say what they accepted already.
//   2. accept: the ruleset to agree on is the one a promising replica accepted under the greatest ballot, and
//      `mine` only if none had accepted any. Once two replicas accept it, it is that version for good.
//   3. store, to all three.
// A writer that finds another's ruleset in step 2 finishes that one, and is then answered as having lost to
// it, unless it is the very document it was asked to write (its own earlier attempt, sent again).
const agree = async ({ ctx, round, mine }: Readonly<{ ctx: Ctx; round: number; mine: F.Ruleset }>): Promise<Write> => {
  const ballot: F.Ballot = { round, writer: mine.change_id };
  const prepared = await prepare({ ctx, ballot, ruleset: mine });
  const promises = granted(prepared);
  const promised = promises.length >= MAJORITY;
  const proposed = F.proposalFor(mine, somes(promises.map((p) => p.accepted)));
  const accepted = promised ? await accept({ ctx, ballot, ruleset: proposed }) : [];
  const agreed = granted(accepted).length >= MAJORITY;
  const settled: Write = agreed ? await settle(ctx, proposed) : { written: { t: "unavailable" }, touched: [] };
  const written: Written = !promised
    ? refusal({ replies: prepared, ballot, version: mine.version, surely: true })
    : !agreed
      ? refusal({ replies: accepted, ballot, version: mine.version, surely: accepted.length === REPLICAS.length && granted(accepted).length === 0 })
      : settled.written.t === "written" && !sameRules(F.knownRules(proposed.flags), F.knownRules(mine.flags))
        ? { t: "lost", current: proposed }
        : settled.written;
  return { written, touched: [...touchedBy(prepared), ...touchedBy(accepted), ...settled.touched] };
};

// A whole-document replace on top of the version the operator read. `change_id` is fresh for every request.
// A retry of a write that happened finds its own document current, one version on, and settles that one
// again instead of writing a second time.
export const writeRuleset = async ({ ctx, if_version, flags, change_id }: Readonly<{ ctx: Ctx; if_version: number; flags: F.Ruleset["flags"]; change_id: string }>): Promise<Write> => {
  const before = await askReplicas(ctx, []);
  const current = heldBy(before).length >= MAJORITY ? chosenOf(before) : none;
  const found = map(current, (held) => ({ held, precondition: F.precondition({ if_version, held_version: held.version, same: sameRules(F.knownRules(held.flags), flags) }) }));
  const apply = async (held: F.Ruleset): Promise<Write> => {
    // A replica that is behind takes no part in the agreement on the next version: bring it up first.
    await Promise.all(lagging(before, held).map((replica) => storeTo(ctx, replica, held)));
    const round = 1 + Math.max(0, ...somes(before.map((a) => a.promised)).map((ballot) => ballot.round));
    return agree({ ctx, round, mine: { version: held.version + 1, change_id, flags } });
  };
  const settled: Write =
    found.t === "none"
      ? { written: { t: "unavailable" }, touched: [] }
      : found.value.precondition === "stale"
        ? { written: { t: "stale", current: found.value.held }, touched: [] }
        : found.value.precondition === "replay"
          ? await settle(ctx, found.value.held)
          : await apply(found.value.held);
  return { written: settled.written, touched: distinct([...before.flatMap((a) => a.touched), ...settled.touched]) };
};
