// The RPC library (src/rpc, docs/rpc.md), without a platform: a counter object behind the real server shell,
// reached through the real client over a namespace that hands out stubs made here.
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { ONE_CALL, costIn } from "../../src/core/cost.ts";
import { int, object } from "../../src/core/decode.ts";
import type { Option } from "../../src/core/option.ts";
import { getOr, map, none, option, some } from "../../src/core/option.ts";
import type { Client, Namespace, Sent, Wired } from "../../src/rpc/client.ts";
import { send } from "../../src/rpc/client.ts";
import type { Policy } from "../../src/rpc/policy.ts";
import { attemptBound, backoffCeiling, policy, problemsOf, runtimeRetry, schedule, worstCase } from "../../src/rpc/policy.ts";
import type { Action, Event as SendEvent, Landing, Plan } from "../../src/rpc/sends.ts";
import { begun, maxSends, step as sendStep } from "../../src/rpc/sends.ts";
import type { Call, Fault, Faults, Fields, Protocol, Wire } from "../../src/rpc/protocol.ts";
import { factsOf, noFaults } from "../../src/rpc/protocol.ts";
import type { Replies, Server } from "../../src/rpc/server.ts";
import { serverOf } from "../../src/rpc/server.ts";
import type { Sql } from "../../src/rpc/sqlite.ts";
import { NOTHING_SPENT, sqlReplies } from "../../src/rpc/sqlite.ts";

// ---- a protocol in a dozen lines: a counter --------------------------------------------------------------
type Message = Readonly<{ t: "get" }> | Readonly<{ t: "add"; by: number }>;
type Reply = Readonly<{ count: number }>;
const COUNTER: Protocol<Message, Reply> = { object: "Counter", idempotency: { get: "natural", add: "memory" }, fields: { get: {}, add: { by: int } }, reply: object({ count: int }) };
const step = ({ state, message }: Readonly<{ state: number; message: Message }>): Readonly<{ state: number; reply: Reply }> => {
  const count = message.t === "add" ? state + message.by : state;
  return { state: count, reply: { count } };
};

type Counter = Readonly<{ server: Server; stored: () => number; loads: () => number; lines: Fields[]; clock: { now: number }; chaos: { faults: Faults } }>;
const counter = (replies: (clock: { now: number }) => Option<Replies>): Counter => {
  const disk = { count: 0, loads: 0 };
  const clock = { now: 1_000 };
  const lines: Fields[] = [];
  const chaos = { faults: noFaults };
  const server = serverOf<Message, Reply, number>({
    protocol: COUNTER,
    step,
    store: { transaction: (work) => work(), load: () => ((disk.loads += 1), disk.count), save: ({ after }) => void (disk.count = after), spent: () => NOTHING_SPENT },
    replies: replies(clock),
    observe: () => none,
    faults: (attempt) => chaos.faults(attempt),
    build: () => "build-server",
    sink: ({ fields }) => void lines.push(fields),
    now: () => clock.now,
  });
  return { server, stored: () => disk.count, loads: () => disk.loads, lines, clock, chaos };
};
const sqlite = (): Sql => {
  const database = new DatabaseSync(":memory:");
  // Like SqlStorage, a statement runs when it is given, not when its rows are read.
  return {
    exec: (query, ...bindings) => {
      const rows = database.prepare(query).all(...(bindings as (string | number)[]));
      return { toArray: () => rows };
    },
  };
};
const remembering = (bounds: Readonly<{ max_count: number; max_age_ms: number }>) => (): Option<Replies> => some(sqlReplies({ sql: sqlite(), ...bounds }));
const call = (message: unknown, operation_id: string): Call => ({ message, call_id: `call-${operation_id}`, operation_id, attempt: 1, caller_build: "build-caller", fault: none });

