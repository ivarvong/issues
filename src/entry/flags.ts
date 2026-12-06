// The three replicas of the global feature-flag ruleset, as their two callers use them: the ruleset's
// entrypoint behind the cache (entry/config.ts), which needs one answer, and the operator API
// (entry/gateway.ts), which needs two. Design, guarantees and limits: docs/flags.md.
//
// A replica is a Durable Object named flags-0, flags-1 or flags-2, outside any jurisdiction, placed by a
// location hint the first time it is reached. Every call here goes through the RPC library (`tell`, below;
// docs/rpc.md): bounded by REPLICA_POLICY, on a new stub for every attempt, and every message is naturally
// idempotent, so a call may be sent again.
//
// A read is one step: ask, and take the greatest ruleset held. A write is an agreement among the replicas on
// which ruleset is the next version, and nothing is stored anywhere until two of the three have agreed.
import { canonical } from "../core/decode.ts";
import { pruned } from "../core/faults.ts";
import * as F from "../core/flags.ts";
import type { Option } from "../core/option.ts";
import { getOr, map, none, some, somes } from "../core/option.ts";
import { LIMITS } from "../core/pool.ts";
import type { Location } from "../core/token.ts";
import { costIn, sum } from "../core/cost.ts";
import type { Touched } from "../core/types.ts";
import type { Asked, ReplicaSite } from "../rpc.ts";
import { addressOf, send } from "../rpc.ts";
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

const place = (replica: Replica) => ({ jurisdiction: "", location_hint: replica.location_hint }) as const;

// ---- one message to one replica ------------------------------------------------------------------------
// A replica that answered: its reply, and the touch it was.
type Told = Readonly<{ reply: F.ReplicaReply; touched: Touched }>;
type Telling = Readonly<{ ctx: Ctx; replica: Replica; site: ReplicaSite | "flags.store"; message: F.ReplicaMessage }>;
// `unsupported` is a replica whose code and this caller's do not agree on the protocol (version skew). Its
// named fallback: that replica has not answered, exactly as if it had failed, and the other two decide: a
// read is served by two of three, a write needs two of three. It is counted as `unsupported` on the call's
// `rpc.call` line, so `node bin/bounds.ts` shows it apart from a failure.
// The only way this file reaches a replica.
const tell = async ({ ctx, replica, site, message }: Telling): Promise<Asked<Told>> => {
  const sent = await send({ protocol: F.REPLICA_PROTOCOL, address: addressOf({ namespace: ctx.exports.FlagReplicaDO, place: place(replica), name: replica.name }), site, message, policy: REPLICA_POLICY, operation_id: none });
  switch (sent.t) {
    case "answered":
      // What the call cost: every attempt is a billed request, and the replica counted its own statements and rows.
      return { t: "answered", value: { reply: sent.reply, touched: [{ cls: "config", name: replica.name, via: "direct", cost: { requests: sent.attempts, statements: sent.facts.sql_statements, rows_read: sent.facts.rows_read, rows_written: sent.facts.rows_written, alarms_set: 0 } }] } };
    case "unsupported":
      return { t: "error", class: "fatal" };
    case "timeout":
      return { t: "timeout" };
    case "error":
      return { t: "error", class: sent.class };
  }
};
const answered = (asked: readonly Asked<Told>[]): readonly Told[] => asked.flatMap((a) => (a.t === "answered" ? [a.value] : []));

// One replica's answer to a read. `ruleset`: what it holds, when it answered. `promised`: the greatest ballot
// it has promised for the next version.
export type ReplicaAnswer = Readonly<{ index: number; outcome: "answered" | "timeout" | "error"; took_ms: number; ruleset: Option<F.Ruleset>; promised: Option<F.Ballot>; touched: Touched }>;
// Ask all three at once.
export const asking = (ctx: Ctx): readonly Promise<ReplicaAnswer>[] =>
  REPLICAS.map(async (replica): Promise<ReplicaAnswer> => {
    const started = Date.now();
    const asked = await tell({ ctx, replica, site: replica.site, message: { t: "read" } });
    const told = asked.t === "answered" ? some(asked.value) : none;
    return { index: replica.index, outcome: asked.t, took_ms: Date.now() - started, ruleset: map(told, (t) => t.reply.ruleset), promised: map(told, (t) => t.reply.promised), touched: getOr(map(told, (t) => t.touched), []) };
  });
export const askReplicas = (ctx: Ctx): Promise<readonly ReplicaAnswer[]> => Promise.all(asking(ctx));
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
const storeTo = (ctx: Ctx, replica: Replica, ruleset: F.Ruleset): Promise<Asked<Told>> => tell({ ctx, replica, site: "flags.store", message: { t: "store", ruleset } });
// The replicas that answered with less than the chosen ruleset.
const lagging = (answers: readonly ReplicaAnswer[], chosen: F.Ruleset): readonly Replica[] =>
  REPLICAS.filter((replica) => answers.some((a) => a.index === replica.index && getOr(map(a.ruleset, (held) => F.newer(chosen, held)), false)));
