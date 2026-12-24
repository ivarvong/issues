// Feature flags for this service: the registry, the two stored records, how a flag is decided, how a
// replica takes a store, and what an operator may write. Pure: no I/O, no clock, no randomness.
//
// Code is the source of truth for which flags exist (REGISTRY). Two records say how they are set:
//   the global ruleset     one for the whole service: a percentage and a salt per flag
//   an account's overrides one per account: exact names switched on or off
// Most specific wins: this issue, then this namespace, then this account, then the percentage, then the
// registry's default. A record that is missing only removes its steps. `decide` is total: it always
// answers a boolean and never throws.
import type { Decoder } from "./decode.ts";
import { anything, array, bool, int, maybe, num, object, optionOf, record, slotAt, str } from "./decode.ts";
import * as names from "./names.ts";
import type { Option } from "./option.ts";
import { andThen, getOr, head, lookup, map, none, some, somes } from "./option.ts";
import type { Result } from "./types.ts";
import { err, ok } from "./types.ts";
import type { Protocol } from "../rpc/protocol.ts";

// ---- the registry ------------------------------------------------------------------------------------

// What a percentage rolls out over: whole accounts, namespaces, or single issues.
export type Unit = "account" | "namespace" | "issue";
type Entry = Readonly<{ unit: Unit; default: boolean }>;
export const REGISTRY = {
  // false: the gateway's read of an issue object is not hedged (a retryable failure is still sent once more).
  hedge_entity_reads: { unit: "account", default: true },
  // false: an issue write does not wait for its index put to be acknowledged before it answers.
  index_await_put: { unit: "issue", default: true },
} as const satisfies Readonly<Record<string, Entry>>;
export type FlagName = keyof typeof REGISTRY;
export const FLAG_NAMES: readonly FlagName[] = ["hedge_entity_reads", "index_await_put"];
export const flagName = (raw: string): Option<FlagName> => head(FLAG_NAMES.filter((name) => name === raw));
// The registry as an operator sees it.
export const registryJson = (): readonly Readonly<{ name: FlagName; unit: Unit; default: boolean }>[] => FLAG_NAMES.map((name) => ({ name, unit: REGISTRY[name].unit, default: REGISTRY[name].default }));

export const FLAG_LIMITS = {
  ruleset_bytes: 256 * 1024, // the global ruleset, encoded
  overrides_bytes: 16 * 1024, // one account's overrides, encoded
  override_issues: 100, // issue entries per flag in one account's overrides
  salt: 64, // characters
} as const;

// ---- the records -------------------------------------------------------------------------------------

// `percentage`: 0 to 100 with at most two decimals. `salt`: changing it draws a different set of units.
export type Rule = Readonly<{ percentage: number; salt: string }>;
// Keyed by flag name. A name the registry does not hold is carried and never looked up (see `decide`).
// `faults`: the fault rules (core/faults.ts, docs/chaos.md), a section of this record so that they are written
// by the same agreement, read through the same cache, and gone when the record cannot be read. This file and
// the replicas carry the section without reading it: only core/faults.ts gives a rule a meaning.
export type Ruleset = Readonly<{ version: number; change_id: string; flags: Readonly<Record<string, Rule>>; faults: readonly unknown[] }>;
// What a replica that was never written holds: every flag at its default, and no fault rule.
export const EMPTY_RULESET: Ruleset = { version: 0, change_id: "", flags: {}, faults: [] };

// `namespaces`: by namespace name. `issues`: by "namespace/key". Exact names only, no patterns.
export type Override = Readonly<{ account: Option<boolean>; namespaces: Readonly<Record<string, boolean>>; issues: Readonly<Record<string, boolean>> }>;
export type Overrides = Readonly<{ version: number; flags: Readonly<Record<string, Override>> }>;
export const NO_OVERRIDES: Overrides = { version: 0, flags: {} };