test("the shell: a message is decoded, stepped and answered with the server's facts; what it cannot read is `unsupported`, changes nothing and never throws", async () => {
  const { server, stored, loads, lines } = counter(remembering({ max_count: 8, max_age_ms: 1_000 }));
  const first = await server.handle(call({ t: "add", by: 2 }, "a"));
  expect(first).toEqual({ t: "answered", reply: { count: 2 }, facts: { server_build: "build-server", ran_ms: 0, woke: true, sql_statements: 0, rows_read: 0, rows_written: 0, replayed: false, rerun: false, fault: "" } });
  // the state is held in memory from then on: no second load, and the same (operation, attempt) again is a re-run
  const again = await server.handle(call({ t: "get" }, "b"));
  const rerun = await server.handle(call({ t: "get" }, "b"));
  expect([again.facts.woke, loads(), rerun.facts.rerun]).toEqual([false, 1, true]);
  // version skew, every way a caller can be ahead of (or unlike) the object
  const unsupported = await Promise.all([call({ t: "reset" }, "c"), call({ t: "add", by: "two" }, "d"), call("add", "e"), { message: { t: "get" } }, "nonsense"].map((raw) => server.handle(raw)));
  expect(unsupported.map((wire) => (wire.t === "unsupported" ? wire.reason : wire.t))).toEqual(["unknown_kind", "undecodable_message", "unknown_kind", "undecodable_call", "undecodable_call"]);
  expect(stored()).toBe(2);
  expect(lines[0]).toMatchObject({ object: "Counter", kind: "add", outcome: "answered", call_id: "call-a", attempt: 1, caller_build: "build-caller", server_build: "build-server", skew: true, woke: true });
  expect(lines[3]).toMatchObject({ kind: "", outcome: "unsupported", reason: "unknown_kind" });
  // a kind that needs the reply memory cannot be served without one: found when the server is made, not on a call
  expect(() => counter(() => none)).toThrow("reply memory");
});

test("the reply memory: the same operation again gets the reply it got and does not run again, until the memory's bounds are passed", async () => {
  const { server, stored, clock } = counter(remembering({ max_count: 2, max_age_ms: 1_000 }));
  const add = (operation_id: string): Promise<Wire> => server.handle(call({ t: "add", by: 1 }, operation_id));
  const [once, twice] = [await add("a"), await add("a")];
  expect([once.t === "answered" && once.reply, twice.t === "answered" && twice.reply, twice.facts.replayed, stored()]).toEqual([{ count: 1 }, { count: 1 }, true, 1]);
  // past max_count: "a" is the oldest of three and is forgotten, so it runs again
  clock.now += 1;
  await add("b");
  clock.now += 1;
  await add("c");
  expect([(await add("c")).facts.replayed, (await add("a")).facts.replayed, stored()]).toEqual([true, false, 4]);
  // past max_age_ms: remembered, but too old to be believed
  clock.now += 5_000;
  expect([(await add("a")).facts.replayed, stored()]).toEqual([false, 5]);
  // a naturally idempotent kind never touches the memory
  expect((await server.handle(call({ t: "get" }, "a"))).facts.replayed).toBe(false);
});

// ---- the policy and its schedule -------------------------------------------------------------------------
const POLICY: Policy = { total_ms: 400, attempt_ms: 100, attempts: 3, backoff: { base_ms: 5, max_ms: 20, jitter: "full" }, hedge: none, runtime_retries: 0 };
// A small deterministic generator (mulberry32): the property below is the same on every run.
const seeded = (seed: number) => {
  const state = { a: seed };
  return (): number => {
    state.a = (state.a + 0x6d2b79f5) | 0;
    const t = Math.imul(state.a ^ (state.a >>> 15), 1 | state.a);
    const u = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((u ^ (u >>> 14)) >>> 0) / 4294967296;
  };
};

