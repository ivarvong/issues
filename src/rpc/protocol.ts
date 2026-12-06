// An object's protocol, as data: the messages it takes (an ADT tagged by `t`), the reply it gives, and the
// envelopes both travel in. Both sides of the wire decode with what is declared here. Pure: no I/O, no clock.
// docs/rpc.md is the manual. Nothing in src/rpc knows about this application.
import type { Decoder, Variants } from "../core/decode.ts";
import { anything, bool, int, num, object, oneOf, str, variant } from "../core/decode.ts";
import type { Option } from "../core/option.ts";
import { lookup, none } from "../core/option.ts";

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
export type Call = Readonly<{ message: unknown; call_id: string; operation_id: string; attempt: number; caller_build: string }>;
export const callOf: Decoder<Call> = object({ message: anything, call_id: str, operation_id: str, attempt: int, caller_build: str });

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
//   replayed        the reply came from the reply memory: the step did not run again
//   rerun           this same attempt of this operation was seen before: a retry made by the runtime
export type Facts = Readonly<{ server_build: string; ran_ms: number; woke: boolean; sql_statements: number; replayed: boolean; rerun: boolean }>;
export const factsOf: Decoder<Facts> = object({ server_build: str, ran_ms: num, woke: bool, sql_statements: int, replayed: bool, rerun: bool });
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

// One line of telemetry, as the library hands it to whoever wired it up. Never a message, a reply or free text.
export type Fields = Readonly<Record<string, string | number | boolean>>;
export type Sink = (event: Readonly<{ line: string; fields: Fields }>) => void;
