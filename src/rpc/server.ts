// The object's side: a shell around a PURE step, in the shape of a GenServer.
//
//   call -> decode -> (reply memory) -> load state if not held -> step({ state, message }) -> save what changed -> reply
//
// The shell never throws at a caller for a message it cannot read: an unknown kind, or fields that do not decode,
// is answered `unsupported`. Load, step, save and the reply memory happen in ONE storage transaction. The state
// is held in memory between calls and loaded from storage only when the object has just started (`woke`).
// Every call is reported through the sink: one `rpc.served` line. docs/rpc.md is the manual.
import { json } from "../core/decode.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, map, none, orElse, some } from "../core/option.ts";
import type { Call, Facts, Faults, Protocol, Sink, Tagged, Unsupported, Wire } from "./protocol.ts";
import { METHOD, injectedError, pause, receive } from "./protocol.ts";
import type { Spent } from "./sqlite.ts";

// Where the state lives. `transaction` runs its work atomically (Durable Objects: ctx.storage.transactionSync).
// `save` is given both states and writes only what differs. `spent`: SQL statements run so far and the rows they
// read and wrote (sqlite.ts counts them; a store that does not count answers NOTHING_SPENT).
export type Store<S> = Readonly<{ transaction: <T>(work: () => T) => T; load: () => S; save: (change: Readonly<{ before: S; after: S }>) => void; spent: () => Spent }>;

// The reply memory: operation id -> the reply given, kept in the object's own storage and written in the step's
// transaction. It makes a message that is not naturally idempotent effectively-once: the same operation again
// gets the reply it got, and the step does not run. Bounded both ways: at most `max_count` replies, none older
// than `max_age_ms`. Past either bound an operation is forgotten, and sending it again runs it again.
export type Remembered = Readonly<{ operation_id: string; at: number; reply: string }>;
export type Replies = Readonly<{
  max_count: number;
  max_age_ms: number;
  recall: (operation_id: string) => Option<Remembered>;
  remember: (entry: Remembered) => void;
  // Drop every reply older than `since`, then all but the newest `max_count`.
  prune: (keep: Readonly<{ since: number; max_count: number }>) => void;
}>;

export type Step<M, R, S> = (stepping: Readonly<{ state: S; message: M }>) => Readonly<{ state: S; reply: R }>;
// A step that ran and was committed.
export type Stepped<M, R, S> = Readonly<{ message: M; before: S; after: S; reply: R }>;
// `observe`: told of every step once it is committed, for what the application logs about it (not told of a
// replayed reply: no step ran). `faults`: the faults to inject (`noFaults` for none).
export type Serving<M extends Tagged, R, S> = Readonly<{
  protocol: Protocol<M, R>;
  step: Step<M, R, S>;
  store: Store<S>;
  replies: Option<Replies>;
  observe: (stepped: Stepped<M, R, S>) => void;
  faults: Faults;
  build: () => string;
  sink: Sink;
  now: () => number;
}>;
// `handle`: the body of the wire method.
export type Server = Readonly<{ handle: (call: unknown) => Promise<Wire> }>;

// How many (operation, attempt) pairs an object remembers having seen, in memory, to tell a runtime retry.
const SEEN = 64;