test("a policy is checked where it is defined, and says what it can cost", () => {
  expect(policy(POLICY)).toBe(POLICY);
  expect(() => policy({ ...POLICY, attempt_ms: 500 })).toThrow("attempt_ms");
  const unsound: readonly Policy[] = [{ ...POLICY, attempts: 4 }, { ...POLICY, runtime_retries: 1 }, { ...POLICY, hedge: some({ after_ms: 100 }) }, { ...POLICY, attempts: 1, hedge: some({ after_ms: 50 }) }, { ...POLICY, backoff: { base_ms: 30, max_ms: 20, jitter: "full" } }];
  expect(unsound.map((p) => problemsOf(p).length)).toEqual([1, 1, 1, 1, 1]);
  // 3 attempts of 100 ms and backoffs of at most 10 and 20: 330 ms, inside the 400 total; the runtime layer follows
  expect([worstCase(POLICY), runtimeRetry(POLICY)]).toEqual([{ sends: 3, unbounded_ms: 330, ms: 330 }, { maxRetries: 0, timeoutMs: 500 }]);
  expect([worstCase({ ...POLICY, attempt_ms: 2_000, total_ms: 3_000, runtime_retries: 2 }), runtimeRetry({ ...POLICY, attempt_ms: 2_000, total_ms: 3_000, runtime_retries: 2 })]).toEqual([{ sends: 9, unbounded_ms: 6_030, ms: 3_000 }, { maxRetries: 2, timeoutMs: 2_000 }]);
});

test("the schedule, for 2,000 random policies with every attempt failing: never more attempts than allowed, no wait over its ceiling, nothing begun at or after total_ms", () => {
  const random = seeded(7);
  const within = (low: number, high: number): number => low + Math.floor(random() * (high - low + 1));
  const broken = Array.from({ length: 2_000 }, () => {
    const total_ms = within(1, 5_000);
    const drawn: Policy = { total_ms, attempt_ms: within(1, total_ms), attempts: within(1, 3), backoff: { base_ms: within(0, 200), max_ms: within(200, 2_000), jitter: "full" }, hedge: none, runtime_retries: 0 };
    // Each attempt takes some share of its bound and fails; then the schedule says what happens.
    const walk = (made: number, elapsed_ms: number, trail: readonly string[]): readonly string[] => {
      const bound = attemptBound({ policy: drawn, elapsed_ms });
      const after = elapsed_ms + Math.floor(random() * (bound + 1));
      const next = schedule({ policy: drawn, attempt: made, elapsed_ms: after, random: random() });
      const wrong = [
        ...(made > drawn.attempts ? ["too many attempts"] : []),
        ...(elapsed_ms >= total_ms ? ["an attempt began at or after total_ms"] : []),
        ...(after > total_ms ? ["an attempt outlived total_ms"] : []),
        ...(next.t === "wait" && (next.ms > backoffCeiling(drawn.backoff, made) || after + next.ms >= total_ms) ? ["a wait over its ceiling or past total_ms"] : []),
        ...(next.t === "stop" && next.ended === "attempts_exhausted" && made < drawn.attempts ? ["stopped with attempts left and time left"] : []),
      ];
      return next.t === "wait" ? walk(made + 1, after + next.ms, [...trail, ...wrong]) : [...trail, ...wrong];
    };
    return problemsOf(drawn).length > 0 ? ["drew an unsound policy"] : walk(1, 0, []);
  }).flat();
  expect(broken).toEqual([]);
  // the jitter is full: from nothing up to the ceiling, which doubles and is capped
  expect([1, 2, 3, 9].map((attempt) => backoffCeiling(POLICY.backoff, attempt))).toEqual([10, 20, 20, 20]);
  expect([schedule({ policy: POLICY, attempt: 1, elapsed_ms: 0, random: 0 }), schedule({ policy: POLICY, attempt: 1, elapsed_ms: 0, random: 0.999 }), schedule({ policy: POLICY, attempt: 3, elapsed_ms: 0, random: 0 }), schedule({ policy: POLICY, attempt: 1, elapsed_ms: 395, random: 0.999 })]).toEqual([
    { t: "wait", ms: 0 },
    { t: "wait", ms: 9 },
    { t: "stop", ended: "attempts_exhausted" },
    { t: "stop", ended: "total_timeout" },
  ]);
});