// As stored and as sent. Deliberately loose about flag names: a record written by newer code, holding a
// flag this code does not know, still decodes, and the unknown name is simply never asked for.
const ruleOf: Decoder<Rule> = object({ percentage: num, salt: str });
export const rulesOf: Decoder<Readonly<Record<string, Rule>>> = record(ruleOf);
// A ruleset from before it had the section has no fault rules: that is an empty section, not an undecodable ruleset.
const sectionOf: Decoder<readonly unknown[]> = (u) => map(maybe(array(anything))(u), (given) => getOr(given, []));
export const rulesetOf: Decoder<Ruleset> = object({ version: int, change_id: str, flags: rulesOf, faults: sectionOf });
const overrideOf: Decoder<Override> = object({ account: maybe(bool), namespaces: record(bool), issues: record(bool) });
export const overrideFlagsOf: Decoder<Readonly<Record<string, Override>>> = record(overrideOf);
export const overridesOf: Decoder<Overrides> = object({ version: int, flags: overrideFlagsOf });

// The JSON form: an account-wide setting that is not given is left out.
const overrideJson = (o: Override): unknown => ({ ...(o.account.t === "some" ? { account: o.account.value } : {}), namespaces: o.namespaces, issues: o.issues });
export const overrideFlagsJson = (flags: Readonly<Record<string, Override>>): Readonly<Record<string, unknown>> => Object.fromEntries(Object.entries(flags).map(([name, o]) => [name, overrideJson(o)] as const));
export const overridesJson = (o: Overrides): unknown => ({ version: o.version, flags: overrideFlagsJson(o.flags) });

// Only what the registry holds: what an operator is shown, and so what a whole-document replace keeps.
const knownOnly = <V>(flags: Readonly<Record<string, V>>): Readonly<Record<string, V>> => Object.fromEntries(FLAG_NAMES.flatMap((name) => somes([map(lookup(flags, name), (v) => [name, v] as const)])));
export const knownRules = knownOnly<Rule>;
export const knownOverrides = knownOnly<Override>;

// ---- evaluation --------------------------------------------------------------------------------------

// FNV-1a, 32 bits, over the text's code units. Every input here is ASCII by construction (flag names, salts
// and folded account, namespace and key names), so a code unit is a byte.
const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
export const fnv1a32 = (text: string): number => Array.from(text, (c) => c.charCodeAt(0)).reduce((hash, code) => Math.imul(hash ^ code, FNV_PRIME) >>> 0, FNV_OFFSET);

// What a request is about. `issue_key` is only ever present together with `namespace`.
export type Context = Readonly<{ account_id: string; namespace: Option<string>; issue_key: Option<string> }>;

const issueOf = (c: Context): Option<string> => andThen(c.namespace, (namespace) => map(c.issue_key, (key) => `${namespace}/${key}`));
// The value a percentage is drawn over, for a flag's unit. none: the request is not about one.
const unitValue = (unit: Unit, c: Context): Option<string> => {
  switch (unit) {
    case "account":
      return some(c.account_id);
    case "namespace":
      return map(c.namespace, (namespace) => `${c.account_id}/${namespace}`);
    case "issue":
      return map(issueOf(c), (issue) => `${c.account_id}/${issue}`);
  }
};
// Hundredths of a percent, 0 to 10,000. A stored value outside the range is clamped, never an error.
const threshold = (percentage: number): number => Math.min(10_000, Math.max(0, Math.round(percentage * 100)));
// A unit is in when its bucket is under the threshold. The bucket does not depend on the percentage, so
// raising a percentage only ever adds units.
export const inRollout = ({ flag, rule, unit_value }: Readonly<{ flag: string; rule: Rule; unit_value: string }>): boolean => fnv1a32(`${flag}:${rule.salt}:${unit_value}`) % 10_000 < threshold(rule.percentage);

export type Asked = Readonly<{ flag: FlagName; ruleset: Option<Ruleset>; overrides: Option<Overrides>; context: Context }>;
export const decide = ({ flag, ruleset, overrides, context }: Asked): boolean => {
  const override = andThen(overrides, (o) => lookup(o.flags, flag));
  const steps: readonly Option<boolean>[] = [
    andThen(override, (o) => andThen(issueOf(context), (issue) => lookup(o.issues, issue))),
    andThen(override, (o) => andThen(context.namespace, (namespace) => lookup(o.namespaces, namespace))),
    andThen(override, (o) => o.account),
    andThen(andThen(ruleset, (r) => lookup(r.flags, flag)), (rule) => map(unitValue(REGISTRY[flag].unit, context), (unit_value) => inRollout({ flag, rule, unit_value }))),
  ];
  return getOr(head(somes(steps)), REGISTRY[flag].default);
};

