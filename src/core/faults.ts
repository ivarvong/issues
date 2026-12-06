// Fault rules: what an operator may ask to be injected into this service's own calls, for whom, and until
// when; and how one call is decided. Pure: no I/O, no clock, no randomness (`now` and `random` are given).
// docs/chaos.md is the manual.
//
// The rules are a section of the global flag ruleset (core/flags.ts `Ruleset.faults`), so they are written by
// the same agreement, read through the same cache, and gone when that record cannot be read. The replicas
// carry them without reading them: only this file gives them a meaning.
//
// Deciding is two steps, so that the first is done once per unit of work and its result can travel:
//   armedFor   which rules apply to this request (not expired, aimed at it, drawn for its unit)
//   faultFor   which of those, if any, applies to this one attempt of this one call
// `decideFault` is the two together.
import type { Decoder } from "./decode.ts";
import { anything, array, bool, canonical, int, maybe, num, object, oneOf, record, str } from "./decode.ts";
import type { Context, Invalid } from "./flags.ts";
import { exactIssue, exactNamespace, inRollout } from "./flags.ts";
import * as names from "./names.ts";
import type { Option } from "./option.ts";
import { andThen, getOr, head, lookup, map, none, option, some, somes } from "./option.ts";
import type { Result } from "./types.ts";
import { err, ok } from "./types.ts";
import { MAX_ATTEMPTS } from "../rpc/policy.ts";
import type { Fault } from "../rpc/protocol.ts";
import { faultOf } from "../rpc/protocol.ts";

// ---- where a call is made from -------------------------------------------------------------------------
// Every call that leaves an invocation is named by its site (src/rpc.ts `door`). A library-based object's
// calls (docs/rpc.md) also have an object and a message kind, and can be faulted at the object too.
export const REPLICA_SITES = ["flags.replica.0", "flags.replica.1", "flags.replica.2"] as const;
export type ReplicaSite = (typeof REPLICA_SITES)[number];
export const SITES = ["shard.put", "shard.read", "shard.pool", "entity", "config", "config.source", "config.ask", "config.purge", "stream.send", "list", "flags", "overrides", ...REPLICA_SITES, "flags.store"] as const;
export type Site = (typeof SITES)[number];
const LIBRARY_SITES: readonly Site[] = [...REPLICA_SITES, "flags.store"];
const LIBRARY_OBJECTS: readonly string[] = ["FlagReplicaDO"];

export const FAULT_LIMITS = {
  rules: 16, // in the whole section
  bytes: 8 * 1024, // the section, encoded
  names: 16, // accounts, namespaces or issues in one rule's target
  delay_ms: 10_000,
  horizon_ms: 3_600_000, // how far ahead a rule may expire, at the time it is written
} as const;
// Why a rule exists. Enumerated: a rule carries no free text.
export const NOTE_CODES = ["chaos_experiment", "game_day", "incident_reproduction", "verification"] as const;
export type NoteCode = (typeof NOTE_CODES)[number];
export const INTERNAL = "internal-";
export const internal = (account: string): boolean => account.startsWith(INTERNAL);

// ---- a rule ------------------------------------------------------------------------------------------------
const SIDES = ["client", "server"] as const;
export type Side = (typeof SIDES)[number];
// `side`: where the fault is injected, the caller or the object. `site`, `object`, `message_kind`, `attempt`:
// each narrows the calls it applies to, and one that is not given narrows nothing. At least one of `site` and
// `object` is given. `message_kind` is a library message's kind, or a config read's kind (`namespace`,
// `revocations`, ...). `attempt`: 1 is the first send; a hedge or a retry is 2, and a retry after a hedge 3.
export type Where = Readonly<{ side: Side; site: Option<Site>; object: Option<string>; message_kind: Option<string>; attempt: Option<number> }>;
// Whose requests. An empty list narrows nothing; `accounts` empty is every account, and with every list empty
// the rule also applies to calls made for no request at all (the ruleset's own cached route). `percentage` of
// the units aimed at are drawn, the same ones for as long as the rule stands (the unit is the most specific
// name the request has: account, account/namespace or account/namespace/key). `per_attempt`: drawn again,
// at random, for every attempt of every call.
export type Target = Readonly<{ accounts: readonly string[]; namespaces: readonly string[]; issues: readonly string[]; percentage: number; per_attempt: boolean }>;
// `widened`: without it every account named must be an internal one (`internal-…`), and one must be named.
// `expires_at`: ISO 8601 with a zone. A rule is ignored from that moment on, wherever a copy of it is held.
export type FaultRule = Readonly<{ id: string; fault: Fault; where: Where; target: Target; widened: boolean; expires_at: string; note_code: NoteCode }>;

