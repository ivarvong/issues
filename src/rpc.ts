// Every RPC has an explicit bound. The platform does not time calls out, so each call races a timer here,
// and the runtime's own retries are told to stop before we stop waiting (issue #1).
//
// Version skew: an object can run older or newer code than its caller for minutes after a deploy.
// Every RPC takes ONE plain-data argument and returns plain data, and changes to either are additive.
import { json, num, record, str } from "./core/decode.ts";
import type { Armed, Call as FaultedCall, Injection, Site } from "./core/faults.ts";
import { armedIn, armedJson, faultFor } from "./core/faults.ts";
import type { Option } from "./core/option.ts";
import { andThen, getOr, map, none, option, some } from "./core/option.ts";
import { JURISDICTIONS, LOCATIONS } from "./core/token.ts";
import { LIMITS } from "./core/pool.ts";
import type { Limits } from "./core/pool.ts";
import type { Place } from "./core/token.ts";
import { env as bindings, waitUntil } from "cloudflare:workers";
import { faultInjection, memoMs } from "./settings.ts";
import type { Address, ErrorClass, Namespace, Sending, Sent } from "./rpc/client.ts";
import { classOf, faulted, send as sendWith } from "./rpc/client.ts";
import type { Landing, Plan, Event as SendEvent, Sends } from "./rpc/sends.ts";
import { begun, step } from "./rpc/sends.ts";
import type { Faults, Fields, Sink, Tagged } from "./rpc/protocol.ts";
import { noFaults } from "./rpc/protocol.ts";
import { touchedOf } from "./core/cost.ts";
import { arm, armedHere, costAttrs, injectedHere, line, mark, noted, scoped, summed, tally } from "./telemetry.ts";

// none: the call failed or outlived its bound. Either way the outcome is unknown.
export const bounded = async <T>(work: Promise<T>, ms: number): Promise<Option<T>> => {
  const timer = Promise.withResolvers<Option<T>>();
  const handle = setTimeout(() => timer.resolve(none), ms);
  const result = await Promise.race([
    work.then(
      (value): Option<T> => some(value),
      (): Option<T> => none,
    ),
    timer.promise,
  ]);
  clearTimeout(handle);
  return result;
};

// ---- the door ----------------------------------------------------------------------------------------
// Every call that leaves an object goes through `door.pass`, named by what it is. In production the door
// does nothing. Tests replace `door.pass` (vi.spyOn) to make a named call fail, lose its answer, or stall:
// that is how every trouble branch gets a positive and a negative control.
// `flags`, `overrides`: the gateway's read of a flag record through the cache. `flags.replica.N`: a read of
// one replica of the global ruleset, or its prepare or accept in a write. `flags.store`: a store to a replica.
// The names are data in core/faults.ts, because a fault rule names the site it applies to.
export type { ReplicaSite, Site } from "./core/faults.ts";
export const door = { pass: <T>(_site: Site, work: () => Promise<T>): Promise<T> => work() };