// Read repair: each of them is sent it, behind the answer. What a replica holds was agreed on before it was
// stored, so repair never spreads a ruleset that was not chosen.
export const repair = (ctx: Ctx, answers: readonly ReplicaAnswer[], chosen: F.Ruleset): void => lagging(answers, chosen).forEach((replica) => ctx.waitUntil(storeTo(ctx, replica, chosen)));

// One entry per object, carrying the cost of every call made to it.
const distinct = (touched: Touched): Touched =>
  touched.filter((t, i) => touched.findIndex((other) => other.name === t.name) === i).map((t) => ({ ...t, cost: sum(touched.filter((other) => other.name === t.name).map(costIn)) }));

// ---- the operator's read and write -------------------------------------------------------------------

// The current ruleset: the greatest among at least two replicas. none: fewer than two answered.
export type Current = Readonly<{ ruleset: Option<F.Ruleset>; touched: Touched }>;
export const readRuleset = async (ctx: Ctx): Promise<Current> => {
  const answers = await askReplicas(ctx);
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

const sameRules = (a: F.Ruleset["flags"], b: F.Ruleset["flags"]): boolean => canonical(F.knownRules(a)) === canonical(F.knownRules(b));
const sameFaults = (a: F.Ruleset["faults"], b: F.Ruleset["faults"]): boolean => canonical(a) === canonical(b);
// A replica holds the target when it holds that version of that change with its fault rules. The last part
// tells a replica whose code is from before the section (it would keep the flags and drop the rules): such a
// replica has not stored this document, and is not counted as one that has.
const holds = (target: F.Ruleset) => (held: F.Ruleset): boolean => held.version === target.version && held.change_id === target.change_id && sameFaults(held.faults, target.faults);

// What a write changes. The record is one document with two sections (the flags, the fault rules), and each
// operator endpoint replaces one of them on top of whatever the other holds.
//   same  the ruleset held already is what this write asks for: a write that names the version before it is
//         then its own retry
//   next  the document to agree on, on top of the one held
type Document = Readonly<{ flags: F.Ruleset["flags"]; faults: F.Ruleset["faults"] }>;
export type Change = Readonly<{ same: (held: F.Ruleset) => boolean; next: (held: F.Ruleset) => Document }>;
// Replace the flags. The fault rules are carried forward, less those that have expired.
export const flagsChange = ({ flags, now }: Readonly<{ flags: F.Ruleset["flags"]; now: number }>): Change => ({
  same: (held) => sameRules(held.flags, flags),
  next: (held) => ({ flags, faults: pruned({ faults: held.faults, now }) }),
});
// Replace the fault rules. The flags are carried forward as they are.
export const faultsChange = (faults: F.Ruleset["faults"]): Change => ({ same: (held) => sameFaults(held.faults, faults), next: (held) => ({ flags: held.flags, faults }) });
const touchedBy = (told: readonly Told[]): Touched => told.flatMap((t) => t.touched);

// Store a ruleset the replicas agreed on to all three, and judge by what each then holds.
const settle = async (ctx: Ctx, target: F.Ruleset): Promise<Write> => {
  const stored = answered(await Promise.all(REPLICAS.map((replica) => storeTo(ctx, replica, target))));
  const held = stored.map((s) => s.reply.ruleset);
  const greater = F.newest(held.filter((r) => F.newer(r, target)));
  const written: Written = greater.t === "some" ? { t: "lost", current: greater.value } : held.filter(holds(target)).length >= MAJORITY ? { t: "written", ruleset: target } : { t: "unavailable" };
  return { written, touched: touchedBy(stored) };
};

// One step of the agreement, asked of all three: the replies of those that answered.
type Step = Readonly<{ ctx: Ctx; ballot: F.Ballot; ruleset: F.Ruleset }>;
const prepare = async ({ ctx, ballot, ruleset }: Step): Promise<readonly Told[]> =>
  answered(await Promise.all(REPLICAS.map((replica) => tell({ ctx, replica, site: replica.site, message: { t: "prepare", version: ruleset.version, ballot } }))));
const accept = async ({ ctx, ballot, ruleset }: Step): Promise<readonly Told[]> =>
  answered(await Promise.all(REPLICAS.map((replica) => tell({ ctx, replica, site: replica.site, message: { t: "accept", ballot, ruleset } }))));
const granted = (told: readonly Told[]): readonly Told[] => told.filter((t) => t.reply.granted);

// A step that fewer than two replicas granted. A replica already holds that version: another change is that
// version. `surely`: no replica accepted this change and none will (nothing was proposed yet, or all three
// answered and refused), so if a greater ballot was the reason, the change is known not to be written.
type Refused = Readonly<{ replies: readonly Told[]; ballot: F.Ballot; version: number; surely: boolean }>;
const refusal = ({ replies, ballot, version, surely }: Refused): Written => {
  const ahead = F.newest(replies.map((r) => r.reply.ruleset).filter((held) => held.version >= version));
  const outranked = replies.some((r) => F.outranks(r.reply.promised, ballot));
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
  const proposed = F.proposalFor(mine, somes(promises.map((p) => p.reply.accepted)));
  const accepted = promised ? await accept({ ctx, ballot, ruleset: proposed }) : [];
  const agreed = granted(accepted).length >= MAJORITY;
  const settled: Write = agreed ? await settle(ctx, proposed) : { written: { t: "unavailable" }, touched: [] };
  const written: Written = !promised
    ? refusal({ replies: prepared, ballot, version: mine.version, surely: true })
    : !agreed
      ? refusal({ replies: accepted, ballot, version: mine.version, surely: accepted.length === REPLICAS.length && granted(accepted).length === 0 })
      : settled.written.t === "written" && !(sameRules(proposed.flags, mine.flags) && sameFaults(proposed.faults, mine.faults))
        ? { t: "lost", current: proposed }
        : settled.written;
  return { written, touched: [...touchedBy(prepared), ...touchedBy(accepted), ...settled.touched] };
};

// A replace of one section on top of the version the operator read. `change_id` is fresh for every request.
// A retry of a write that happened finds its own document current, one version on, and settles that one
// again instead of writing a second time.
// `if_version` none: on top of whatever is current (the kill switch, which has no version to name). Then a
// ruleset that already is what the change asks for is answered as written, and nothing is sent.
export const writeRuleset = async ({ ctx, if_version, change, change_id }: Readonly<{ ctx: Ctx; if_version: Option<number>; change: Change; change_id: string }>): Promise<Write> => {
  const before = await askReplicas(ctx);
  const current = heldBy(before).length >= MAJORITY ? chosenOf(before) : none;
  const found = map(current, (held) => {
    const same = change.same(held);
    return { held, precondition: getOr<F.Precondition | "held">(map(if_version, (version) => F.precondition({ if_version: version, held_version: held.version, same })), same ? "held" : "apply") };
  });
  const apply = async (held: F.Ruleset): Promise<Write> => {
    // A replica that is behind takes no part in the agreement on the next version: bring it up first.
    await Promise.all(lagging(before, held).map((replica) => storeTo(ctx, replica, held)));
    const round = 1 + Math.max(0, ...somes(before.map((a) => a.promised)).map((ballot) => ballot.round));
    return agree({ ctx, round, mine: { version: held.version + 1, change_id, ...change.next(held) } });
  };
  const settled: Write =
    found.t === "none"
      ? { written: { t: "unavailable" }, touched: [] }
      : found.value.precondition === "stale"
        ? { written: { t: "stale", current: found.value.held }, touched: [] }
        : found.value.precondition === "held"
          ? { written: { t: "written", ruleset: found.value.held }, touched: [] }
          : found.value.precondition === "replay"
            ? await settle(ctx, found.value.held)
            : await apply(found.value.held);
  return { written: settled.written, touched: distinct([...before.flatMap((a) => a.touched), ...settled.touched]) };
};

// ---- the kill switch (docs/chaos.md) ---------------------------------------------------------------------
// Clear every fault rule: one agreed write of the ruleset with an empty section, on top of whatever is current,
// so it needs no version from the caller and two of the three replicas are enough. Safe to send again: once
// the section is empty there is nothing to write. A write that lost to another writer is tried again on top
// of that writer's ruleset, a bounded number of times; none: it could not be done now, send it again.
const KILL_TRIES = 3;
export type Killed = Readonly<{ ruleset: Option<F.Ruleset>; tries: number; touched: Touched }>;
const killing = async ({ ctx, tries, touched }: Readonly<{ ctx: Ctx; tries: number; touched: Touched }>): Promise<Killed> => {
  const write = await writeRuleset({ ctx, if_version: none, change: faultsChange([]), change_id: crypto.randomUUID() });
  const spent = distinct([...touched, ...write.touched]);
  return write.written.t === "written" ? { ruleset: some(write.written.ruleset), tries, touched: spent } : tries >= KILL_TRIES ? { ruleset: none, tries, touched: spent } : killing({ ctx, tries: tries + 1, touched: spent });
};
export const killFaults = (ctx: Ctx): Promise<Killed> => killing({ ctx, tries: 1, touched: [] });