// As stored and as an operator writes it: a field that narrows nothing, or is false, may be left out.
const whereOf: Decoder<Where> = object({ side: oneOf(SIDES), site: maybe(oneOf(SITES)), object: maybe(str), message_kind: maybe(str), attempt: maybe(int) });
const targetOf: Decoder<Target> = (u) =>
  map(object({ accounts: array(str), namespaces: maybe(array(str)), issues: maybe(array(str)), percentage: num, per_attempt: maybe(bool) })(u), (given) => ({
    accounts: given.accounts,
    namespaces: getOr(given.namespaces, []),
    issues: getOr(given.issues, []),
    percentage: given.percentage,
    per_attempt: getOr(given.per_attempt, false),
  }));
export const faultRuleOf: Decoder<FaultRule> = (u) =>
  map(object({ id: str, fault: faultOf, where: whereOf, target: targetOf, widened: maybe(bool), expires_at: str, note_code: oneOf(NOTE_CODES) })(u), (given) => ({ ...given, widened: getOr(given.widened, false) }));
// The rules a stored section holds, as far as this code can read them. One it cannot read (written by newer
// code) is not a rule here: it injects nothing.
export const rulesIn = (faults: readonly unknown[]): readonly FaultRule[] => somes(faults.map(faultRuleOf));

const whereJson = (where: Where): unknown => ({
  side: where.side,
  ...(where.site.t === "some" ? { site: where.site.value } : {}),
  ...(where.object.t === "some" ? { object: where.object.value } : {}),
  ...(where.message_kind.t === "some" ? { message_kind: where.message_kind.value } : {}),
  ...(where.attempt.t === "some" ? { attempt: where.attempt.value } : {}),
});
// One spelling per rule: what is stored, and what an operator is shown.
export const ruleJson = (rule: FaultRule): unknown => ({ id: rule.id, fault: rule.fault, where: whereJson(rule.where), target: rule.target, widened: rule.widened, expires_at: rule.expires_at, note_code: rule.note_code });

// ---- expiry ------------------------------------------------------------------------------------------------
// An ISO 8601 time with a zone, as milliseconds since the epoch, read here because core code has no clock and
// no `Date`. none: not such a time, or not a real one (a 30th of February, a 25th hour).
const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const leap = (year: number): boolean => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
const daysIn = ({ year, month }: Readonly<{ year: number; month: number }>): number => getOr(head([31, leap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31].slice(month - 1)), 0);
// Days from 1970-01-01 to a date of the Gregorian calendar (the usual count by 400-year eras, years from March).
const daysTo = ({ year, month, day }: Readonly<{ year: number; month: number; day: number }>): number => {
  const from_march = month > 2 ? year : year - 1;
  const era = Math.floor(from_march / 400);
  const year_of_era = from_march - era * 400;
  const day_of_year = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1;
  return era * 146_097 + year_of_era * 365 + Math.floor(year_of_era / 4) - Math.floor(year_of_era / 100) + day_of_year - 719_468;
};
export const instantOf = (text: string): Option<number> =>
  andThen(option(ISO.exec(text)), (found) => {
    const part = (index: number): string => getOr(option(found[index]), "");
    const whole = (index: number): number => Number(part(index));
    const date = { year: whole(1), month: whole(2), day: whole(3) };
    const time = { hour: whole(4), minute: whole(5), second: whole(6) };
    const zone = { hours: whole(9), minutes: whole(10) };
    const real = date.month >= 1 && date.month <= 12 && date.day >= 1 && date.day <= daysIn(date) && time.hour < 24 && time.minute < 60 && time.second < 60 && zone.hours < 24 && zone.minutes < 60;
    const offset_ms = (part(8) === "-" ? -1 : 1) * (zone.hours * 60 + zone.minutes) * 60_000;
    return real ? some(daysTo(date) * 86_400_000 + ((time.hour * 60 + time.minute) * 60 + time.second) * 1_000 + Number(part(7).padEnd(3, "0").slice(0, 3)) - offset_ms) : none;
  });