// Every flag, decided once for one request: plain data, passed down.
export type Decisions = Readonly<Record<FlagName, boolean>>;
export const decideAll = (asked: Omit<Asked, "flag">): Decisions => ({
  hedge_entity_reads: decide({ ...asked, flag: "hedge_entity_reads" }),
  index_await_put: decide({ ...asked, flag: "index_await_put" }),
});
export const DEFAULT_DECISIONS: Decisions = { hedge_entity_reads: REGISTRY.hedge_entity_reads.default, index_await_put: REGISTRY.index_await_put.default };

// ---- the replica's store rule ------------------------------------------------------------------------

// (version, change_id), compared in that order. Only a ruleset that the replicas agreed on is ever stored
// (below), and they agree on one per version, so in practice the version decides. The change id still
// breaks a tie, so that replicas converge whatever they are handed.
export const newer = (a: Ruleset, b: Ruleset): boolean => a.version > b.version || (a.version === b.version && a.change_id > b.change_id);
// A replica keeps the greater of what it holds and what it is offered. Idempotent, commutative and
// associative: stores may be lost, repeated or arrive in any order, and replicas that have seen the same
// offers hold the same ruleset.
export const storeStep = (held: Ruleset, offered: Ruleset): Ruleset => (newer(offered, held) ? offered : held);
export const newest = (rulesets: readonly Ruleset[]): Option<Ruleset> => rulesets.reduce<Option<Ruleset>>((best, r) => some(best.t === "some" ? storeStep(best.value, r) : r), none);

// ---- one agreement per version -----------------------------------------------------------------------
// Which ruleset becomes version n + 1 is agreed by the replicas before any of them stores it: single-decree
// Paxos, once per version (docs/flags.md has the argument). A writer first asks for promises under its
// ballot, then asks for its ruleset to be accepted, and stores it only once two of three have accepted it.
// What a replica has merely accepted is not what it holds: a read never shows it.

// `round`: one more than the greatest the writer saw promised. `writer`: the write's change id, which makes
// every ballot distinct. Compared in that order.
export type Ballot = Readonly<{ round: number; writer: string }>;
export const NO_BALLOT: Ballot = { round: 0, writer: "" };
const atLeast = (a: Ballot, b: Ballot): boolean => a.round > b.round || (a.round === b.round && a.writer >= b.writer);
export const outranks = (a: Ballot, b: Ballot): boolean => !atLeast(b, a);
// A ruleset a replica has accepted, and the ballot it was accepted under.
export type Accepted = Readonly<{ ballot: Ballot; ruleset: Ruleset }>;
// The agreement on one version, as one replica knows it: the greatest ballot it has promised or accepted
// under, and the last ruleset it accepted.
export type Proposal = Readonly<{ version: number; promised: Ballot; accepted: Option<Accepted> }>;
export type Replica = Readonly<{ held: Ruleset; proposal: Proposal }>;
// The only agreement still open at a replica is the one on the version after the one it holds. Whatever it
// knows about another version is over: that version is held, or the replica is behind and takes no part.
export const openProposal = (replica: Replica): Proposal =>
  replica.proposal.version === replica.held.version + 1 ? replica.proposal : { version: replica.held.version + 1, promised: NO_BALLOT, accepted: none };
export const NEW_REPLICA: Replica = { held: EMPTY_RULESET, proposal: { version: 1, promised: NO_BALLOT, accepted: none } };

export const ballotOf: Decoder<Ballot> = object({ round: int, writer: str });
export const acceptedOf: Decoder<Accepted> = object({ ballot: ballotOf, ruleset: rulesetOf });

//   read     say what is held
//   prepare  promise to accept nothing under a lesser ballot, and say what was accepted already
//   accept   accept this ruleset, unless a greater ballot was promised since
//   store    hold this ruleset, which two replicas accepted (or which another replica already holds)
export type ReplicaMessage =
  | Readonly<{ t: "read" }>
  | Readonly<{ t: "prepare"; version: number; ballot: Ballot }>
  | Readonly<{ t: "accept"; ballot: Ballot; ruleset: Ruleset }>
  | Readonly<{ t: "store"; ruleset: Ruleset }>;
