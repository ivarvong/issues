// The caller's side: `send` is the only door to a library-based object. It takes the object's ADDRESS, never a
// stub, and makes a new stub for every attempt: a stub that threw may be broken for good (Cloudflare: "Many
// exceptions leave the DurableObjectStub in a 'broken' state"), so no attempt ever inherits one.
// Every call has a policy (policy.ts), is classified into one outcome, and is reported by this file itself
// through the sink it was given: one `rpc.call` line per call. docs/rpc.md is the manual.
import type { Decoder } from "../core/decode.ts";
import type { Option } from "../core/option.ts";
import { getOr, map, none, option, some } from "../core/option.ts";
import type { Policy } from "./policy.ts";
import { attemptBound, runtimeRetry, schedule } from "./policy.ts";
import type { Call, Facts, Faults, Fault, Fields, Protocol, Sink, Tagged, Unsupported } from "./protocol.ts";
import { INJECTED, injectedError, pause, wireOf } from "./protocol.ts";

// What this library needs of the platform: a namespace that makes stubs, and a stub with the one wire method.
// A DurableObjectNamespace of a class with `rpc(call)` is one; so is a fake in a test.
export type Wired = { rpc(call: Call): unknown };
export type Namespace = { getByName(name: string, options: DurableObjectNamespaceGetDurableObjectOptions): Wired; jurisdiction(jurisdiction: DurableObjectJurisdiction): Namespace };
// Where an object is: enough to make a stub for it, again and again.
export type Address = Readonly<{ namespace: Namespace; name: string; jurisdiction: Option<DurableObjectJurisdiction>; location_hint: Option<DurableObjectLocationHint> }>;
// A new stub, carrying the runtime's own retry limits from the same policy.
export const stubAt = ({ address, policy }: Readonly<{ address: Address; policy: Policy }>): Wired =>
  getOr(map(address.jurisdiction, (jurisdiction) => address.namespace.jurisdiction(jurisdiction)), address.namespace).getByName(address.name, {
    retry: runtimeRetry(policy),
    ...(address.location_hint.t === "some" ? { locationHint: address.location_hint.value } : {}),
  });

// Everything from outside: the build id of the running code, where telemetry goes, the door every send passes
// through, the faults to inject (`noFaults` for none), the clock, the randomness, and ids.
export type Client = Readonly<{ build: () => string; sink: Sink; pass: <T>(work: () => Promise<T>) => Promise<T>; faults: Faults; now: () => number; random: () => number; id: () => string }>;
// `site`: the caller's name for this call. `operation_id`: none makes one, used for every attempt of this call.
export type Sending<M extends Tagged, R> = Readonly<{ client: Client; protocol: Protocol<M, R>; address: Address; site: string; message: M; policy: Policy; operation_id: Option<string> }>;

// A thrown error, by the platform's own marks (durable-objects/best-practices/error-handling):
//   overloaded  `.overloaded` is true: never sent again, that only adds load
//   transient   `.retryable` is true: sent again, on a new stub, if the policy has attempts left
//   fatal       anything else (the object's own code threw, or the error carries no mark): never sent again
export type ErrorClass = "transient" | "overloaded" | "fatal";
const marked = (e: unknown, mark: string): boolean => e instanceof Error && Reflect.get(e, mark) === true;
export const classOf = (e: unknown): ErrorClass => (marked(e, "overloaded") ? "overloaded" : marked(e, "retryable") ? "transient" : "fatal");
// An object running code from before it had the wire method. The runtime says so in a TypeError; its text is
// the only mark there is (workerd: `The RPC receiver does not implement the method "rpc".`).
const lacksMethod = (e: unknown): boolean => e instanceof TypeError && e.message.includes("does not implement");

// What became of a call. `attempts`: how many were made. `ended`: which limit ended it.
//   answered     the object ran the message (or replayed its reply) and the reply decoded
//   unsupported  one side did not understand the other: version skew. The caller names what happens instead
//   timeout      no answer in time: the last attempt was given up on, or total_ms passed
//   error        the last attempt threw
// For timeout and error the outcome at the object is unknown: the message may have been run.
export type Ended = "answered" | "unsupported" | "attempts_exhausted" | "total_timeout" | "overloaded" | "fatal";
export type Sent<R> =
  | Readonly<{ t: "answered"; reply: R; facts: Facts; attempt: number; attempts: number }>
  | Readonly<{ t: "unsupported"; reason: Unsupported; facts: Option<Facts>; attempts: number }>
  | Readonly<{ t: "timeout"; ended: "attempts_exhausted" | "total_timeout"; attempts: number }>
  | Readonly<{ t: "error"; class: ErrorClass; ended: "attempts_exhausted" | "total_timeout" | "overloaded" | "fatal"; attempts: number }>;
export const endedOf = <R>(sent: Sent<R>): Ended => (sent.t === "answered" || sent.t === "unsupported" ? sent.t : sent.ended);

