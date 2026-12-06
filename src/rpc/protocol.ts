// An object's protocol, as data: the messages it takes (an ADT tagged by `t`), the reply it gives, and the
// envelopes both travel in. Both sides of the wire decode with what is declared here. Pure: no I/O, no clock.
// docs/rpc.md is the manual. Nothing in src/rpc knows about this application.
import type { Decoder, Variants } from "../core/decode.ts";
import { anything, bool, int, num, object, oneOf, optionOf, str, variant } from "../core/decode.ts";
import type { Option } from "../core/option.ts";
import { getOr, lookup, none, some } from "../core/option.ts";

export type Tagged = Readonly<{ t: string }>;
// natural: running the message twice leaves the same state and gives an equivalent reply.
// memory: it does not, so the shell keeps the reply under the call's operation id and gives it again (server.ts).
export type Idempotency = "natural" | "memory";
// `object`: the Durable Object class, as telemetry and the lock file name it. `fields`: per message kind, a
// decoder per field. `reply`: one reply type for every kind.
export type Protocol<M extends Tagged, R> = Readonly<{ object: string; idempotency: Readonly<Record<M["t"], Idempotency>>; fields: Variants<M>; reply: Decoder<R> }>;

// The ONE method a library-based object exposes. It takes a Call and answers a Wire.
export const METHOD = "rpc";

// `call_id`: one per logical call, for telemetry. `operation_id`: what the caller means to happen once; the same
// on every attempt, and the same again if the caller repeats the call on purpose. `attempt`: 1 for the first send.
// `fault`: a fault the caller asks the object to inject into this attempt (see "fault injection" below). An
// object decides nothing about faults by itself, so whoever may decide one sends it along.
export type Call = Readonly<{ message: unknown; call_id: string; operation_id: string; attempt: number; caller_build: string; fault: Option<Fault> }>;
// A caller from before the field sends none, and a fault this code does not know is none too: neither is an
// undecodable call. (An object from before the field ignores it: `object` reads only the fields it names.)
const carriedFault: Decoder<Option<Fault>> = (u) => some(getOr(optionOf(faultOf)(u), none));
export const callOf: Decoder<Call> = (u) => object({ message: anything, call_id: str, operation_id: str, attempt: int, caller_build: str, fault: carriedFault })(u);

// Why a call was not understood. The first is found by the caller, the last by the caller too; the rest by the object.
//   no_method            the object runs code from before it had the wire method
//   undecodable_call     the envelope itself did not decode
//   unknown_kind         the object does not know this message kind
//   undecodable_message  it knows the kind, and the fields are not what it expects
//   undecodable_reply    the object answered, and the caller cannot read the reply
export const UNSUPPORTED = ["no_method", "undecodable_call", "unknown_kind", "undecodable_message", "undecodable_reply"] as const;
export type Unsupported = (typeof UNSUPPORTED)[number];

// What the object says about how it served the call.
//   server_build    the build id of the code that ran
//   ran_ms          time inside the object, decode to reply (the runtime's clock only advances across I/O, so a
//                   step that does none reads 0)
//   woke            the object had to load its state from storage for this call
//   sql_statements  statements run for this call, where the store counts them
//   rows_read       rows those statements read, and
//   rows_written    rows they wrote, as their cursors counted them (what the platform bills; sqlite.ts)
//   replayed        the reply came from the reply memory: the step did not run again
//   rerun           this same attempt of this operation was seen before: a retry made by the runtime
//   fault           the kind of fault injected at the object for this call ("": none)
export type Facts = Readonly<{ server_build: string; ran_ms: number; woke: boolean; sql_statements: number; rows_read: number; rows_written: number; replayed: boolean; rerun: boolean; fault: string }>;
// An object from before the fault hook says nothing of faults: that is none, not an undecodable reply.
const tolerant: Decoder<string> = (u) => some(getOr(str(u), ""));
// An object from before it counted rows says nothing of them: that is zero, not an undecodable reply.
const uncounted: Decoder<number> = (u) => some(getOr(int(u), 0));
export const factsOf: Decoder<Facts> = object({ server_build: str, ran_ms: num, woke: bool, sql_statements: int, rows_read: uncounted, rows_written: uncounted, replayed: bool, rerun: bool, fault: tolerant });
export type Wire = Readonly<{ t: "answered"; reply: unknown; facts: Facts }> | Readonly<{ t: "unsupported"; reason: Unsupported; facts: Facts }>;
export const wireOf: Decoder<Wire> = variant<Wire>({ answered: { reply: anything, facts: factsOf }, unsupported: { reason: oneOf(UNSUPPORTED), facts: factsOf } });