// `ruleset`: what the replica holds after the message. `promised`: the greatest ballot it has promised in the
// agreement on the next version. `granted`: the promise was made, the ruleset was accepted, or the ruleset was
// stored (a read is always granted). A message about a version that is not the open one is not granted. The
// same message again is granted again and changes nothing. `accepted`: what it has accepted for the next
// version, if anything; a read never shows it.
export type ReplicaReply = Readonly<{ ruleset: Ruleset; promised: Ballot; granted: boolean; accepted: Option<Accepted> }>;
export type ReplicaStep = Readonly<{ state: Replica; reply: ReplicaReply }>;
// A ruleset over the size cap is neither accepted nor stored: the operator API never sends one.
export const fits = (message: ReplicaMessage): boolean => message.t === "read" || message.t === "prepare" || JSON.stringify(message.ruleset.flags).length + JSON.stringify(message.ruleset.faults).length <= FLAG_LIMITS.ruleset_bytes;
const stepped = ({ state, message }: Readonly<{ state: Replica; message: ReplicaMessage }>): Readonly<{ state: Replica; granted: boolean }> => {
  const open = openProposal(state);
  switch (message.t) {
    case "read":
      return { state, granted: true };
    case "prepare": {
      const granted = message.version === open.version && atLeast(message.ballot, open.promised);
      return { state: granted ? { held: state.held, proposal: { ...open, promised: message.ballot } } : state, granted };
    }
    case "accept": {
      const granted = message.ruleset.version === open.version && atLeast(message.ballot, open.promised);
      return { state: granted ? { held: state.held, proposal: { version: open.version, promised: message.ballot, accepted: some({ ballot: message.ballot, ruleset: message.ruleset }) } } : state, granted };
    }
    case "store": {
      const held = storeStep(state.held, message.ruleset);
      return { state: held === state.held ? state : { held, proposal: state.proposal }, granted: held !== state.held };
    }
  }
};
// One step of a replica: pure, and every message is naturally idempotent.
export const replicaStep = ({ state, message }: Readonly<{ state: Replica; message: ReplicaMessage }>): ReplicaStep => {
  const next = fits(message) ? stepped({ state, message }) : { state, granted: false };
  const open = openProposal(next.state);
  return { state: next.state, reply: { ruleset: next.state.held, promised: open.promised, granted: next.granted, accepted: message.t === "read" ? none : open.accepted } };
};
// The replica's protocol: what crosses the wire to a FlagReplicaDO, and back (src/rpc, docs/rpc.md).
export const REPLICA_PROTOCOL: Protocol<ReplicaMessage, ReplicaReply> = {
  object: "FlagReplicaDO",
  idempotency: { read: "natural", prepare: "natural", accept: "natural", store: "natural" },
  fields: { read: {}, prepare: { version: int, ballot: ballotOf }, accept: { ballot: ballotOf, ruleset: rulesetOf }, store: { ruleset: rulesetOf } },
  reply: object({ ruleset: rulesetOf, promised: ballotOf, granted: bool, accepted: optionOf(acceptedOf) }),
};

// What a writer holding promises must ask the replicas to accept: the ruleset accepted under the greatest
// ballot among those the promising replicas reported, and its own only when they reported none. A ruleset
// that two replicas accepted is always among those reports, so it is the only one ever proposed again.
export const proposalFor = (mine: Ruleset, reported: readonly Accepted[]): Ruleset =>
  getOr(
    map(
      reported.reduce<Option<Accepted>>((best, a) => (best.t === "some" && atLeast(best.value.ballot, a.ballot) ? best : some(a)), none),
      (a) => a.ruleset,
    ),
    mine,
  );

// ---- what an operator may write ----------------------------------------------------------------------

// `reason`: fixed text for telemetry. `message`: for the operator; may quote a name they sent, made safe.
export type Invalid = Readonly<{ reason: string; message: string }>;
const quoted = (name: string): string => name.replaceAll(/[^A-Za-z0-9_./-]/g, "?").slice(0, 200);
const refused = (reason: string, message: string): Result<never, Invalid> => err({ reason, message });

