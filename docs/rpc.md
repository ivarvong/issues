# RPC between Workers and Durable Objects

The surface between a Worker and a Durable Object is a public API with version skew: Cloudflare does not update the two together, and an active object can keep running the code it has for up to five minutes after a deploy. On 2026-12-06 a deploy added two methods to `FlagReplicaDO` and called them in the same deploy; for one to two minutes the new gateway called old objects and got an anonymous `TypeError`, which were `503`s. This library is the answer to that: a client and a server in the shape of a GenServer, small enough to read in one sitting.

| File | Holds |
|---|---|
| [`src/rpc/protocol.ts`](../src/rpc/protocol.ts) | a protocol as data, the two envelopes, their decoders. Pure |
| [`src/rpc/policy.ts`](../src/rpc/policy.ts) | the policy of a call, its validation, the retry schedule. Pure |
| [`src/rpc/client.ts`](../src/rpc/client.ts) | `send`: the caller's only door |
| [`src/rpc/server.ts`](../src/rpc/server.ts) | `serverOf`: the object's shell around a pure step |
| [`src/rpc/sqlite.ts`](../src/rpc/sqlite.ts) | the shell's ports on a Durable Object's SQLite: statement counting, the reply memory's table |
| [`bin/rpc-lock.ts`](../bin/rpc-lock.ts), `rpc.lock` | the deploy gate: expand in one deploy, use in the next |

The library imports nothing from this service except the generic `Option` and decoder helpers in `src/core`. Everything about the service (which objects, which bounds, where telemetry goes, the fault-injection door) is handed to it as named fields; [`src/rpc.ts`](../src/rpc.ts) does that wiring. No function in it takes two positional arguments.