// A call as the object understands it. `kind` is "" when not even that could be read.
export type Received<M> =
  | Readonly<{ t: "message"; call: Call; message: M; idempotency: Idempotency }>
  | Readonly<{ t: "unsupported"; reason: Unsupported; call: Option<Call>; kind: string }>;
export const receive = <M extends Tagged, R>({ protocol, call: raw }: Readonly<{ protocol: Protocol<M, R>; call: unknown }>): Received<M> => {
  const call = callOf(raw);
  const kind = call.t === "some" ? object({ t: str })(call.value.message) : none;
  const idempotency = kind.t === "some" ? lookup<Idempotency>(protocol.idempotency, kind.value.t) : none;
  const message = call.t === "some" ? variant(protocol.fields)(call.value.message) : none;
  return call.t === "none"
    ? { t: "unsupported", reason: "undecodable_call", call: none, kind: "" }
    : kind.t === "none" || idempotency.t === "none"
      ? { t: "unsupported", reason: "unknown_kind", call, kind: "" }
      : message.t === "none"
        ? { t: "unsupported", reason: "undecodable_message", call, kind: kind.value.t }
        : { t: "message", call: call.value, message: message.value, idempotency: idempotency.value };
};

// ---- fault injection ---------------------------------------------------------------------------------------
// A fault to inject into one attempt, decided by a function the library is given (`faults`), on either side.
// From the injection point on, an injected fault is a real one: it throws, stalls or answers exactly as the
// real thing would, and the code after it cannot tell. It is marked in telemetry (`fault.injected`).
//   delay        wait `ms`, then go on                                       both sides
//   stall        the attempt never answers (exercises attempt_ms)            caller's side only
//   transient    throws an error marked `.retryable`                         both sides
//   overloaded   throws an error marked `.overloaded` (never tried again)    both sides
//   fatal        throws an unmarked error                                    both sides
//   unsupported  version skew: the caller's side fails as a missing wire method does (`no_method`), the
//                object's side answers `unknown_kind` without running the step
//   reply_lost   the message is run and committed, then the reply is dropped and a transient error thrown
//                (exercises idempotency: the next attempt runs the message again, or replays its reply)
// A fault a side does not take (a stall at the object) is ignored there.
export type Fault =
  | Readonly<{ t: "delay"; ms: number }>
  | Readonly<{ t: "stall" }>
  | Readonly<{ t: "transient" }>
  | Readonly<{ t: "overloaded" }>
  | Readonly<{ t: "fatal" }>
  | Readonly<{ t: "unsupported" }>
  | Readonly<{ t: "reply_lost" }>;
export const faultOf: Decoder<Fault> = variant<Fault>({ delay: { ms: int }, stall: {}, transient: {}, overloaded: {}, fatal: {}, unsupported: {}, reply_lost: {} });
export type Faults = (attempt: Readonly<{ side: "client" | "server"; object: string; message_kind: string; attempt: number; operation_id: string }>) => Option<Fault>;
export const noFaults: Faults = () => none;
// The error an injected fault throws: marked as the platform marks its own, and named so that it can be told.
export const INJECTED = "InjectedFault";
export const injectedError = (marks: Readonly<{ retryable: boolean; overloaded: boolean }>): Error => Object.assign(new Error("injected fault"), { name: INJECTED, ...marks });
export const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

// One line of telemetry, as the library hands it to whoever wired it up. Never a message, a reply or free text.
export type Fields = Readonly<Record<string, string | number | boolean>>;
export type Sink = (event: Readonly<{ line: string; fields: Fields }>) => void;