type Entries<V> = readonly (readonly [string, V])[];
const entriesOf = (u: unknown): Option<Entries<unknown>> => map(record(anything)(u), (r) => Object.entries(r));
// The first refusal, or every value.
const collect = <V>(results: readonly Result<readonly [string, V], Invalid>[]): Result<Readonly<Record<string, V>>, Invalid> => {
  const failed = head(results.flatMap((r) => (r.t === "err" ? [r] : [])));
  return failed.t === "some" ? failed.value : ok(Object.fromEntries(results.flatMap((r) => (r.t === "ok" ? [r.value] : []))));
};
const unknownField = (fields: Entries<unknown>, known: readonly string[]): Option<string> => head(fields.map(([k]) => k).filter((k) => !known.includes(k)));
const strict = (fields: Entries<unknown>, known: readonly string[], where: string): Result<Readonly<Record<string, unknown>>, Invalid> =>
  getOr<Result<Readonly<Record<string, unknown>>, Invalid>>(
    map(unknownField(fields, known), (unknown) => refused("unknown field", `unknown field \`${quoted(unknown)}\` in ${where}. Known fields: ${known.join(", ")}`)),
    ok(Object.fromEntries(fields)),
  );
const registered = (name: string): Result<FlagName, Invalid> =>
  getOr(map(flagName(name), (flag): Result<FlagName, Invalid> => ok(flag)), refused("unknown flag", `unknown flag \`${quoted(name)}\`. Known flags: ${FLAG_NAMES.join(", ")}`));

// A declared field: missing, or present and of the right type. none: present and wrong (null included).
const field = <T>(given: Readonly<Record<string, unknown>>, key: string, d: Decoder<T>): Option<Option<T>> => {
  const held = slotAt(given, key);
  return held.t === "missing" ? some(none) : held.t === "value" ? map(d(held.value), some) : none;
};
// The fields of one flag's entry, strictly: an object, with known fields only.
type Fields = Result<Readonly<Record<string, unknown>>, Invalid>;
const fieldsOf = ({ name, u, known, shape }: Readonly<{ name: string; u: unknown; known: readonly string[]; shape: string }>): Fields =>
  getOr(
    map(entriesOf(u), (entries) => strict(entries, known, `flag \`${quoted(name)}\``)),
    refused("flag is not an object", `flag \`${quoted(name)}\` must be an object: ${shape}`),
  );

const PERCENTAGE = "must be a number from 0 to 100 with at most two decimals";
const SALT = `must be a string of at most ${FLAG_LIMITS.salt} characters from A-Z a-z 0-9 . _ -`;
const percentageOk = (p: number): boolean => p >= 0 && p <= 100 && Math.abs(p * 100 - Math.round(p * 100)) < 1e-6;
const saltOk = (s: string): boolean => s.length <= FLAG_LIMITS.salt && /^[A-Za-z0-9._-]*$/.test(s);
const ruleFrom = (name: string, u: unknown): Result<Rule, Invalid> => {
  const fields = fieldsOf({ name, u, known: ["percentage", "salt"], shape: '{ "percentage": 0 to 100, "salt": optional }' });
  const given = fields.t === "ok" ? fields.value : {};
  const percentage = andThen(field(given, "percentage", num), (p) => p);
  const salt = map(field(given, "salt", str), (s) => getOr(s, ""));
  return fields.t === "err"
    ? fields
    : percentage.t === "none" || !percentageOk(percentage.value)
      ? refused("percentage out of range", `\`percentage\` of flag \`${quoted(name)}\` ${PERCENTAGE}`)
      : salt.t === "none" || !saltOk(salt.value)
        ? refused("salt malformed", `\`salt\` of flag \`${quoted(name)}\` ${SALT}`)
        : ok({ percentage: percentage.value, salt: salt.value });
};
const sized = <V>(flags: Readonly<Record<string, V>>, encode: (flags: Readonly<Record<string, V>>) => unknown, bytes: number): Result<Readonly<Record<string, V>>, Invalid> =>
  // Every name and salt is ASCII (checked above), so the encoded length in characters is its length in bytes.
  JSON.stringify(encode(flags)).length <= bytes ? ok(flags) : refused("too large", `the document is at most ${bytes} bytes encoded`);