// none: no end time can be read, and then the rule is never in force.
export const expiryOf = (rule: FaultRule): Option<number> => instantOf(rule.expires_at);
export const live = ({ rule, now }: Readonly<{ rule: FaultRule; now: number }>): boolean => getOr(map(expiryOf(rule), (at) => now < at), false);
// What a write carries forward: the rules still in force. An expired rule, or one this code cannot read, is dropped.
export const pruned = ({ faults, now }: Readonly<{ faults: readonly unknown[]; now: number }>): readonly unknown[] =>
  faults.filter((raw) => getOr(map(faultRuleOf(raw), (rule) => live({ rule, now })), false));

// ---- deciding ----------------------------------------------------------------------------------------------
// One attempt of one call, as the place that makes it knows it. `object` and `message_kind` are "" where the
// call has none.
export type Call = Readonly<{ side: Side; site: string; object: string; message_kind: string; attempt: number }>;
// A rule that applies to a unit of work: what is left to decide per call. `chance`: percent, 100 unless the
// rule draws per attempt. This is what travels with a request into the objects it calls.
export type Armed = Readonly<{ rule: string; fault: Fault; where: Where; chance: number }>;
export type Injection = Readonly<{ rule: string; fault: Fault }>;

const within = ({ allowed, name }: Readonly<{ allowed: readonly string[]; name: Option<string> }>): boolean => allowed.length === 0 || getOr(map(name, (held) => allowed.includes(held)), false);
const issueOf = (context: Context): Option<string> => andThen(context.namespace, (namespace) => map(context.issue_key, (key) => `${namespace}/${key}`));
// none: a call made for no request. Only a rule that names nobody is aimed at it.
const aimed = ({ target, context }: Readonly<{ target: Target; context: Option<Context> }>): boolean =>
  context.t === "some"
    ? within({ allowed: target.accounts, name: some(context.value.account) }) && within({ allowed: target.namespaces, name: context.value.namespace }) && within({ allowed: target.issues, name: issueOf(context.value) })
    : target.accounts.length + target.namespaces.length + target.issues.length === 0;
const unitOf = (context: Option<Context>): string =>
  getOr(map(context, (held) => [held.account, ...somes([held.namespace]), ...somes([andThen(held.namespace, () => held.issue_key)])].join("/")), "system");
// The same bucket as a flag's percentage (core/flags.ts `inRollout`), keyed by the rule: a unit is in or out
// for as long as the rule stands, so a call that is sent again meets the same decision.
const drawn = ({ rule, context }: Readonly<{ rule: FaultRule; context: Option<Context> }>): boolean =>
  rule.target.per_attempt ? rule.target.percentage > 0 : inRollout({ flag: rule.id, rule: { percentage: rule.target.percentage, salt: "" }, unit_value: unitOf(context) });

type Asked = Readonly<{ rules: readonly FaultRule[]; now: number; context: Option<Context> }>;
export const armedFor = ({ rules, now, context }: Asked): readonly Armed[] =>
  rules
    .filter((rule) => live({ rule, now }) && aimed({ target: rule.target, context }) && drawn({ rule, context }))
    .map((rule) => ({ rule: rule.id, fault: rule.fault, where: rule.where, chance: rule.target.per_attempt ? rule.target.percentage : 100 }));
// A rule attached to one request by name (the X-Fault header): its target is not consulted, its expiry is.
export const armedByName = ({ rules, now, id }: Readonly<{ rules: readonly FaultRule[]; now: number; id: string }>): readonly Armed[] =>
  rules.filter((rule) => rule.id === id && live({ rule, now })).map((rule) => ({ rule: rule.id, fault: rule.fault, where: rule.where, chance: 100 }));

const meets = ({ where, call }: Readonly<{ where: Where; call: Call }>): boolean =>
  where.side === call.side &&
  getOr(map(where.site, (site) => site === call.site), true) &&
  getOr(map(where.object, (held) => held === call.object), true) &&
  getOr(map(where.message_kind, (kind) => kind === call.message_kind), true) &&
  getOr(map(where.attempt, (attempt) => attempt === call.attempt), true);
// The first armed rule that applies to this attempt. `random`: uniform in [0, 1), asked only for a rule that
// draws per attempt.
export const faultFor = ({ armed, call, random }: Readonly<{ armed: readonly Armed[]; call: Call; random: () => number }>): Option<Injection> =>
  map(head(armed.filter((one) => meets({ where: one.where, call }) && (one.chance >= 100 || random() * 100 < one.chance))), (one) => ({ rule: one.rule, fault: one.fault }));