// ---- fault injection in production (core/faults.ts, docs/chaos.md) -----------------------------------------
// Whoever starts a unit of work decides, once, which fault rules apply to it, and arms it with them: the
// gateway from the rules its isolate holds, an object from what its caller sent along in the argument, the
// ruleset's own route from what it last read. From then on every call the unit makes asks `planned`, here,
// before it is sent. A unit with nothing armed (every unit, when no rule is in force) pays one array length.
const disabled = (): boolean => faultInjection() === "off";
export const arming = (armed: readonly Armed[]): void => (armed.length === 0 || disabled() ? void 0 : arm(armed));
// What is armed here, as it travels to an object in the RPC argument's field `faults`.
export const carried = (): readonly unknown[] => armedHere().map(armedJson);
// The object's end of that: arm this invocation with what the argument carries, then do the work.
export const carrying = <R>({ argument, work }: Readonly<{ argument: unknown; work: () => R }>): R => {
  arming(armedIn(argument));
  return work();
};
// The fault to inject into one attempt of one call, if any. The hard switch is read here too, at the point of
// injection: with FAULT_INJECTION=off nothing is injected whatever was armed, and by whom.
const planned = (call: FaultedCall): Option<Injection> => {
  const armed = armedHere();
  const hit = armed.length === 0 || disabled() ? none : faultFor({ armed, call, random: Math.random });
  map(hit, (injection) => injectedHere(injection.rule));
  return hit;
};
// A named call with its bound. `work` is started inside the door, so a fault can stop it from being sent.
// A call that is not answered is always reported: which call, whether it failed or outlived its bound, how
// long it took, and what the runtime said about the failure (Durable Object errors say whether they are
// retryable and whether the object is overloaded). No message text: it is free text.
type Ran<T> = Readonly<{ t: "answered"; value: T }> | Readonly<{ t: "threw"; name: string; class: ErrorClass; retryable: boolean; overloaded: boolean }>;
const flag = (e: unknown, k: string): boolean => e instanceof Error && Reflect.get(e, k) === true;
// What became of a call, for a caller that reports on each one. `class`: the thrown error by the platform's
// marks (client.ts `classOf`): transient (`.retryable`), overloaded (`.overloaded`), or fatal.
export type Asked<T> = Readonly<{ t: "answered"; value: T }> | Readonly<{ t: "timeout" }> | Readonly<{ t: "error"; class: ErrorClass }>;
// Every call, answered or not, is one `rpc.call` line of its own (never an attribute that the next call to the
// same site would overwrite), and is summed on the span it was made from: `rpc.<site>.count`, `.total_ms`,
// `.max_ms`. Bounds are set from the lines: a bound belongs near the call's own p99.9 to p99.99 (bin/bounds.ts).
// `kind`: what was asked, where the caller can say ("" otherwise): a config read's kind.
// `attempt`: 1, or the number of a later send of the same call (a hedge or a retry: `attempted`, below). A fault
// rule can tell them apart. `backoff_ms`: what was waited before this send (a retry's backoff; 0 otherwise).
const asking = async <T>({ site, kind, work, bound_ms, attempt, backoff_ms }: Readonly<{ site: Site; kind: string; work: () => T | Promise<T>; bound_ms: number; attempt: number; backoff_ms: number }>): Promise<Asked<T>> => {
  const started = Date.now();
  // An injected fault takes the place of the send, inside the door, and from there on is a real one: a
  // thrown error with the platform's marks, a send that never answers, or the send itself, late.
  const injection = planned({ side: "client", site, object: "", message_kind: kind, attempt });
  const sending = (): Promise<T> => Promise.resolve().then(work);
  const ran = await bounded(
    door.pass(site, injection.t === "some" ? () => faulted({ fault: injection.value.fault, deliver: sending }) : sending).then(
      (value): Ran<T> => ({ t: "answered", value }),
      (e: unknown): Ran<T> => ({ t: "threw", name: e instanceof Error ? e.name : "unknown", class: classOf(e), retryable: flag(e, "retryable"), overloaded: flag(e, "overloaded") }),
    ),
    bound_ms,
  );
  const took_ms = Date.now() - started;
  const answer: Asked<T> = ran.t === "none" ? { t: "timeout" } : ran.value.t === "answered" ? { t: "answered", value: ran.value.value } : { t: "error", class: ran.value.class };
  const trouble = ran.t === "some" && ran.value.t === "threw" ? { class: ran.value.class, "error.name": ran.value.name, "error.retryable": ran.value.retryable, "error.overloaded": ran.value.overloaded } : {};
  // The same fields as a library call's line, as far as a call that predates the library has them (bin/bounds.ts groups by them).
  const fault = injection.t === "some" ? { "fault.kind": injection.value.fault.t, "fault.side": "client", "fault.rule": injection.value.rule } : {};
  line("rpc.call", { call_id: crypto.randomUUID(), site, object: "", kind, outcome: answer.t, took_ms, bound_ms, attempt, backoff_ms, caller_build: buildId(), server_build: "", ...trouble, "fault.injected": injection.t === "some", ...fault });
  tally({ key: `rpc.${site}`, took_ms });
  (answer.t === "answered" ? [] : [answer.t]).forEach((outcome) => line("rpc.unanswered", { site, bound_ms, took_ms, outcome, ...trouble }));
  return answer;
};
export const ask = <T>(site: Site, work: () => T | Promise<T>, ms: number): Promise<Asked<T>> => asking({ site, kind: "", work, bound_ms: ms, attempt: 1, backoff_ms: 0 });
export const call = async <T>(site: Site, work: () => T | Promise<T>, ms: number): Promise<Option<T>> => {
  const asked = await ask(site, work, ms);
  return asked.t === "answered" ? some(asked.value) : none;
};