// Every entry of a `flags` object, each under a registry name. The first refusal, or all of them.
const flagsFrom = <V>(u: unknown, make: (name: string, value: unknown) => Result<V, Invalid>): Result<Readonly<Record<string, V>>, Invalid> =>
  getOr(
    map(entriesOf(u), (entries) =>
      collect(
        entries.map(([name, value]): Result<readonly [string, V], Invalid> => {
          const flag = registered(name);
          const made = make(name, value);
          return flag.t === "err" ? flag : made.t === "err" ? made : ok([flag.value, made.value] as const);
        }),
      ),
    ),
    refused("flags is not an object", "`flags` must be an object keyed by flag name"),
  );

// The `flags` of a PUT /v1/flags body: registry names only, each { percentage, salt? }.
export const rulesFrom = (u: unknown): Result<Readonly<Record<string, Rule>>, Invalid> => {
  const rules = flagsFrom(u, ruleFrom);
  return rules.t === "err" ? rules : sized(rules.value, (flags) => flags, FLAG_LIMITS.ruleset_bytes);
};

// A name as it is matched: already folded. A name in another casing would match nothing, so it is refused.
export const exactNamespace = (name: string): boolean => getOr(map(names.namespace(name), (folded) => folded === name), false);
export const exactIssue = (name: string): boolean => {
  const parts = name.split("/");
  const [namespace, key] = [parts.slice(0, 1).join(""), parts.slice(1).join("/")];
  return parts.length === 2 && exactNamespace(namespace) && getOr(map(names.key(key), (folded) => folded === key), false);
};
type Switches = Readonly<Record<string, boolean>>;
const switchesFrom = ({ given, what, good, rule }: Readonly<{ given: Readonly<Record<string, unknown>>; what: string; good: (name: string) => boolean; rule: string }>): Result<Switches, Invalid> => {
  const decoded = map(field(given, what, record(bool)), (switches) => getOr<Switches>(switches, {}));
  const bad = andThen(decoded, (d) => head(Object.keys(d).filter((name) => !good(name))));
  return decoded.t === "none"
    ? refused(`${what} malformed`, `\`${what}\` must be an object of true or false keyed by ${rule}`)
    : bad.t === "some"
      ? refused(`${what} name malformed`, `\`${quoted(bad.value)}\` in \`${what}\` must be ${rule}`)
      : ok(decoded.value);
};
const overrideFrom = (name: string, u: unknown): Result<Override, Invalid> => {
  const fields = fieldsOf({ name, u, known: ["account", "namespaces", "issues"], shape: '{ "account": optional true or false, "namespaces": {...}, "issues": {...} }' });
  const given = fields.t === "ok" ? fields.value : {};
  const account = field(given, "account", bool);
  const namespaces = switchesFrom({ given, what: "namespaces", good: exactNamespace, rule: "a namespace name in lower case" });
  const issues = switchesFrom({ given, what: "issues", good: exactIssue, rule: '"{namespace}/{key}" in lower case' });
  return fields.t === "err"
    ? fields
    : account.t === "none"
      ? refused("account malformed", `\`account\` of flag \`${quoted(name)}\` must be true or false`)
      : namespaces.t === "err"
        ? namespaces
        : issues.t === "err"
          ? issues
          : Object.keys(issues.value).length > FLAG_LIMITS.override_issues
            ? refused("too many issues", `flag \`${quoted(name)}\` names more than ${FLAG_LIMITS.override_issues} issues`)
            : ok({ account: account.value, namespaces: namespaces.value, issues: issues.value });
};
// The `flags` of a PUT /v1/accounts/{account}/flags body.
export const overridesFrom = (u: unknown): Result<Readonly<Record<string, Override>>, Invalid> => {
  const made = flagsFrom(u, overrideFrom);
  return made.t === "err" ? made : sized(made.value, overrideFlagsJson, FLAG_LIMITS.overrides_bytes);
};

// ---- a conditional whole-document write --------------------------------------------------------------

// What a write carrying `if_version` finds. `replay`: the document it asks for is already the current one,
// written one version after the one it names: this is a retry of a write that happened, and is answered
// as that write was.
export type Precondition = "apply" | "replay" | "stale";
export const precondition = ({ if_version, held_version, same }: Readonly<{ if_version: number; held_version: number; same: boolean }>): Precondition =>
  if_version === held_version ? "apply" : if_version === held_version - 1 && same ? "replay" : "stale";