`FlagReplicaDO` is the first object on it. The other four classes still use plain RPC methods through `call`, `ask` and `attempted` in `src/rpc.ts`, and move later. `attempted` (the gateway's calls to an issue or namespace object, and a list's shard reads) borrows three things from the library without being on it: the error classes (`classOf`), the backoff (`backoffCeiling`, full jitter) and the words its telemetry uses (`attempts`, `answered_by`, `backoff_ms`, `attempt.N.outcome`, `attempt.N.ms`). Its rules are a machine of their own, [`src/rpc/sends.ts`](../src/rpc/sends.ts), described in [internals.md](internals.md#sends-to-an-issue-or-namespace-object): at most three sends, one of them a retry.

## The model

An object's **protocol** is data: a `Message` ADT tagged by `t`, one decoder per field of each kind, whether each kind is naturally idempotent, and one `Reply` decoder. Both sides of the wire decode with it.

The object exposes **one wire method**, `rpc(call)`. A call is an envelope of named fields:

```ts
type Call = { message: unknown; call_id: string; operation_id: string; attempt: number; caller_build: string };
```

The object's **server** decodes the envelope and the message. A kind it does not know, or fields it cannot read, is answered `unsupported`: a typed reply, never a throw. Otherwise it loads its state if it does not hold it in memory, runs a **pure step** `step({ state, message }) -> { state, reply }`, saves what changed, and answers, all in one storage transaction. The answer is an envelope too, and carries the object's own account of the call:

```ts
type Wire =
  | { t: "answered"; reply: unknown; facts: Facts }
  | { t: "unsupported"; reason: Unsupported; facts: Facts };
type Facts = { server_build: string; ran_ms: number; woke: boolean; sql_statements: number; rows_read: number; rows_written: number; replayed: boolean; rerun: boolean };
```

The caller's **client** has one door, `send`. It takes the object's address, the message, and a policy, and answers one of four outcomes that the caller must match on:

```ts
type Sent<R> =
  | { t: "answered"; reply: R; facts: Facts; attempt: number; attempts: number }
  | { t: "unsupported"; reason: Unsupported; facts: Option<Facts>; attempts: number }
  | { t: "timeout"; ended: "attempts_exhausted" | "total_timeout"; attempts: number }
  | { t: "error"; class: "transient" | "overloaded" | "fatal"; ended: ...; attempts: number };
```

## The five concerns

### 1. Time: a total, and a bound on every attempt

Every call has a `Policy`, required by the type. The library defaults nothing.

```ts
type Policy = {
  total_ms: number;        // the caller has an outcome by then, whatever happened; nothing starts after it
  attempt_ms: number;      // each attempt is given up on after this, or after what is left of total_ms
  attempts: number;        // the most attempts the library makes, the first included (at most 3)
  backoff: { base_ms: number; max_ms: number; jitter: "full" };
  hedge: Option<{ after_ms: number }>;
  runtime_retries: number; // the stub's own retry.maxRetries, per attempt (0 to 10)
};
```

A policy is validated where it is defined (`policy(...)` throws, so a module that defines an unsound one does not load, and neither a deploy's tests nor the Worker start): `attempt_ms <= total_ms`, at most 3 attempts, `base_ms <= max_ms`, a hedge needs a second attempt and an `after_ms` under `attempt_ms`, and `runtime_retries` is 0 when `attempt_ms` is under 500. `worstCase(policy)` says what a policy can cost.

An attempt that outlives its bound is abandoned: its late answer is ignored, its stub is never used again, and it counts as a transient failure. The platform does not time calls out by itself, so the race against a timer is the library's.

### 2. Trying again: two layers, both set by the policy

**A new stub for every attempt.** `send` takes an address (namespace, name, jurisdiction, location hint) and never a stub, and makes a stub for each attempt itself: the first send, a hedge, every retry. A caller cannot hand it a used stub because there is no field to put one in. The reason is Cloudflare's: "Many exceptions leave the DurableObjectStub in a 'broken' state", further calls on it fail at once with the first exception, and "you should avoid reusing a DurableObjectStub after it throws an exception"; the documentation's own retry loop is commented "Create a Durable Object stub for each attempt, because certain types of errors will break the Durable Object stub" ([error handling](https://developers.cloudflare.com/durable-objects/best-practices/error-handling/)).

**What is tried again** is decided from the error's own marks, as that page defines them:

| Class | Mark | The library |
|---|---|---|
| `transient` | `.retryable` is true ("transient"; "Retry it yourself only if requests to the Durable Object are idempotent") | waits a backoff, then tries again on a new stub, if attempts and time are left |
| `overloaded` | `.overloaded` is true ("should not be retried"; "retrying will worsen the overload") | ends the call: `error`, class `overloaded`. Checked first: an error marked both is overloaded |
| `fatal` | neither (the object's own code threw, `.remote`; or the error carries no mark) | ends the call: `error`, class `fatal` |
| an attempt given up on | no answer within `attempt_ms` | as `transient` |

Between attempts the wait is a full-jitter exponential backoff: a random share of `min(max_ms, base_ms * 2^n)` after `n` attempts. A wait that would end at or past `total_ms` is not begun; the call ends there (`total_timeout`). The decision is one pure function, `schedule({ policy, attempt, elapsed_ms, random }) -> wait | stop`, with the clock and the randomness injected; a property test walks it for 2,000 random policies.

**A hedge** is the next attempt begun early: if an attempt is still out after `after_ms`, the next joins it on its own stub and the first answer wins. It comes out of the same `attempts`.

**The runtime's own layer.** Beneath the library, the runtime retries a call by itself when it "fails with an error whose `.retryable` property is `true`" and the request did not reach the object or the connection dropped: by default "up to five attempts in total", with "exponential backoff and jitter", and "No retry starts more than 10 seconds after the initial call starts" ([automatic retries](https://developers.cloudflare.com/durable-objects/best-practices/automatic-retries/)). It does not retry an overloaded object or an error thrown by the object's code. These multiply: "each of your attempts can include retries by the runtime". So the library sets that layer too, on every stub it makes, from the same policy: `retry.maxRetries = runtime_retries`, and `retry.timeoutMs = attempt_ms` clamped to the platform's range of 500 to 60,000, so the runtime starts no retry of its own after the attempt was given up on. The platform's floor is 500 ms, so an attempt shorter than that takes no runtime retries at all (validated).

The worst case for a policy is `attempts * (1 + runtime_retries)` sends, inside `total_ms`. The library cannot see the runtime's retries from the caller's side. The object can: the same attempt of the same operation arriving twice is `rerun: true` on its `rpc.served` line.

The policies in use:

| Object | Calls | `total_ms` | `attempt_ms` | `attempts` | backoff | hedge | `runtime_retries` | Worst case |
|---|---|---|---|---|---|---|---|---|
| `FlagReplicaDO` | `read`, `prepare`, `accept`, `store` (`REPLICA_POLICY` in [`src/entry/flags.ts`](../src/entry/flags.ts)) | 300 | 300 | 2 | full jitter of 10 ms doubling, at most 50 | none | 0 | 2 sends in 300 ms. Unbounded it would be 2 x 300 + 20 = 620 ms; `total_ms` cuts it, so a second attempt happens only after a first that failed fast |

### 3. Idempotency: at-least-once delivery, effectively-once effect

Delivery is at least once. A hedge, a retry by the library and a retry by the runtime can each run a message twice, and a call that ended in `timeout` or `error` may have run. So the wire method is marked `retryable()` (which tells the runtime it may run it again), and that is only correct because of what follows.

Every call carries an **operation id**: the caller's (`operation_id: some(...)`, for instance an `Idempotency-Key`) or one made once per `send`. It is the same on every attempt of the call.

A protocol declares, per message kind:

- **`natural`**: running it twice leaves the same state and gives an equivalent reply (a read; "keep the greater of what you hold and this"). Nothing more is needed.
- **`memory`**: it is not. The server keeps a **reply memory**: operation id to the reply given, in the object's own storage, written in the same transaction as the step. The same operation again gets the reply it got, and the step does not run (`replayed: true`).

The memory is bounded by count and by age (`max_count`, `max_age_ms`, both given by the object). What is guaranteed is exactly that: **within those bounds, one operation id has one effect**, however many times it is delivered. Past either bound the operation is forgotten, and delivering it again runs it again. So the bounds must outlast every retry there can be: `max_age_ms` well over the longest `total_ms` of any caller (and over any client-side retry the operation id comes from), `max_count` over the operations that can arrive within that time. A server whose protocol has a `memory` kind and no reply memory does not construct. A reply must survive `JSON.stringify` to be remembered.

`FlagReplicaDO`'s four kinds are all natural, so it has no reply memory.

### 4. Version skew

Both envelopes carry a **build id**: the id of the Worker version the code was uploaded as, from the [version metadata binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/version-metadata/) (`VERSION: bindings.versionMetadata()` in `cloudflare.config.ts`, `env.VERSION.id`). Every call's telemetry has both and says whether they differ (`skew`).

Skew that matters is typed. `unsupported` has a reason:

| Reason | Found by | Means |
|---|---|---|
| `no_method` | the caller | the object runs code from before it had `rpc` at all (the runtime's `TypeError: The RPC receiver does not implement the method`) |
| `undecodable_call` | the object | the envelope itself did not decode |
| `unknown_kind` | the object | a message kind the object's code does not have |
| `undecodable_message` | the object | a kind it has, with fields it cannot read |
| `undecodable_reply` | the caller | the object answered and the caller cannot read the reply |

A caller must say what happens instead: `Sent` is an ADT and the match on it is exhaustive.

And skew is kept from happening by the **lock check**, below.

### 5. Telemetry

The library reports every call itself, through a sink it is given (`({ line, fields }) => void`), so no caller can forget to. Two lines:

**`rpc.call`**, one per call, by the caller:

| Field | Says |
|---|---|
| `call_id` | one id per call; the object's `rpc.served` lines carry it too |
| `site`, `object`, `kind` | the caller's name for the call, the object's class, the message kind |
| `outcome`, `ended` | `answered`, `unsupported`, `timeout`, `error`; and which limit ended the call: `answered`, `unsupported`, `attempts_exhausted`, `total_timeout`, `overloaded`, `fatal` |
| `reason`; `class`, `error.name` | why it was unsupported; the error's class and its JavaScript class name |
| `took_ms`, `bound_ms`, `attempt_ms` | the whole call; its `total_ms`; its per-attempt bound |
| `attempts`, `answered_by`, `hedged`, `backoff_ms` | attempts made; which one answered (0: none); whether a hedge was sent; total backoff waited |
| `attempt.N.outcome`, `attempt.N.ms` | each attempt: `answered`, `unsupported`, `timeout`, `transient`, `overloaded`, `fatal`, or `abandoned` (still out when the call ended) |
| `caller_build`, `server_build`, `skew` | both build ids, and whether they differ |
| `ran_ms`, `transit_ms`, `woke`, `sql_statements`, `rows_read`, `rows_written`, `replayed` | the object's facts, and the answering attempt's time less `ran_ms`. The rows are what the statements' cursors counted once run to their end, which is what the platform bills ([internals.md](internals.md), "Cost"); an object from before it counted them says nothing, which reads as 0 |

```json
{"span":"rpc.call","call_id":"7e9a6f14-cb21-458c-9f1f-462ef6ec050c","site":"flags.replica.1","object":"FlagReplicaDO","kind":"prepare","outcome":"answered","ended":"answered","took_ms":162,"bound_ms":300,"attempt_ms":300,"attempts":1,"answered_by":1,"hedged":false,"backoff_ms":0,"attempt.1.outcome":"answered","attempt.1.ms":162,"caller_build":"aa1f525a-b7a9-4dc8-8c18-9c05769e5601","server_build":"aa1f525a-b7a9-4dc8-8c18-9c05769e5601","skew":false,"ran_ms":1,"transit_ms":161,"woke":true,"sql_statements":5,"replayed":false}
```

**`rpc.served`**, one per arrival, by the object (also on the object's span, under `rpc.`):

```json
{"span":"rpc.served","call_id":"7e9a6f14-cb21-458c-9f1f-462ef6ec050c","attempt":1,"object":"FlagReplicaDO","method":"rpc","kind":"prepare","outcome":"answered","caller_build":"aa1f525a-b7a9-4dc8-8c18-9c05769e5601","server_build":"aa1f525a-b7a9-4dc8-8c18-9c05769e5601","skew":false,"ran_ms":1,"woke":true,"sql_statements":5,"replayed":false,"rerun":false}
```

Both lines are from the local runtime (one build, so `skew` is false; the first call to a replica that was never written: it woke, and ran two table probes, two `CREATE`s and one insert). A call that is not on the library yet has the common fields only:

```json
{"span":"rpc.call","call_id":"0ec25ae0-f778-4df6-b71d-aac000f2d5ab","site":"config","object":"","kind":"revocations","outcome":"answered","took_ms":9,"bound_ms":1250,"caller_build":"aa1f525a-b7a9-4dc8-8c18-9c05769e5601","server_build":""}
```

Neither line ever carries a message, a reply, an operation id (a caller may put a client's key there) or any free text. An unknown kind is not named: `kind` is empty.

Two honest limits. `ran_ms` is read from the runtime's clock, which only advances across I/O, so a step that does none (every step of `FlagReplicaDO`) reads 0 or 1 and `transit_ms` is nearly the whole attempt. And there is no field for where the object runs: the platform gives an object no cheap way to learn its own location (see "Not established").

## Fault injection

Both sides ask one injected function before they do anything with an attempt, and it answers with a fault or with none:

```ts
type Faults = (attempt: { side: "client" | "server"; object: string; message_kind: string; attempt: number; operation_id: string }) => Option<Fault>;
type Fault = { t: "delay"; ms: number } | { t: "stall" } | { t: "transient" } | { t: "overloaded" } | { t: "fatal" } | { t: "unsupported" } | { t: "reply_lost" };
```

`send` asks once per attempt, for both sides (`Client.faults`): its own fault, and the object's, which it sends in the call's envelope (`fault`). The object's shell asks its own hook once per message it understood (`Serving.faults`) and, when that says nothing, injects what the envelope carries. `noFaults` is the value for none. In this service the object's hook always says nothing, so an object decides nothing about faults, and the caller's decision comes from the fault rules armed on the unit of work that makes the call ([chaos.md](chaos.md)); `faults.decide` in [`src/rpc.ts`](../src/rpc.ts) is where a test puts a decision of its own. The envelope field is optional both ways: an object from before it ignores it, and an envelope without it, or with a fault the object does not know, is an ordinary call.

| Fault | At the caller (in place of the send) | At the object | What the call does with it |
|---|---|---|---|
| `delay { ms }` | waits, then sends | waits, then runs the step | answered late, or the attempt runs into `attempt_ms` |
| `stall` | the attempt never answers | ignored: a stall is the caller's | attempt timeout, then the next attempt |
| `transient` | throws an error marked `.retryable` | the same, before the step | retried on a new stub, after backoff |
| `overloaded` | throws an error marked `.overloaded` | the same, before the step | ends at once: `error`, class `overloaded` |
| `fatal` | throws an unmarked error | the same, before the step | ends at once: `error`, class `fatal` |
| `unsupported` | fails as a missing wire method does | answers `unsupported: unknown_kind`, step not run | `unsupported`: the caller's named fallback runs |
| `reply_lost` | sends, waits for the answer, then throws a transient error | runs and commits the step, then throws a transient error | retried: a natural kind runs again, a `memory` kind replays its reply |

Three rules.

- **After the injection point there is no special case.** The fault is a thrown error with the platform's own marks, a promise that never settles, or an ordinary `unsupported` answer; classification, retry, backoff, timeouts and the outcome are the code a real fault goes through. The tests assert the outcome of every kind on both sides, and a real object's faults across a real wire (`test/core/rpc.test.ts`, `test/faults/rpc.test.ts`).
- **Every injected fault is marked.** `rpc.call` has `fault.injected` (true or false, on every line) and `attempt.N.fault` (`client:<kind>`, `server:<kind>`, or `server:thrown` when the object threw the injected error); `rpc.served` has `fault.injected` and `fault.kind`. A call faulted by a rule also has `fault.rule`. How the SLO treats faulted requests is in [chaos.md](chaos.md), "Telemetry". The object's fault reaches the caller's line through the reply's facts, or through the thrown error's name (`InjectedFault`).
- **None costs one function call.** No allocation, no clock read, no await on the caller's side; on the object's side one already-resolved promise is awaited.

`reply_lost` is the test of idempotency: with a reply memory a non-idempotent message is applied once, and the control in the same test (the same message declared `natural`) is applied twice.

## Guarantees and non-guarantees

- **A caller always has an outcome by `total_ms`.** Nothing is begun after it: no attempt, no backoff.
- **No attempt reuses a stub.** By construction.
- **An object never throws at a caller for a message it cannot read.** It answers `unsupported`.
- **Load, step, save and the reply memory are one transaction.** State in memory moves only after it returns.
- **Delivery is at least once; with the reply memory, the effect is once within its bounds, and not past them.**
- **Not guaranteed:** that a call which ended `timeout` or `error` did not run. That replies of different attempts are byte-identical for a natural kind. Ordering between calls. Anything about messages past the reply memory's bounds.
- **A step is synchronous and pure.** A step that must call another object (an entity's index put) needs effects returned as data and run by the shell; that is not built yet, and is the first thing the entity objects will need.

## The lock check: expand, then use

`rpc.lock` records the wire surface of the objects that are deployed, one item per line with the time it was first deployed:

- `Class.method` for every public method of a Durable Object class in `src/do`;
- `Object#kind` and `Object#kind.field` for every message kind of a protocol and each of its fields.

[`bin/rpc-lock.ts`](../bin/rpc-lock.ts) runs in [`bin/ship.sh`](../bin/ship.sh) before the deploy and fails when a caller uses an item that is not in the lock, or that was first deployed less than 330 s ago (the platform's 300 s and a margin). Once the release has promoted the new version to 100% (`bin/release.ts`, [internals.md](internals.md#deploying)), `ship.sh` runs it with `--write`, which stamps the new items with the time; a release that was rolled back writes nothing. Commit `rpc.lock`. During a release the new gateway meets the previous objects first, pinned at 0% with no object on the new code (the dark stage), which is this rule exercised before any customer request. So a new method or kind takes two deploys, at least 330 s apart: one that adds it to the object, one that calls it.

A use is found by reading source, not types: `.method(` in any file of `src/entry`, `src/do` or `src/*.ts` other than the class's own; for a kind, `t: "kind"` in a caller that names the protocol; for the wire method, a caller that names the protocol at all.

**It would have refused the deploy of 2026-12-06** (commit `01e71ed`), run against a lock made from the commit before it:

```
rpc.lock: this deploy's callers would reach objects that do not understand them.
  FlagReplicaDO.accept is not on the objects that are deployed, and is called from src/entry/flags.ts
  FlagReplicaDO.prepare is not on the objects that are deployed, and is called from src/entry/flags.ts
  Expand in one deploy, use in the next: ship the object's side alone (bin/ship.sh records it), wait out the skew, then ship the callers.
```

What it catches:

- a caller using a method, a wire method or a message kind in the deploy that introduces it, or before the skew window has passed;
- a field added to or removed from a kind that is already deployed (a deployed kind's fields never change: add a kind).

What it does not catch:

- **A change of meaning or of type.** A field that keeps its name and changes its decoder, a method whose argument changes shape, a reply that changes. The reply is covered at run time (`undecodable_reply`), a message's fields too (`undecodable_message`); a plain method's argument is covered by nothing.
- **Removal.** Taking a method or a kind away while callers from the previous deploy still run. The type checker proves the new callers do not use it; nothing here proves the old ones have gone. Stop using it in one deploy and remove it in a later one.
- **A use it cannot read.** A method called through a computed name, or a message built without a literal `t: "kind"`. A method name shared by two classes is checked by name alone, which errs towards refusing.
- **A deploy made without `bin/ship.sh`**, or a lock that was not committed: the lock is then not what is deployed. It trusts the file.
- **Reverse skew**: objects update later than Workers, but an old Worker isolate can also briefly call a new object. Additions are safe in that direction; removals are the case above.

## A new protocol in twenty lines

```ts
// src/core/counter.ts: the protocol and the step, pure
import { int, object } from "./decode.ts";
import type { Protocol } from "../rpc/protocol.ts";

export type CounterMessage = Readonly<{ t: "get" }> | Readonly<{ t: "add"; by: number }>;
export type CounterReply = Readonly<{ count: number }>;
export const COUNTER: Protocol<CounterMessage, CounterReply> = {
  object: "CounterDO",
  idempotency: { get: "natural", add: "memory" }, // adding twice is not adding once
  fields: { get: {}, add: { by: int } },
  reply: object({ count: int }),
};
export const counterStep = ({ state, message }: Readonly<{ state: number; message: CounterMessage }>) => {
  const count = message.t === "add" ? state + message.by : state;
  return { state: count, reply: { count } };
};
```

The object gives the server its storage and exposes the one method:

```ts
export class CounterDO extends DurableObject {
  private readonly database = metered(this.ctx.storage.sql); // src/do/sql.ts: the counted port, charged to the invocation
  private readonly server = serverOf({
    protocol: COUNTER, step: counterStep, observe: () => none, faults: injecting, build: buildId, sink: sinkServed, now: Date.now,
    store: { transaction: (work) => this.ctx.storage.transactionSync(work), load: () => readCount(this.database.sql), save: ({ before, after }) => writeCount(this.database.sql, before, after), spent: this.database.spent },
    replies: some(sqlReplies({ sql: this.database.sql, max_count: 1_000, max_age_ms: 600_000 })),
  });
  rpc(call: unknown): Promise<Wire> { return invoked({ ctx: this.ctx, object: "CounterDO", method: "rpc", work: () => this.server.handle(call), outcome: (wire) => wire.t, identity: () => ({}), carry: uncarried }); }
  static { retryable(this.prototype.rpc); }
}
```

And a caller:

```ts
const ADD = policy({ total_ms: 2_000, attempt_ms: 800, attempts: 2, backoff: { base_ms: 25, max_ms: 200, jitter: "full" }, hedge: none, runtime_retries: 1 });
const sent = await send({ protocol: COUNTER, address: addressOf({ namespace: ctx.exports.CounterDO, place, name }), site: "counter", message: { t: "add", by: 1 }, policy: ADD, operation_id: some(idempotencyKey) });
switch (sent.t) { case "answered": ...; case "unsupported": ...; case "timeout": ...; case "error": ... }
```

Ship the object first. `bin/ship.sh` refuses the caller until `rpc.lock` says the object's side has been out for 330 s.

## Moving an object onto the library: `FlagReplicaDO`, in three deploys

Each is shipped with `bin/ship.sh`, which records `rpc.lock`; commit the lock, and wait 330 s before the next (the lock check refuses sooner).

| Deploy | Objects | Callers | During its skew |
|---|---|---|---|
| A, expand | serve `rpc` and still serve `read`, `prepare`, `accept`, `store`; all five run the same step on the same state | unchanged: the four old methods | new callers are old callers. Nothing new is called |
| B, use | unchanged | every call goes through `send` (`tell` in [`src/entry/flags.ts`](../src/entry/flags.ts)); on `unsupported` the same message is sent as the old method it replaces | a B caller that reaches an object from before A is answered `no_method` and falls back, so the call still succeeds, at the cost of a second send inside a second 300 ms. That only happens if A did not reach that object; after A's 330 s it does not happen at all. `node bin/bounds.ts` shows it as `unsupported` for `FlagReplicaDO` |
| C, contract (the code as it is now) | the four old methods are removed | the fallback is removed; `unsupported` then counts as that replica not answering, and the other two decide | a caller from B that lingers for seconds only calls an old method after an `unsupported`, which no object gives any more |

B's fallback was tested, in that commit, against real replicas whose `rpc` fails as a missing method does: a whole operator write and read completed through the old methods. C's is tested the same way with one such replica (`test/faults/flags.test.ts`): the other two serve the write and the read, the five calls to it are `unsupported` lines, and the next write brings it level.

`rpc.lock` does not stop C from being shipped before B has replaced every caller: it checks that callers do not run ahead of objects, not that objects keep what older callers use. Here that is covered by B's own shape (it calls an old method only after an `unsupported`), and by waiting.

## Not established

- **The build id in production.** `bindings.versionMetadata()` exists in the installed `cf` config package and types as `WorkerVersionMetadata` (`id`, `tag`, `timestamp`); the local runtime gives every test run one id, so tests see `skew: false` from real ids. That a Durable Object's `env.VERSION.id` is the version the object's code runs, and so differs from a newer caller's during a rollout, is what the binding's documentation implies and is not yet observed: the first deploy's `rpc.served` lines will show it (`node bin/bounds.ts` prints skew by object and kind).
- **Injected errors across a production wire.** An object's injected `transient` or `overloaded` relies on the error's `.retryable`, `.overloaded` and `name` surviving the trip to the caller. They do in the local runtime (tested); production is not yet observed. If they did not, an object-side `transient` would be classified `fatal`: safe, but not the path intended.
- **`no_method` in production.** The match is on the runtime's error text ("does not implement"), observed in the local runtime only.
- **Whether a code-update reset of an object surfaces as a `.retryable` error.** The documentation does not say. If it does, the library retries it on a new stub; if not, it is `fatal` and the caller's fallback runs.
- **The object's location.** No cheap source was found: an object's `ctx.id` carries its jurisdiction, not where it runs, and learning the colo takes a subrequest. Not recorded.
- **`nodejs_als`**, the compatibility flag that gives `AsyncLocalStorage` (the per-request sums in `src/telemetry.ts`), is set in `cloudflare.config.ts` and has not been deployed yet.