// A call to an object through one of its plain methods, sent up to three times (rpc/sends.ts is the machine,
// and says exactly when): once; once more if the first send is late (`plan.hedge`), and the first answer wins;
// and once more if a send fails with an error the platform marks retryable (`plan.retry`), after a backoff with
// full jitter. An overloaded object is never sent to again, and neither is a call that failed any other way.
// Safe only because every method called this way is idempotent and `work` builds the same request, ON A NEW
// STUB, each time it runs: a stub that threw may be broken for good, so no send inherits one.
// Every send is given what is left of `plan.total_ms`, so the call ends within it whatever happens.
// Reported: each send is its own `rpc.call` line (`attempt`, and for a retry its `backoff_ms`); a call that was
// hedged writes `rpc.hedged` and one that was retried `rpc.retried`, both in the library's words (`attempts`,
// `answered_by`, `backoff_ms`, `attempt.N.outcome`, `attempt.N.ms`: docs/rpc.md); and a retry is summed on the
// span, so on the unit's wide event, as `retry.<site>.count` and `.total_ms` (the backoff waited).
const landingOf = <T>(asked: Asked<T>): Landing => (asked.t === "error" ? asked.class : asked.t);
const ORDINAL = ["neither", "first", "second", "third"];
export const attempted = async <T>({ site, work, plan }: Readonly<{ site: Site; work: () => T | Promise<T>; plan: Plan }>): Promise<Option<T>> => {
  const started = Date.now();
  const elapsed = (): number => Date.now() - started;
  const run: { state: Sends; backoff_ms: number } = { state: begun.state, backoff_ms: 0 };
  const answers = new Map<number, Option<T>>();
  // Send n's start and how it landed, at n. A send still out when the call ends is "abandoned".
  const starts = new Map<number, number>();
  const tried = new Map<number, Readonly<{ outcome: string; ms: number }>>();
  const ended = Promise.withResolvers<Option<T>>();
  const timers: ReturnType<typeof setTimeout>[] = [];
  const launch = (attempt: number): void => {
    const began = Date.now();
    starts.set(attempt, began);
    // The retry is the only send that follows a backoff.
    const backoff_ms = run.state.t === "sending" && run.state.retry === "sent" && attempt === run.state.made ? run.backoff_ms : 0;
    void asking({ site, kind: "", work, bound_ms: Math.max(1, plan.total_ms - elapsed()), attempt, backoff_ms }).then((asked) => {
      const landing = landingOf(asked);
      (run.state.t === "sending" ? [landing] : []).forEach((outcome) => tried.set(attempt, { outcome, ms: Date.now() - began }));
      answers.set(attempt, asked.t === "answered" ? some(asked.value) : none);
      return act({ t: "landed", attempt, landing, elapsed_ms: elapsed(), random: Math.random() });
    });
  };
  const act = (event: SendEvent): void => {
    const next = step({ plan, state: run.state, event });
    run.state = next.state;
    next.actions.forEach((action) => {
      switch (action.t) {
        case "send":
          launch(action.attempt);
          break;
        case "wait":
          run.backoff_ms += action.ms;
          timers.push(setTimeout(() => act({ t: "retry_due" }), action.ms));
          break;
        case "finish":
          ended.resolve(getOr(option(answers.get(action.answered_by)), none));
          break;
      }
    });
  };
  map(plan.hedge, (hedge) => timers.push(setTimeout(() => act({ t: "hedge_due" }), hedge.after_ms)));
  begun.actions.forEach((action) => (action.t === "send" ? launch(action.attempt) : none));
  const answer = await ended.promise;
  timers.forEach((timer) => clearTimeout(timer));
  const state = run.state;
  const [hedged, retried, answered_by] = state.t === "ended" ? [state.hedged, state.retried, state.answered_by] : [false, false, 0];
  const sends: Fields = Object.fromEntries(
    [...starts].flatMap(([attempt, began]): readonly (readonly [string, string | number])[] => {
      const landed = getOr(option(tried.get(attempt)), { outcome: "abandoned", ms: Date.now() - began });
      return [
        [`attempt.${attempt}.outcome`, landed.outcome],
        [`attempt.${attempt}.ms`, landed.ms],
      ];
    }),
  );
  const told: Fields = {
    site,
    attempts: state.made,
    answered_by,
    hedged,
    retried,
    backoff_ms: run.backoff_ms,
    took_ms: elapsed(),
    bound_ms: plan.total_ms,
    ...sends,
  };
  (hedged ? [plan.hedge] : []).forEach((hedge) => line("rpc.hedged", { ...told, after_ms: getOr(map(hedge, (h) => h.after_ms), 0), outcome: getOr(option(ORDINAL[answered_by]), "neither") }));
  (retried ? [run.backoff_ms] : []).forEach((took_ms) => {
    line("rpc.retried", { ...told, outcome: answered_by === 0 ? "unanswered" : "answered" });
    tally({ key: `retry.${site}`, took_ms });
  });
  return answer;
};