// One attempt, as it landed.
type Landed<R> =
  | Readonly<{ t: "answered"; reply: R; facts: Facts }>
  | Readonly<{ t: "unsupported"; reason: Unsupported; facts: Option<Facts> }>
  | Readonly<{ t: "timeout" }>
  | Readonly<{ t: "threw"; class: ErrorClass; name: string }>;
const landedOf =
  <R>(reply: Decoder<R>) =>
  (raw: unknown): Landed<R> => {
    const wire = wireOf(raw);
    const read = wire.t === "some" && wire.value.t === "answered" ? reply(wire.value.reply) : none;
    return wire.t === "none"
      ? { t: "unsupported", reason: "undecodable_reply", facts: none }
      : wire.value.t === "unsupported"
        ? { t: "unsupported", reason: wire.value.reason, facts: some(wire.value.facts) }
        : read.t === "none"
          ? { t: "unsupported", reason: "undecodable_reply", facts: some(wire.value.facts) }
          : { t: "answered", reply: read.value, facts: wire.value.facts };
  };
const threw = <R>(e: unknown): Landed<R> => (lacksMethod(e) ? { t: "unsupported", reason: "no_method", facts: none } : { t: "threw", class: classOf(e), name: e instanceof Error ? e.name : "unknown" });
// What an attempt is called in telemetry.
const attemptOutcome = <R>(landed: Landed<R>): string => (landed.t === "threw" ? landed.class : landed.t);

// none: `work` did not settle within `ms`. `work` never rejects here.
const within = async <T>(work: Promise<T>, ms: number): Promise<Option<T>> => {
  const timer = Promise.withResolvers<Option<T>>();
  const handle = setTimeout(() => timer.resolve(none), ms);
  const result = await Promise.race([work.then(some), timer.promise]);
  clearTimeout(handle);
  return result;
};

// An attempt with a fault injected: what is sent, or not, in place of `deliver`. From here on it is a real fault.
export const faulted = <T>({ fault, deliver }: Readonly<{ fault: Fault; deliver: () => Promise<T> }>): Promise<T> => {
  switch (fault.t) {
    case "delay":
      return pause(fault.ms).then(deliver);
    case "stall":
      return new Promise<T>(() => none);
    case "transient":
      return Promise.reject(injectedError({ retryable: true, overloaded: false }));
    case "overloaded":
      return Promise.reject(injectedError({ retryable: true, overloaded: true }));
    case "fatal":
      return Promise.reject(injectedError({ retryable: false, overloaded: false }));
    case "unsupported":
      return Promise.reject(new TypeError('injected fault: The RPC receiver does not implement the method "rpc".'));
    case "reply_lost":
      return deliver().then(() => Promise.reject(injectedError({ retryable: true, overloaded: false })));
  }
};

type Tried = Readonly<{ outcome: string; took_ms: number }>;