// ---- the client: a stub per attempt, and what is tried again -----------------------------------------------
// A namespace whose every stub is made here and kept, so a test can say which stub each attempt used.
// `behave`: what the n-th stub's `rpc` does (n from 1).
const marked = (marks: Readonly<Record<string, boolean>>): Error => Object.assign(new Error("injected"), marks);
type World = Readonly<{ namespace: Namespace; stubs: Wired[]; options: DurableObjectNamespaceGetDurableObjectOptions[]; lines: Fields[]; client: Client }>;
const world = (behave: (stub: number, call: Call) => unknown, faults: Faults = noFaults): World => {
  const stubs: Wired[] = [];
  const options: DurableObjectNamespaceGetDurableObjectOptions[] = [];
  const lines: Fields[] = [];
  const namespace: Namespace = {
    getByName: (_name, given) => {
      const index = stubs.length + 1;
      const stub: Wired = { rpc: (sent) => behave(index, sent) };
      stubs.push(stub);
      options.push(given);
      return stub;
    },
    jurisdiction: () => namespace,
  };
  const ids = { next: 0 };
  const client: Client = { build: () => "build-caller", sink: ({ fields }) => void lines.push(fields), pass: (work) => work(), faults, now: Date.now, random: () => 0, id: () => `id-${(ids.next += 1)}` };
  return { namespace, stubs, options, lines, client };
};
const sendTo = (w: World, message: Message): Promise<Sent<Reply>> =>
  send({ client: w.client, protocol: COUNTER, address: { namespace: w.namespace, name: "counter", jurisdiction: none, location_hint: none }, site: "counter", message, policy: POLICY, operation_id: none });

test("a second attempt after the first threw is made on a new stub, with the same operation id, and the call says so", async () => {
  const { server } = counter(remembering({ max_count: 8, max_age_ms: 60_000 }));
  const seen: Call[] = [];
  const w = world((stub, sent) => {
    seen.push(sent);
    // the first stub does the work and then loses the answer: the add has happened
    const wire = server.handle(sent);
    return stub === 1 ? wire.then(() => Promise.reject(marked({ retryable: true }))) : wire;
  });
  const sent = await sendTo(w, { t: "add", by: 5 });
  expect(sent).toMatchObject({ t: "answered", reply: { count: 5 }, attempt: 2, attempts: 2, facts: { replayed: true, server_build: "build-server" } });
  expect([w.stubs.length, w.stubs[0] === w.stubs[1], seen.map((c) => c.attempt), new Set(seen.map((c) => c.operation_id)).size]).toEqual([2, false, [1, 2], 1]);
  expect(w.options[0]).toEqual({ retry: { maxRetries: 0, timeoutMs: 500 } });
  expect(w.lines).toHaveLength(1);
  expect(w.lines[0]).toMatchObject({ site: "counter", object: "Counter", kind: "add", outcome: "answered", ended: "answered", attempts: 2, answered_by: 2, "attempt.1.outcome": "transient", "attempt.2.outcome": "answered", bound_ms: 400, attempt_ms: 100, caller_build: "build-caller", server_build: "build-server", skew: true, replayed: true, hedged: false });
});

test("what is tried again: a transient error until the attempts run out, an overloaded object never, an unmarked error never, an attempt that stalls as if it were transient", async () => {
  const failing = async (thrown: () => unknown): Promise<readonly unknown[]> => {
    const w = world(thrown);
    const sent = await sendTo(w, { t: "get" });
    return [sent.t, sent.t === "error" ? sent.class : "", sent.t === "error" || sent.t === "timeout" ? sent.ended : "", w.stubs.length, new Set(w.stubs).size];
  };
  expect(await failing(() => Promise.reject(marked({ retryable: true })))).toEqual(["error", "transient", "attempts_exhausted", 3, 3]);
  expect(await failing(() => Promise.reject(marked({ retryable: true, overloaded: true })))).toEqual(["error", "overloaded", "overloaded", 1, 1]);
  expect(await failing(() => Promise.reject(marked({ remote: true })))).toEqual(["error", "fatal", "fatal", 1, 1]);
  expect(await failing(() => new Promise(() => none))).toEqual(["timeout", "", "attempts_exhausted", 3, 3]);
  // an object from before the wire method: not an error, a skew the caller must name a fallback for
  const old = world(() => Promise.reject(new TypeError('The RPC receiver does not implement the method "rpc".')));
  expect(await sendTo(old, { t: "get" })).toMatchObject({ t: "unsupported", reason: "no_method", attempts: 1 });
  expect(old.lines[0]).toMatchObject({ outcome: "unsupported", reason: "no_method", skew: false, server_build: "" });
});