// ---- reads through a cache -------------------------------------------------------------------------------
// The claim to be able to cite: an object behind Workers Cache is read at the rate its value changes, not at
// the rate it is asked for, and the caller's wait is the cache's, not the object's. So every such read is
// recorded twice over:
//   layer "cache":  what the caller saw. `cache` is the cf-cache-status (HIT, MISS, EXPIRED, STALE, UPDATING...),
//                   `took_ms` the caller's whole wait. "UNANSWERED": nothing came back within the bound.
//   layer "origin": the entrypoint behind the cache ran, which is the only time an object is read.
// `policy` is the Cache-Control on the answer and `memo_ms` the isolate memo in force, so a sweep of settings
// can be told apart afterwards.
// One log line each (percentiles to p99.9 in Workers Observability, kept 7 days) and one row each in the Basin
// table issues.reads (exact percentiles to any depth, kept for good). Times are whole milliseconds: the
// runtime's clock only advances across I/O, and not more finely than that.
export type ReadLine = Readonly<{ layer: "cache" | "origin"; read: string; cache: string; status: number; took_ms: number; jurisdiction: string; policy: string }>;
// The Cache-Control the answer carries: which setting produced this measurement.
const policyOf = (res: Response): string => getOr(option(res.headers.get("cache-control")), "");
export const noteRead = (read: ReadLine): void => {
  line("read", { "read.layer": read.layer, "read.kind": read.read, "read.cache": read.cache, "read.status": read.status, "read.took_ms": read.took_ms, "read.policy": read.policy, "read.memo_ms": memoMs(), jurisdiction: read.jurisdiction });
  // A request makes several reads (revocations, namespace, flags, overrides): each kind is summed under its own key.
  tally({ key: `read.${read.layer}.${read.read}`, took_ms: read.took_ms });
  waitUntil(call("stream.send", () => bindings.READS.send([{ ts: new Date().toISOString(), ...read, memo_ms: memoMs() }]), LIMITS.rpc_stream_ms));
};
// The event rows a write's reply carried (do/entity.ts "the event"), sent to the stream behind the gateway's
// answer: a Worker waiting on the stream is not billed for the wait, and the object that made the rows is.
// Best effort and bounded like every send; what became of it is one `stream.send` line.
export const sendEvents = (rows: readonly Readonly<Record<string, string | number | boolean>>[]): void =>
  (rows.length > 0 ? [rows] : []).forEach((sending) =>
    waitUntil(ask("stream.send", () => bindings.EVENTS.send(sending), LIMITS.rpc_stream_ms).then((sent) => line("stream.send", { method: "send", outcome: sent.t === "answered" ? "ok" : sent.t, rows: sending.length, sender: "gateway" }))),
  );