// `named`: the rule a request asked for by name, if it may.
export const decideFault = ({ rules, now, context, named, call, random }: Asked & Readonly<{ named: Option<string>; call: Call; random: () => number }>): Option<Injection> =>
  faultFor({ armed: [...getOr(map(named, (id) => armedByName({ rules, now, id })), []), ...armedFor({ rules, now, context })], call, random });

// As it travels in an RPC argument (the field `faults`). An argument without it, or with one that does not
// decode, arms nothing.
const armedOf: Decoder<Armed> = object({ rule: str, fault: faultOf, where: whereOf, chance: num });
export const armedJson = (armed: Armed): unknown => ({ rule: armed.rule, fault: armed.fault, where: whereJson(armed.where), chance: armed.chance });
export const armedIn = (argument: unknown): readonly Armed[] => getOr(andThen(object({ faults: maybe(array(armedOf)) })(argument), (given) => given.faults), []);

// ---- what an operator may write ------------------------------------------------------------------------
const quoted = (name: string): string => name.replaceAll(/[^A-Za-z0-9_./-]/g, "?").slice(0, 80);
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const KIND = /^[a-z][a-z_.]{0,31}$/;
// The known fields of a rule and of each object inside it. A field this code does not know is refused by name.
const KNOWN: readonly Readonly<{ at: readonly string[]; fields: readonly string[] }>[] = [
  { at: [], fields: ["id", "fault", "where", "target", "widened", "expires_at", "note_code"] },
  { at: ["fault"], fields: ["t", "ms"] },
  { at: ["where"], fields: ["side", "site", "object", "message_kind", "attempt"] },
  { at: ["target"], fields: ["accounts", "namespaces", "issues", "percentage", "per_attempt"] },
];
const unknownField = (raw: unknown): Option<string> =>
  head(
    KNOWN.flatMap(({ at, fields }) => {
      const held = at.reduce<Option<unknown>>((inner, key) => andThen(andThen(inner, record(anything)), (given) => lookup(given, key)), some(raw));
      return getOr(map(andThen(held, record(anything)), (given) => Object.keys(given).filter((key) => !fields.includes(key)).map((key) => [...at, key].join("."))), []);
    }),
  );

const library = (where: Where): boolean => where.object.t === "some" || getOr(map(where.site, (site) => LIBRARY_SITES.includes(site)), false);
const exactAccount = (name: string): boolean => getOr(map(names.account(name), (folded) => folded === name), false);
const percentageOk = (percentage: number): boolean => percentage >= 0 && percentage <= 100 && Math.abs(percentage * 100 - Math.round(percentage * 100)) < 1e-6;
const listOk = ({ list, good }: Readonly<{ list: readonly string[]; good: (name: string) => boolean }>): boolean => list.length <= FAULT_LIMITS.names && list.every(good) && new Set(list).size === list.length;
// What is wrong with a rule that decoded. Empty: it may be written.
const problemsOf = ({ rule, now }: Readonly<{ rule: FaultRule; now: number }>): readonly string[] => {
  const { fault, where, target } = rule;
  const expires = expiryOf(rule);
  return [
    { wrong: !ID.test(rule.id), say: "`id` is 1 to 64 characters from a-z 0-9 . _ -, starting with a letter or a digit" },
    { wrong: fault.t === "delay" && (fault.ms < 1 || fault.ms > FAULT_LIMITS.delay_ms), say: `a delay is from 1 to ${FAULT_LIMITS.delay_ms} ms` },
    { wrong: where.site.t === "none" && where.object.t === "none", say: "`where` names a `site`, an `object`, or both" },
    { wrong: where.object.t === "some" && !LIBRARY_OBJECTS.includes(where.object.value), say: `\`where.object\` is one of ${LIBRARY_OBJECTS.join(", ")}` },
    { wrong: where.object.t === "some" && where.site.t === "some" && !LIBRARY_SITES.includes(where.site.value), say: `with \`where.object\`, \`where.site\` is one of ${LIBRARY_SITES.join(", ")}` },
    { wrong: where.side === "server" && where.object.t === "none", say: "a fault at the object (`side: server`) names `where.object`: only a library-based object can take one" },
    { wrong: where.side === "server" && fault.t === "stall", say: "a stall is the caller's fault to inject (`side: client`)" },
    { wrong: !library(where) && (fault.t === "unsupported" || fault.t === "reply_lost"), say: "`unsupported` and `reply_lost` are for calls to a library-based object" },
    { wrong: getOr(map(where.message_kind, (kind) => !KIND.test(kind)), false), say: "`where.message_kind` is 1 to 32 characters from a-z _ ." },
    { wrong: getOr(map(where.attempt, (attempt) => attempt < 1 || attempt > MAX_ATTEMPTS), false), say: `\`where.attempt\` is from 1 to ${MAX_ATTEMPTS}` },
    { wrong: !listOk({ list: target.accounts, good: exactAccount }), say: `\`target.accounts\` is at most ${FAULT_LIMITS.names} distinct account names in lower case` },
    { wrong: !listOk({ list: target.namespaces, good: exactNamespace }), say: `\`target.namespaces\` is at most ${FAULT_LIMITS.names} distinct namespace names in lower case` },
    { wrong: !listOk({ list: target.issues, good: exactIssue }), say: `\`target.issues\` is at most ${FAULT_LIMITS.names} distinct "{namespace}/{key}" in lower case` },
    { wrong: !percentageOk(target.percentage), say: "`target.percentage` is a number from 0 to 100 with at most two decimals" },
    { wrong: !rule.widened && (target.accounts.length === 0 || !target.accounts.every(internal)), say: `every account in \`target.accounts\` starts with \`${INTERNAL}\`, and at least one is named, unless the rule says \`widened: true\`` },
    { wrong: expires.t === "none", say: "`expires_at` is an ISO 8601 time with a zone, such as 2026-12-06T14:30:00Z" },
    { wrong: getOr(map(expires, (at) => at <= now), false), say: "`expires_at` is in the future" },
    { wrong: getOr(map(expires, (at) => at > now + FAULT_LIMITS.horizon_ms), false), say: `\`expires_at\` is at most ${FAULT_LIMITS.horizon_ms / 60_000} minutes ahead` },
  ].flatMap((check) => (check.wrong ? [check.say] : []));
};