test("a hedge: an attempt still out after `after_ms` is joined by the next, on its own stub, and the first answer wins", async () => {
  const { server } = counter(remembering({ max_count: 8, max_age_ms: 60_000 }));
  const w = world((stub, sent) => (stub === 1 ? new Promise(() => none) : server.handle(sent)));
  const started = Date.now();
  const sent = await send({ client: w.client, protocol: COUNTER, address: { namespace: w.namespace, name: "counter", jurisdiction: none, location_hint: none }, site: "counter", message: { t: "get" }, policy: { ...POLICY, hedge: some({ after_ms: 20 }) }, operation_id: some("mine") });
  expect([sent.t, sent.t === "answered" && sent.attempt, w.stubs.length, Date.now() - started < 90]).toEqual(["answered", 2, 2, true]);
  expect(w.lines[0]).toMatchObject({ hedged: true, answered_by: 2, "attempt.1.outcome": "abandoned", "attempt.2.outcome": "answered", backoff_ms: 0 });
});

// ---- fault injection: the hook on both sides --------------------------------------------------------------
// The first attempt of a call gets the fault; the policy allows three attempts, and the object is the counter.
const firstAttempt = (side: "client" | "server", fault: Fault): Faults => (attempt) => (attempt.side === side && attempt.attempt === 1 ? some(fault) : none);
const injectedInto = async (side: "client" | "server", fault: Fault): Promise<readonly unknown[]> => {
  const held = counter(remembering({ max_count: 8, max_age_ms: 60_000 }));
  held.chaos.faults = side === "server" ? firstAttempt(side, fault) : noFaults;
  const w = world((_stub, sent) => held.server.handle(sent), side === "client" ? firstAttempt(side, fault) : noFaults);
  const sent = await sendTo(w, { t: "add", by: 1 });
  const line = w.lines[0] as Fields;
  return [sent.t === "answered" ? `answered by ${sent.attempt}` : sent.t === "unsupported" ? sent.reason : sent.t === "error" ? sent.class : sent.ended, held.stored(), w.stubs.length, line["fault.injected"], getOr(option(line["attempt.1.fault"]), ""), held.lines.filter((l) => l["fault.injected"] === true).length];
};

test("each injected fault takes the path of the real one, on either side, and the call says a fault was injected", async () => {
  // [outcome, the count stored, stubs made, fault.injected, attempt.1.fault, the object's lines marked injected]
  // An attempt the caller's side fails, stalls or refuses is never sent, so it makes no stub.
  expect(await injectedInto("client", { t: "delay", ms: 20 })).toEqual(["answered by 1", 1, 1, true, "client:delay", 0]);
  expect(await injectedInto("client", { t: "stall" })).toEqual(["answered by 2", 1, 1, true, "client:stall", 0]);
  expect(await injectedInto("client", { t: "transient" })).toEqual(["answered by 2", 1, 1, true, "client:transient", 0]);
  expect(await injectedInto("client", { t: "overloaded" })).toEqual(["overloaded", 0, 0, true, "client:overloaded", 0]);
  expect(await injectedInto("client", { t: "fatal" })).toEqual(["fatal", 0, 0, true, "client:fatal", 0]);
  expect(await injectedInto("client", { t: "unsupported" })).toEqual(["no_method", 0, 0, true, "client:unsupported", 0]);
  expect(await injectedInto("server", { t: "delay", ms: 20 })).toEqual(["answered by 1", 1, 1, true, "server:delay", 1]);
  expect(await injectedInto("server", { t: "transient" })).toEqual(["answered by 2", 1, 2, true, "server:thrown", 1]);
  expect(await injectedInto("server", { t: "overloaded" })).toEqual(["overloaded", 0, 1, true, "server:thrown", 1]);
  expect(await injectedInto("server", { t: "fatal" })).toEqual(["fatal", 0, 1, true, "server:thrown", 1]);
  expect(await injectedInto("server", { t: "unsupported" })).toEqual(["unknown_kind", 0, 1, true, "server:unsupported", 1]);
  // a stall is the caller's to inject: the object ignores it, and nothing is marked
  expect(await injectedInto("server", { t: "stall" })).toEqual(["answered by 1", 1, 1, false, "", 0]);
});