// A fetch through Workers Cache to one of this Worker's own cached entrypoints, measured. The answer's body is
// read inside the same bound: `bound_ms` is the caller's whole wait.
export type Fetched = Readonly<{ response: Response; text: string }>;
export const cachedFetch = async ({ site, read, place, work, bound_ms }: Readonly<{ site: Site; read: string; place: Place; work: () => Promise<Response>; bound_ms: number }>): Promise<Option<Fetched>> => {
  const started = Date.now();
  const asked = await asking({
    site,
    kind: read,
    work: async (): Promise<Fetched> => {
      const response = await work();
      return { response, text: await response.text() };
    },
    bound_ms,
    attempt: 1,
    backoff_ms: 0,
  });
  const got = asked.t === "answered" ? some(asked.value) : none;
  noteRead({
    layer: "cache",
    read,
    cache: got.t === "some" ? getOr(option(got.value.response.headers.get("cf-cache-status")), "NONE") : "UNANSWERED",
    status: got.t === "some" ? got.value.response.status : 0,
    took_ms: Date.now() - started,
    jurisdiction: place.jurisdiction,
    policy: got.t === "some" ? policyOf(got.value.response) : "",
  });
  return got;
};
// The entrypoint behind the cache, measured: it runs only when the cache did not answer by itself.
// It is an invocation of its own, and so one unit of work (telemetry.ts `scoped`): the calls it makes are summed
// on its own span, and it writes ONE wide event, `span: "entry"`: which entrypoint and read, how it ended, the
// build, how long it took and how long its calls took in all (`downstream_ms`; they run at once, so that can be
// more than `took_ms`), everything noted on its span (a list's shards read and rows fetched, the sums by site),
// and what the objects it called say they cost (`cost.*`, from the same `touched` it returns in X-Touched).
export const origin = ({ entrypoint, read, place, work }: Readonly<{ entrypoint: "ListEntry" | "ConfigEntry"; read: string; place: Place; work: () => Promise<Response> }>): Promise<Response> =>
  scoped(async () => {
    const started = Date.now();
    const res = await work();
    const took_ms = Date.now() - started;
    noteRead({ layer: "origin", read, cache: "", status: res.status, took_ms, jurisdiction: place.jurisdiction, policy: policyOf(res) });
    const calls = summed((key) => key.startsWith("rpc."));
    line("entry", {
      ...noted(),
      entrypoint,
      read,
      outcome: res.status < 400 ? "ok" : String(res.status),
      status: res.status,
      build: buildId(),
      jurisdiction: place.jurisdiction,
      took_ms,
      "downstream.count": calls.count,
      downstream_ms: calls.total_ms,
      ...costAttrs(getOr(andThen(andThen(option(res.headers.get("x-touched")), json), touchedOf), [])),
    });
    return res;
  });

// Stub options: the runtime may retry a retryable method, but starts no retry after our bound has passed.
export const within = (ms: number): DurableObjectNamespaceGetDurableObjectOptions => ({
  retry: { maxRetries: 2, timeoutMs: Math.min(60_000, Math.max(500, ms)) },
});