const refused = ({ reason, message }: Invalid): Result<never, Invalid> => err({ reason, message });
const ruleFrom = ({ raw, now }: Readonly<{ raw: unknown; now: number }>): Result<FaultRule, Invalid> => {
  const extra = unknownField(raw);
  const rule = faultRuleOf(raw);
  const id = getOr(map(rule, (held) => quoted(held.id)), "?");
  const problem = andThen(rule, (held) => head(problemsOf({ rule: held, now })));
  return extra.t === "some"
    ? refused({ reason: "unknown field", message: `unknown field \`${quoted(extra.value)}\` in a fault rule` })
    : rule.t === "none"
      ? refused({ reason: "rule malformed", message: `a fault rule is { id, fault: { t: ${["delay", "stall", "transient", "overloaded", "fatal", "unsupported", "reply_lost"].join(" | ")} }, where: { side, site or object }, target: { accounts, percentage }, expires_at, note_code: ${NOTE_CODES.join(" | ")} }` })
      : problem.t === "some"
        ? refused({ reason: "rule refused", message: `fault rule \`${id}\`: ${problem.value}` })
        : ok(rule.value);
};
// The `faults` of a PUT /v1/faults body: every rule sound and not yet expired, ids distinct, the section
// within its bounds. Answers the section as it is stored.
export const faultsFrom = ({ given, now }: Readonly<{ given: unknown; now: number }>): Result<readonly unknown[], Invalid> => {
  const raws = array(anything)(given);
  const made = getOr(map(raws, (list) => list.map((raw) => ruleFrom({ raw, now }))), []);
  const failed = head(made.flatMap((one) => (one.t === "err" ? [one] : [])));
  const stored = made.flatMap((one) => (one.t === "ok" ? [one.value] : []));
  return raws.t === "none"
    ? refused({ reason: "faults is not a list", message: "`faults` must be a list of fault rules" })
    : failed.t === "some"
      ? failed.value
      : stored.length > FAULT_LIMITS.rules
        ? refused({ reason: "too many rules", message: `at most ${FAULT_LIMITS.rules} fault rules` })
        : new Set(stored.map((rule) => rule.id)).size < stored.length
          ? refused({ reason: "rule id repeated", message: "every fault rule has its own `id`" })
          : canonical(stored.map(ruleJson)).length > FAULT_LIMITS.bytes
            ? refused({ reason: "too large", message: `the fault rules are at most ${FAULT_LIMITS.bytes} bytes encoded` })
            : ok(stored.map(ruleJson));
};