export const send = async <M extends Tagged, R>({ client, protocol, address, site, message, policy, operation_id }: Sending<M, R>): Promise<Sent<R>> => {
  const started = client.now();
  const elapsed = (): number => client.now() - started;
  const call_id = client.id();
  const caller_build = client.build();
  // `made`: attempts begun. `open`: attempts not yet landed. Attempt n's start and how it landed are at index n - 1.
  const run = { made: 0, open: 0, done: false, backoff_ms: 0, hedged: false, error: "" };
  const starts: number[] = [];
  const tried = new Map<number, Tried>();
  // Faults injected into this call, by attempt: the caller's side as decided here, the object's as it reports it.
  const injected = new Map<number, string>();
  const ended = Promise.withResolvers<Sent<R>>();
  const finish = (sent: Sent<R>): void => {
    if (!run.done) {
      run.done = true;
      ended.resolve(sent);
    }
  };
  const total = setTimeout(() => finish({ t: "timeout", ended: "total_timeout", attempts: run.made }), policy.total_ms);

  const launch = (): void => {
    run.made += 1;
    run.open += 1;
    const attempt = run.made;
    const began = client.now();
    starts.push(began);
    // Both sides' faults are decided here, by the caller: its own, and the object's, which travels in the
    // envelope (an object decides nothing about faults; what it injected comes back in its facts).
    const asked = { object: protocol.object, message_kind: message.t, attempt, operation_id: getOr(operation_id, call_id) };
    const call: Call = { message, call_id, operation_id: asked.operation_id, attempt, caller_build, fault: client.faults({ side: "server", ...asked }) };
    const fault = client.faults({ side: "client", ...asked });
    map(fault, (f) => injected.set(attempt, `client:${f.t}`));
    // The stub is made inside the door, for this attempt alone, and is dropped with it.
    const deliver = async (): Promise<unknown> => stubAt({ address, policy }).rpc(call);
    const answer = client.pass(fault.t === "some" ? () => faulted({ fault: fault.value, deliver }) : deliver).then(landedOf(protocol.reply), threw<R>);
    void within(answer, attemptBound({ policy, elapsed_ms: elapsed() })).then((got) => land({ attempt, began, landed: getOr<Landed<R>>(got, { t: "timeout" }) }));
    // The hedge: if this attempt is still the latest and still out after `after_ms`, the next one joins it.
    map(policy.hedge, (hedge) =>
      setTimeout(() => {
        if (!run.done && run.made === attempt && run.open > 0 && attempt < policy.attempts) {
          run.hedged = true;
          launch();
        }
      }, hedge.after_ms),
    );
  };
  // Nothing is out: wait and go again, or stop.
  const proceed = (last: Landed<R>): void => {
    const next = schedule({ policy, attempt: run.made, elapsed_ms: elapsed(), random: client.random() });
    switch (next.t) {
      case "stop":
        finish(last.t === "threw" ? { t: "error", class: last.class, ended: next.ended, attempts: run.made } : { t: "timeout", ended: next.ended, attempts: run.made });
        break;
      case "wait": {
        run.backoff_ms += next.ms;
        const after = run.made;
        setTimeout(() => {
          if (!run.done && run.made === after) {
            launch();
          }
        }, next.ms);
        break;
      }
    }
  };
  const land = ({ attempt, began, landed }: Readonly<{ attempt: number; began: number; landed: Landed<R> }>): void => {
    run.open -= 1;
    // An attempt that lands after the call ended is ignored: it is already reported as abandoned.
    if (!run.done) {
      tried.set(attempt, { outcome: attemptOutcome(landed), took_ms: client.now() - began });
      // What the object injected: it says so in its facts, or its error carries the injected error's name.
      const facts = landed.t === "answered" ? some(landed.facts) : landed.t === "unsupported" ? landed.facts : none;
      const theirs = landed.t === "threw" && landed.name === INJECTED && !injected.has(attempt) ? "server:thrown" : getOr(map(facts, (f) => (f.fault === "" ? "" : `server:${f.fault}`)), "");
      if (theirs !== "") {
        injected.set(attempt, theirs);
      }
      switch (landed.t) {
        case "answered":
          finish({ t: "answered", reply: landed.reply, facts: landed.facts, attempt, attempts: run.made });
          break;
        case "unsupported":
          finish({ t: "unsupported", reason: landed.reason, facts: landed.facts, attempts: run.made });
          break;
        case "threw":
          run.error = landed.name;
          if (landed.class !== "transient") {
            finish({ t: "error", class: landed.class, ended: landed.class, attempts: run.made });
          } else if (run.open === 0) {
            proceed(landed);
          }
          break;
        case "timeout":
          if (run.open === 0) {
            proceed(landed);
          }
          break;
      }
    }
  };

  launch();
  const sent = await ended.promise;
  clearTimeout(total);
  const took_ms = elapsed();
  // The answering attempt's own time: what is left of it once the object's time is taken out is transit.
  const answer_ms = sent.t === "answered" ? getOr(map(option(tried.get(sent.attempt)), (t) => t.took_ms), took_ms) : took_ms;
  const facts = sent.t === "answered" ? some(sent.facts) : sent.t === "unsupported" ? sent.facts : none;
  const server_build = getOr(map(facts, (f) => f.server_build), "");
  const attempts: Fields = Object.fromEntries(
    starts.flatMap((began, index): readonly (readonly [string, string | number])[] => {
      const landed = getOr(option(tried.get(index + 1)), { outcome: "abandoned", took_ms: client.now() - began });
      return [
        [`attempt.${index + 1}.outcome`, landed.outcome],
        [`attempt.${index + 1}.ms`, landed.took_ms],
        ...getOr(map(option(injected.get(index + 1)), (fault): readonly (readonly [string, string | number])[] => [[`attempt.${index + 1}.fault`, fault]]), []),
      ];
    }),
  );
  client.sink({
    line: "rpc.call",
    fields: {
      call_id,
      site,
      object: protocol.object,
      kind: message.t,
      outcome: sent.t,
      ended: endedOf(sent),
      ...(sent.t === "unsupported" ? { reason: sent.reason } : {}),
      ...(sent.t === "error" ? { class: sent.class, "error.name": run.error } : {}),
      took_ms,
      bound_ms: policy.total_ms,
      attempt_ms: policy.attempt_ms,
      attempts: sent.attempts,
      answered_by: sent.t === "answered" ? sent.attempt : 0,
      hedged: run.hedged,
      backoff_ms: run.backoff_ms,
      ...attempts,
      caller_build,
      server_build,
      skew: server_build !== "" && server_build !== caller_build,
      // true: a fault was injected into at least one attempt of this call, so its failure (or slowness) was asked for.
      "fault.injected": injected.size > 0,
      ...getOr(
        map(facts, (f): Fields => ({ ran_ms: f.ran_ms, transit_ms: Math.max(0, answer_ms - f.ran_ms), woke: f.woke, sql_statements: f.sql_statements, rows_read: f.rows_read, rows_written: f.rows_written, replayed: f.replayed })),
        {},
      ),
    },
  });
  return sent;
};