// ---- the RPC library, wired to this service (src/rpc, docs/rpc.md) --------------------------------------
// The build id of the running code: the id of the Worker version it was uploaded as (the version metadata
// binding). A caller and an object that differ here are running different deploys. "unknown": no binding.
export const buildId = (): string => getOr(andThen(option(bindings.VERSION), (version) => str(version.id)), "unknown");
const text = (fields: Readonly<Record<string, unknown>>, key: string): string => getOr(andThen(option(fields[key]), str), "");
const number = (fields: Readonly<Record<string, unknown>>, key: string): number => getOr(andThen(option(fields[key]), num), 0);
// The caller's line: logged whole, summed on the span by site like every other call, and, unanswered, also the
// `rpc.unanswered` line that every unanswered call writes.
const sinkCall: Sink = ({ line: name, fields }) => {
  line(name, fields);
  tally({ key: `rpc.${text(fields, "site")}`, took_ms: number(fields, "took_ms") });
  (["timeout", "error"].includes(text(fields, "outcome")) ? [fields] : []).forEach(() => line("rpc.unanswered", { site: text(fields, "site"), bound_ms: number(fields, "bound_ms"), took_ms: number(fields, "took_ms"), outcome: text(fields, "outcome") }));
};
// The object's line: logged whole, and on the object's own span under `rpc.`, where the trace shows it.
export const sinkServed: Sink = ({ line: name, fields }) => {
  line(name, fields);
  mark(Object.fromEntries(Object.entries(fields).map(([key, value]) => [`rpc.${key}`, value] as const)));
};
// `faults.decide` is where a test puts a decision function of its own; in production it says nothing, and a
// library call's faults come from what is armed on the unit of work that makes it (`planned`, above).
export const faults: { decide: Faults } = { decide: noFaults };
// An object's own hook: it decides nothing by itself. The fault it injects is the one its caller sent in the
// call's envelope (docs/rpc.md "Fault injection").
export const injecting: Faults = (attempt) => faults.decide(attempt);
// An object's address from a place, as every other stub here is addressed.
export const addressOf = ({ namespace, place, name }: Readonly<{ namespace: Namespace; place: Place; name: string }>): Address => ({
  namespace,
  name,
  jurisdiction: place.jurisdiction === "" ? none : some(place.jurisdiction),
  location_hint: place.location_hint === "" ? none : some(place.location_hint),
});
// `send`, through this service's door and into its telemetry.
// The caller decides both sides' faults for each attempt (the object's travels in the envelope), and the
// call's line names the rules that injected: `fault.rule`, beside the library's own `fault.injected`.
export const send = <M extends Tagged, R>(sending: Omit<Sending<M, R>, "client" | "site"> & Readonly<{ site: Site }>): Promise<Sent<R>> => {
  const rules = new Set<string>();
  const deciding: Faults = (attempt) => {
    const given = faults.decide(attempt);
    const hit = given.t === "some" ? none : planned({ side: attempt.side, site: sending.site, object: attempt.object, message_kind: attempt.message_kind, attempt: attempt.attempt });
    map(hit, (injection) => rules.add(injection.rule));
    return given.t === "some" ? given : map(hit, (injection) => injection.fault);
  };
  const sink: Sink = (event) => sinkCall(rules.size === 0 ? event : { line: event.line, fields: { ...event.fields, "fault.rule": [...rules].join(",") } });
  return sendWith({ ...sending, client: { build: buildId, sink, pass: (work) => door.pass(sending.site, work), faults: deciding, now: Date.now, random: Math.random, id: () => crypto.randomUUID() } });
};

// ---- addressing --------------------------------------------------------------------------------------
// The one way to reach an object. An account's objects all live in its jurisdiction, so the jurisdiction is
// part of every address: the same name in another jurisdiction is another object. The location hint counts
// only the first time an object is reached, which is when it is created.
type Class = Rpc.DurableObjectBranded;
export const spaceOf = <T extends Class>(namespace: DurableObjectNamespace<T>, place: Place): DurableObjectNamespace<T> => (place.jurisdiction === "" ? namespace : namespace.jurisdiction(place.jurisdiction));
export const stubOf = <T extends Class>({ namespace, place, name, bound_ms }: Readonly<{ namespace: DurableObjectNamespace<T>; place: Place; name: string; bound_ms: number }>): DurableObjectStub<T> =>
  spaceOf(namespace, place).getByName(name, { ...within(bound_ms), ...(place.location_hint === "" ? {} : { locationHint: place.location_hint }) });
// An object's own place: the jurisdiction of its id. Every object it calls is in the same one. It passes no
// hint: an object it creates is placed near itself.
export const placeOf = (id: DurableObjectId): Place => {
  const jurisdiction = JURISDICTIONS.find((j) => j === id.jurisdiction);
  return { jurisdiction: getOr(option(jurisdiction), ""), location_hint: "" };
};

// The query of an internal URL (the cached config and list entrypoints). The URL is the cache key, so the
// parameters are named, in the order given, and unset ones are left out: one spelling per request.
export const named = (pairs: readonly (readonly [string, Option<string>])[]): string =>
  new URLSearchParams(pairs.flatMap(([name, value]) => (value.t === "some" ? [[name, value.value]] : []))).toString();
// A place as it travels in such a URL: part of the cache key.
export const placeFrom = (url: URL): Place => ({
  jurisdiction: getOr(option(JURISDICTIONS.find((j) => j === url.searchParams.get("jurisdiction"))), ""),
  location_hint: getOr(option(LOCATIONS.find((l) => l === url.searchParams.get("location_hint"))), ""),
});

// Test builds may shrink limits (a row cap of 3 is easier to reach than 1,000,000).
export const limitsOf = (env: Cloudflare.Env): Limits => {
  const overrides = env.MODE === "test" ? getOr(andThen(json(env.LIMITS), record(num)), {}) : {};
  return { ...LIMITS, ...overrides };
};