test("the object injects the fault its caller sent in the envelope, and an envelope without one, or with one it does not know, is an ordinary call", async () => {
  const { server, stored, lines } = counter(remembering({ max_count: 8, max_age_ms: 60_000 }));
  const add = (operation_id: string): Call => call({ t: "add", by: 1 }, operation_id);
  const carried = await server.handle({ ...add("a"), fault: some({ t: "unsupported" }) });
  // a caller from before the field, and a caller from after this code with a fault this code has never heard of
  const { fault: _none, ...old } = add("b");
  const plain = await server.handle(old);
  const newer = await server.handle({ ...add("c"), fault: { t: "some", value: { t: "explode" } } });
  expect([carried.t, carried.facts.fault, plain.t, plain.facts.fault, newer.t, newer.facts.fault, stored(), lines.map((line) => line["fault.injected"])]).toEqual(["unsupported", "unsupported", "answered", "", "answered", "", 2, [true, false, false]]);
  await expect(server.handle({ ...add("d"), fault: some({ t: "fatal" }) })).rejects.toMatchObject({ name: "InjectedFault" });
});

test("a reply lost after the step was committed: an `add`, which is not idempotent, is still applied once, because the next attempt replays the reply", async () => {
  // lost by the object after its commit, and lost on the way back to the caller: the same for the count
  expect(await injectedInto("server", { t: "reply_lost" })).toEqual(["answered by 2", 1, 2, true, "server:thrown", 1]);
  expect(await injectedInto("client", { t: "reply_lost" })).toEqual(["answered by 2", 1, 2, true, "client:reply_lost", 0]);
  // the control: without a reply memory behind it, the same fault applies the message twice
  const plain = { count: 0 };
  const chaos = { faults: firstAttempt("server", { t: "reply_lost" }) };
  const NAIVE: Protocol<Message, Reply> = { ...COUNTER, idempotency: { get: "natural", add: "natural" } };
  const server = serverOf<Message, Reply, number>({ protocol: NAIVE, step, store: { transaction: (work) => work(), load: () => plain.count, save: ({ after }) => void (plain.count = after), spent: () => NOTHING_SPENT }, replies: none, observe: () => none, faults: (attempt) => chaos.faults(attempt), build: () => "b", sink: () => none, now: Date.now });
  const sent = await sendTo(world((_stub, call_) => server.handle(call_)), { t: "add", by: 1 });
  expect([sent.t, plain.count]).toEqual(["answered", 2]);
});

// ---- cost, across version skew (docs/internals.md "Cost") ------------------------------------------------
test("an object from before costs were counted is read as one call that used nothing, never as a failure", () => {
  expect(costIn({ cls: "issue", name: "n", via: "direct" })).toEqual(ONE_CALL);
  expect(costIn({ cls: "issue", name: "n", via: "direct", cost: { rows_written: 3 } })).toEqual({ ...ONE_CALL, rows_written: 3 });
  expect(map(factsOf({ server_build: "b", ran_ms: 1, woke: false, sql_statements: 2, replayed: false, rerun: false }), (facts) => [facts.rows_read, facts.rows_written])).toEqual(some([0, 0]));
});