export const serverOf = <M extends Tagged, R, S>({ protocol, step, store, replies, observe, faults, build, sink, now }: Serving<M, R, S>): Server => {
  // A protocol is checked where its server is made: a kind that needs the reply memory needs one to exist.
  if (replies.t === "none" && Object.values(protocol.idempotency).includes("memory")) {
    throw new Error(`rpc server ${protocol.object}: a message kind needs the reply memory and none was given`);
  }
  const held: { state: Option<S>; loads: number } = { state: none, loads: 0 };
  const seen: string[] = [];
  const current = (): S => {
    const state = held.state.t === "some" ? held.state.value : store.load();
    held.loads += held.state.t === "some" ? 0 : 1;
    held.state = some(state);
    return state;
  };
  // Inside a transaction: load, step, save.
  const advance = (message: M): Stepped<M, R, S> => {
    const before = current();
    const next = step({ state: before, message });
    store.save({ before, after: next.state });
    return { message, before, after: next.state, reply: next.reply };
  };
  // The state held in memory moves only once the transaction has returned: a transaction that fails leaves it be.
  const keep = (stepped: Stepped<M, R, S>): Stepped<M, R, S> => {
    held.state = some(stepped.after);
    observe(stepped);
    return stepped;
  };

  type Ran = Readonly<{ reply: unknown; replayed: boolean; stepped: Option<Stepped<M, R, S>> }>;
  const run = ({ message, memory, operation_id }: Readonly<{ message: M; memory: Option<Replies>; operation_id: string }>): Ran => {
    const ran = store.transaction((): Ran => {
      const at = now();
      const recalled = andThen(memory, (m) => andThen(m.recall(operation_id), (r) => (r.at >= at - m.max_age_ms ? json(r.reply) : none)));
      const fresh = (): Ran => {
        const stepped = advance(message);
        map(memory, (m) => {
          m.remember({ operation_id, at, reply: JSON.stringify(stepped.reply) });
          m.prune({ since: at - m.max_age_ms, max_count: m.max_count });
        });
        return { reply: stepped.reply, replayed: false, stepped: some(stepped) };
      };
      return recalled.t === "some" ? { reply: recalled.value, replayed: true, stepped: none } : fresh();
    });
    map(ran.stepped, keep);
    return ran;
  };

  const handle = async (raw: unknown): Promise<Wire> => {
    const began = now();
    const [before, loads] = [store.spent(), held.loads];
    const received = receive({ protocol, call: raw });
    const from: Option<Call> = received.t === "message" ? some(received.call) : received.call;
    const key = getOr(map(from, (c) => `${c.operation_id}/${c.attempt}`), "");
    const rerun = key !== "" && seen.includes(key);
    seen.push(key);
    seen.splice(0, Math.max(0, seen.length - SEEN));
    // A fault to inject, for a message that was understood: what this object's own `faults` says, and failing
    // that what the caller sent along in the envelope. A stall is the caller's to inject, not the object's.
    const asked = received.t === "message" ? orElse(faults({ side: "server", object: protocol.object, message_kind: received.message.t, attempt: received.call.attempt, operation_id: received.call.operation_id }), () => received.call.fault) : none;
    const fault = asked.t === "some" && asked.value.t !== "stall" ? asked.value.t : "";
    await (asked.t === "some" && asked.value.t === "delay" ? pause(asked.value.ms) : Promise.resolve());
    const runs = received.t === "message" && !["transient", "overloaded", "fatal", "unsupported"].includes(fault);
    const ran = received.t === "message" && runs ? some(run({ message: received.message, memory: received.idempotency === "memory" ? replies : none, operation_id: received.call.operation_id })) : none;
    const spent = store.spent();
    const facts: Facts = { server_build: build(), ran_ms: now() - began, woke: held.loads > loads, sql_statements: spent.statements - before.statements, rows_read: spent.rows_read - before.rows_read, rows_written: spent.rows_written - before.rows_written, replayed: getOr(map(ran, (r) => r.replayed), false), rerun, fault };
    const refused: Unsupported = received.t === "unsupported" ? received.reason : "unknown_kind";
    const wire: Wire = ran.t === "some" ? { t: "answered", reply: ran.value.reply, facts } : { t: "unsupported", reason: refused, facts };
    // What an injected fault throws in place of the answer. `reply_lost` throws after the step was committed.
    const thrown: Option<Error> =
      fault === "transient" || fault === "reply_lost"
        ? some(injectedError({ retryable: true, overloaded: false }))
        : fault === "overloaded"
          ? some(injectedError({ retryable: true, overloaded: true }))
          : fault === "fatal"
            ? some(injectedError({ retryable: false, overloaded: false }))
            : none;
    const caller_build = getOr(map(from, (c) => c.caller_build), "");
    sink({
      line: "rpc.served",
      fields: {
        call_id: getOr(map(from, (c) => c.call_id), ""),
        attempt: getOr(map(from, (c) => c.attempt), 0),
        object: protocol.object,
        method: METHOD,
        kind: received.t === "message" ? received.message.t : received.kind,
        outcome: thrown.t === "some" ? "threw" : wire.t,
        ...(thrown.t === "none" && wire.t === "unsupported" ? { reason: wire.reason } : {}),
        caller_build,
        server_build: facts.server_build,
        skew: caller_build !== "" && caller_build !== facts.server_build,
        ran_ms: facts.ran_ms,
        woke: facts.woke,
        sql_statements: facts.sql_statements,
        rows_read: facts.rows_read,
        rows_written: facts.rows_written,
        replayed: facts.replayed,
        rerun,
        "fault.injected": fault !== "",
        ...(fault === "" ? {} : { "fault.kind": fault }),
      },
    });
    if (thrown.t === "some") {
      throw thrown.value;
    }
    return wire;
  };
  return { handle };
};