// ---- the sends of a plain-method call (src/rpc/sends.ts) ----------------------------------------------------
test("a plain-method call is at most three sends: one hedge for a late first send, one retry for a transient failure, none after an overloaded one, nothing begun past the bound", () => {
  const plan: Plan = { total_ms: 1_000, hedge: some({ after_ms: 250 }), retry: some({ base_ms: 50, max_ms: 250, jitter: "full" }) };
  const landed = ({ attempt, landing, elapsed_ms }: Readonly<{ attempt: number; landing: Landing; elapsed_ms: number }>): SendEvent => ({ t: "landed", attempt, landing, elapsed_ms, random: 0.5 });
  // What the machine does, in order, for a history of events.
  const told = (action: Action): string => (action.t === "send" ? `send ${action.attempt}` : action.t === "wait" ? `wait ${action.ms}` : `finish ${action.answered_by}`);
  const run = ({ plan: given, events }: Readonly<{ plan: Plan; events: readonly SendEvent[] }>): readonly string[] =>
    events.reduce(
      (at, event) => {
        const next = sendStep({ plan: given, state: at.state, event });
        return { state: next.state, did: [...at.did, ...next.actions.map(told)] };
      },
      { state: begun.state, did: begun.actions.map(told) },
    ).did;
  const HEDGE: SendEvent = { t: "hedge_due" };
  const RETRY: SendEvent = { t: "retry_due" };
  expect([
    // a transient failure: a backoff (half of min(250, 2 * 50)), one retry; no hedge joins it; a second transient failure is the end
    run({ plan, events: [landed({ attempt: 1, landing: "transient", elapsed_ms: 5 }), RETRY, HEDGE, landed({ attempt: 2, landing: "transient", elapsed_ms: 80 })] }),
    // a late first send: the hedge; one transient failure is retried, the next is not, and the third send's answer is the call's
    run({ plan, events: [HEDGE, landed({ attempt: 2, landing: "transient", elapsed_ms: 300 }), RETRY, landed({ attempt: 1, landing: "transient", elapsed_ms: 400 }), landed({ attempt: 3, landing: "answered", elapsed_ms: 500 })] }),
    // overloaded: never sent again, not by a hedge that comes due, not by a retry that was waiting
    run({ plan, events: [landed({ attempt: 1, landing: "overloaded", elapsed_ms: 5 }), HEDGE, RETRY] }),
    run({ plan, events: [HEDGE, landed({ attempt: 1, landing: "transient", elapsed_ms: 300 }), landed({ attempt: 2, landing: "overloaded", elapsed_ms: 310 }), RETRY] }),
    // any other failure is not sent again, and a send still out is waited for
    run({ plan, events: [landed({ attempt: 1, landing: "fatal", elapsed_ms: 5 }), HEDGE] }),
    run({ plan, events: [HEDGE, landed({ attempt: 1, landing: "fatal", elapsed_ms: 300 }), landed({ attempt: 2, landing: "answered", elapsed_ms: 400 })] }),
    // a backoff that would end at or past the bound is not begun
    run({ plan, events: [landed({ attempt: 1, landing: "transient", elapsed_ms: 950 })] }),
    // a plan with no retry (a shard read), and one with no hedge
    run({ plan: { ...plan, retry: none }, events: [landed({ attempt: 1, landing: "transient", elapsed_ms: 5 })] }),
    run({ plan: { ...plan, hedge: none }, events: [HEDGE, landed({ attempt: 1, landing: "transient", elapsed_ms: 300 }), RETRY] }),
  ]).toEqual([
    ["send 1", "wait 50", "send 2", "finish 0"],
    ["send 1", "send 2", "wait 50", "send 3", "finish 3"],
    ["send 1", "finish 0"],
    ["send 1", "send 2", "wait 50", "finish 0"],
    ["send 1", "finish 0"],
    ["send 1", "send 2", "finish 2"],
    ["send 1", "finish 0"],
    ["send 1", "finish 0"],
    ["send 1", "wait 50", "send 2"],
  ]);
  expect([maxSends(plan), maxSends({ ...plan, retry: none }), maxSends({ ...plan, hedge: none })]).toEqual([3, 2, 2]);
});
