# Internals

How the service is built, how it is measured, and how to work on it. The API reference is the [README](../README.md).

## How it works

Each issue is its own Durable Object: a single-threaded, strongly consistent unit with its own SQLite database. That object is the source of truth for the issue, which is why one issue is always read current and why a write to one issue never waits on another.

Lists come from index shards, also Durable Objects. An issue has one home shard for life. After an issue commits, it sends its row to that shard and waits up to 500 ms on a create, 200 ms on any other write, for the answer; that wait is what `X-Indexed` reports. A list reads every shard of the namespace in parallel, merges the pages, and is cached at the edge under a key built from the canonical query.

![A create in production: the gateway, the issue's commit, and the put to its index shard](../evidence/img/create-one-home.png)

*One create, traced in production. The issue commits first; the row reaches its shard second.*

A few rules hold the design together:

- **Entity first, index second.** The index is derived. If it is slow or down, writes still commit.
- **The issue repairs its own listing.** It arms a timer (a Durable Object alarm) when its row leaves for the shard and cancels it when the shard confirms. If the confirmation never comes, the timer sends the row again, at waits that double with the age of the change, for at most an hour. No counter is stored: the wait is derived from the change's age.
- **A shard row is filed under its issue's own object name,** so the audit goes from a row straight to the issue that owns it.
- **Shards never refuse.** A shard reports its size and write rate in every answer; the pool seals full shards and adds new ones. Growth is announced to readers before any writer uses it.
- **Every call between objects has a time bound, is idempotent and is safe to retry.**
- **The state machines are plain functions** ([`src/core/`](../src/core)), checked by a model checker that explores interleavings and lost messages ([`test/checker/`](../test/checker)), with mutation tests that prove the checker catches each broken rule.
- **Requests are decoded against one declared contract** ([`src/entry/check.ts`](../src/entry/check.ts)): what is not declared is refused.

Behaviour that is being rolled out, or that an operator may need to switch off, sits behind a feature flag: see [flags.md](flags.md).

The full design is in [`spec.md`](../spec.md). The build log, with every production measurement and every mistake, is in [`notebook/`](../notebook/).

## Data location

A token's claims carry the account's place: a jurisdiction (`eu`, `us`, `fedramp`) and a location hint. One function, `stubOf` in [`src/rpc.ts`](../src/rpc.ts), is the only way an object is reached. It takes the place, so no call can forget it.

- **A namespace has a place**, stored in its record at create and never changed. The gateway finds it before any issue request (`inNamespace` in `src/entry/gateway.ts`) and runs the handler with that place, so the issue, its shard and the pool record are all reached there. A namespace is never deleted and its place never changes, so an isolate that has seen a namespace once never asks again to locate it.
- **The account has a place too**, from the token: namespace records, the namespace list and revocations live there. It is the default for a namespace.
- **An object** addresses its peers (an issue its shard, a shard the pool record, the pool record its shards) with the jurisdiction of its own id (`ctx.id.jurisdiction`). Nothing is stored, and an object cannot reach outside its own jurisdiction. This holds in alarm handlers too.
- **The cached entrypoints** (config, list) take the place in their URL, so it is part of the cache key, and what an isolate remembers is keyed by jurisdiction.
- **Every object line in telemetry carries `jurisdiction`**, read from the object's own id: it says where the object is, not where it was asked to be.

The local runtime does not implement jurisdictions, so they are checked in production by `bin/smoke.ts`: the same account name minted in `eu` and with no place must be two separate accounts, and the EU one must create, index, list, audit and archive. Verified on 2026-12-05: for EU-token requests the issue, namespace and shard objects all reported `jurisdiction=eu`.

## Fault injection

A stub is made for the one send that uses it and never kept: a stub that threw may be broken for good ([rpc.md](rpc.md) has Cloudflare's wording), so a second send always has its own.

Every call that leaves an object goes through one door, `door.pass` in [`src/rpc.ts`](../src/rpc.ts), named by what it is: `shard.put`, `shard.read`, `entity`, `config`, `stream.send`, and for feature flags `flags`, `overrides`, `flags.replica.0` to `flags.replica.2` (a read of that replica, or its part in agreeing on a write) and `flags.store`. In production the door does nothing. [`test/faults/`](../test/faults) replaces it with a vitest spy and runs each scenario three ways: with no fault (the positive control), with one named call failing (the degraded answer the design promises, and nothing worse), and after the fault clears (the system heals without help).

A fault is either **dropped** (the call is never sent) or **reply lost** (the call runs and its answer is lost). They are different failures, and the second is the one that makes idempotency necessary.

| Fault | While it lasts | Recovery |
|---|---|---|
| Index write dropped | `201`, `X-Indexed: false`, readable, not listed | The retry timer lists it; no client involved |
| Index answer lost | `201`, `X-Indexed: false`, already listed | The retry is answered "already have it" and the timer stops |
| Issue's object evicted with the write unconfirmed | Not listed | The timer survives the eviction and lists it |
| Issue unreachable | `503`, nothing happened | The same key creates it |
| Issue's answer lost | `503`, although it happened | The same key returns it; applied once (create, patch, comment) |
| A shard unreadable | The list is `503`, never partial | The next list is complete |
| A shard slow to answer a read | The read is sent once more and the list is whole | |
| Config unreadable | An unknown namespace takes no writes; an unknown account's token is refused | Both work when config returns |
| Event stream down | Writes are unaffected | |
| One flag replica failing or stalling | Requests are served; the ruleset comes from the other two | The replica is repaired by the next read behind the cache |
| All three flag replicas failing | Requests are served: by the isolate's last copy of the ruleset, or by the defaults in an isolate that never held one | The next read behind the cache |
| A flag record's read never answers | The request waits 50 ms for it and goes on without | The read finishes behind the answer and fills the isolate's copy |

The state machines themselves are checked separately by the model checker, where the retry timer is the only thing allowed to move the world to convergence, and a mutation that never arms it is caught.

## Reliability

| | |
|---|---|
| **Indicator** | The share of requests answered without a server error. A `4xx` is the client's and counts as good; any `5xx` counts as bad |
| **Objective** | 99.9% over a rolling 7 days while in alpha; 99.99% at release |
| **Error budget** | The remaining 0.01%: 1 request in 10,000 |
| **Alerts** | Burn rate over two windows: page above 14.4x over 1 hour and 5 minutes; ticket above 6x over 6 hours and 30 minutes |
| **Policy** | While the budget is overspent, reliability work comes before features |

- **A `500` is a bug.** The service is built never to answer one; each is recorded and fixed. To date: 0.
- **A `503` means a part of the service did not answer within its time bound.** Every internal call has one (see [RPC bounds](#rpc-bounds): 1 second for a read, 2 for a write, 3.5 for a list, and at the very most 3.5, 4.5 and 6 for a whole request), so a request never hangs. Every `503` carries `Retry-After: 1`. A `503` on a write does not say whether the write happened: retry with the same `Idempotency-Key` and the answer is exact.

**Where it stands (2026-12-05):** 99.9675% since launch, 46 bad requests of 141,683 against a budget of 14. The budget is overspent 3.2 times, so the objective is not being met. 34 of the 46 are creates, most from a deliberate overload test; the last 30 minutes of customer traffic had 1 bad request in 10,673.

[`bin/q.ts`](../bin/q.ts) computes all of this from production traces, together with the design's invariants (a read touches no index shard, a write touches one issue and at most one shard, no `5xx` other than `503`). It exits non-zero when an invariant fails or an alert fires.

## Read-your-writes, measured

A customer measured this independently on 2026-12-05: 4,999 creates at about 14 per second, each followed at once by a list of the namespace, across 20 new namespaces and several established ones. Half of the lists carried `X-Read-Token`, a header that gave a list its own cache entry. It has since been removed, so the rows without it are the ones that describe the service now. The service's own traces for that run agree with their figures.

| | Result |
|---|---|
| Creates answered `X-Indexed: true` | 99.74% |
| Lists sent with `X-Read-Token` that missed the new issue | 0 of 2,499 |
| Lists sent without it that missed the new issue | 3 of 2,500 (visible after 0.3 s, 0.8 s and 5.4 s, with no action by the client) |
| Creates answered `503` | 1 (the retry with the same `Idempotency-Key` succeeded) |

The service's traces show 14 creates in that run that answered `X-Indexed: false` (the customer counted 13):

- 8 were the first write to a new namespace, whose index was starting.
- 13 of the index writes completed within 0.4 seconds of the response, most of them before the response had reached the client.
- 1 completed 4.7 seconds after the request: the index object stalled, the issue's 2-second bound on that call expired, and the write finished late. The next touch of that issue confirmed it.

In short: a write that answered `X-Indexed: true` is in every list sent 10 seconds or more after it (the README gives the derivation), and nearly always in the next one. A client that lists at once sees its own write about 996 times in 1,000 (customer measurement, 500 creates at 5-way concurrency, 2026-12-05, before the create path waited 500 ms), and the rest within a second. Re-measured after that change (version 7eb446ca, 200 creates at 5-way concurrency into a new namespace, each followed at once by a list with no read token): 200 of 200 listed at once, 0 `X-Indexed: false`; create took p50 271 ms, p99 518 ms from the client. 200 is too few to claim better than about 99%.

## Developing

TypeScript in a deliberately strict style: algebraic data types, exhaustive matches, `Option` in place of `null`, no early returns, enforced by `tsc` and type-aware `oxlint` rules.

```sh
npm install
npm run check          # typecheck, lint, core tests (state machines and model checker)
npm run test:workers   # API tests against a local runtime
npm run dev            # serve locally on :8787
bin/ship.sh            # every gate, then deploy, then smoke-test production
```

| Tool | Does |
|---|---|
| [`bin/examples.ts`](../bin/examples.ts) | Runs this document's examples against the live service and prints the exchanges |
| [`bin/smoke.ts`](../bin/smoke.ts) | End-to-end check of a deployment |
| [`bin/trace.ts`](../bin/trace.ts) | Renders a production trace to a picture |
| [`bin/q.ts`](../bin/q.ts) | Checks the invariants, the SLO and its burn-rate alerts against production traces |
| [`bin/audit.ts`](../bin/audit.ts), [`bin/repair.ts`](../bin/repair.ts) | Compare the index with the issues, and re-list anything missing |

Telemetry is Workers Observability traces plus one wide event per write to a Cloudflare Pipeline. Neither carries tokens, titles or bodies.

Every trouble path has a line, so a wrong answer can be traced to its cause:

| Line (`span`) | Says |
|---|---|
| `gateway` | one per request: operation, status, outcome, touches, and `answer_ms`, the time until the response was returned (the span's duration also covers work behind the answer) |
| `gate` | what a write believed about its namespace (`gate.namespace`), where that came from (`gate.source`: `memory`, `config`, `stale`, `default`) and how old it was (`gate.age_ms`) |
| `revocations` | what a request checked its token against: source, age and count |
| `rpc.call` | every call between a Worker and an object, one line each, keyed by `call_id`: `site`, `object`, `kind`, `outcome`, `took_ms`, `bound_ms`, both build ids; for a call on the RPC library also its attempts, which one answered, `skew`, and the object's own facts ([rpc.md](rpc.md)) |
| `rpc.served` | a library-based object's side of a call: `kind`, `outcome`, both builds, `woke`, `sql_statements`, `rerun`, `fault.injected` (with `fault.kind`: a fault the library was told to inject, [rpc.md](rpc.md); exclude these from SLO queries) |
| `rpc.unanswered` | a call that failed or outlived its bound: `site`, `outcome` (`timeout` or `error`), `took_ms`, `bound_ms`, and for errors the runtime's `retryable` and `overloaded` flags |
| `entity.wake` | an issue or namespace object loaded its state from SQL for this call |
| `rpc.hedged` | a call that was late and was sent once more: `site`, `after_ms`, `outcome` (which send answered: `first`, `second`, `neither`) |
| `index.behind`, `index.retry` | an index write was not confirmed; the retry timer fired |
| `idempotency.replay` | a write was answered as a replay, or refused as a re-used key |
| `storage.undecodable` | a stored row did not decode: table and count |
| `stream.send` | the event stream did not take a row |
| `flags.replicas` | one per read of the flag ruleset behind the cache: each replica's time, outcome and version, and the version chosen |
| `flags.write` | an operator's flag write: which record, the version it left, the outcome |

Every span carries the code version that ran it. Storage is documented in [sql.md](sql.md).

## RPC bounds

Every call that leaves a Worker or an object races a timer: `send` in the RPC library for an object that is on it ([rpc.md](rpc.md); today `FlagReplicaDO`), and `call`, `ask` and `hedged` in [`src/rpc.ts`](../src/rpc.ts) for the rest. The bounds are `LIMITS.rpc_*` in [`src/core/pool.ts`](../src/core/pool.ts). Three rules set them:

- **A bound sits near the call's own p99.9 to maximum**, with headroom for an object that has to wake. Each call writes one `rpc.call` line with its `took_ms` and `bound_ms` (and is summed on its span as `rpc.<site>.count`, `.total_ms`, `.max_ms`), and [`bin/bounds.ts`](../bin/bounds.ts) prints one against the other by site, object and message kind, with the count of calls answered by another build than the caller's. Until 2026-12-06 a call set `rpc.<site>.ms` on its span, and the last call to a site overwrote the others.
- **Every bound has a named fallback**, so a tighter bound is not more `503`s: a second send, a stale copy, the retry alarm, or as the last resort a `503` with `Retry-After: 1`.
- **Bounds nest.** A bound a caller waits on is longer than the bounds of the calls made inside it, so the inner call gives up first: the entrypoint behind the cache answers `503` and the cache serves the copy it holds (`stale-if-error`), instead of both giving up at the same instant. A core test pins the order.

Measured in production over the 12 hours to 2026-12-06 15:48 UTC (`node bin/bounds.ts 720`; milliseconds; Workers Observability has no p99.99). In that window no call to an issue, a shard, the config cache or the list entrypoint went unanswered, and no call was sent twice.

| Site | Call | Calls | p99.9 | Max | Was | Now | When the bound is hit |
|---|---|---|---|---|---|---|---|
| `entity` (read) | gateway to an issue or namespace object: `GET` of an issue, its comments, a namespace, an audit verdict | 200,892 (`issue.get`) | 68 | 224 | 5,000, second send at 1,500 | 1,000, second send at 250 | Sent once more at 250 ms, first answer wins (`rpc.hedged`, `rpc.entity.hedged`). Neither answers in 1,000: `503` + `Retry-After`. With `hedge_entity_reads` off: one send, 1,000 |
| `entity` (write) | gateway to an issue or namespace object: create, patch, comment add, edit, remove | 29,692 (`issue.create`) | 376 | 1,455 | 5,000, second send at 1,500 | 2,000, second send at 600 | Sent once more at 600 ms with the same operation id, so the work is done once. Neither answers in 2,000: `503` + `Retry-After`, outcome unknown, and the same `Idempotency-Key` gives the exact answer |
| `config` | gateway through the cache to `ConfigEntry`: a namespace record or a revocation record, by a request whose isolate holds no copy recent enough | 201,823 | 174 | 636 | 5,000, then 5,000 more for the body | 1,250, body included | The isolate's last copy, up to an hour old (`gate.source: stale`, `revocations.source: stale`). No copy at all: `503` + `Retry-After` (`unavailable`, `revocations_unavailable`), fail closed |
| `config.source` | `ConfigEntry` (behind the cache) to a namespace object or the account's config object; the gateway's `revoke` and the operator's override calls | 1,894 | 636 | 664 | 5,000 | 1,000 | `ConfigEntry` answers `503 no-store`, and the cache serves the copy it holds for up to an hour (`stale-if-error=3600`). `revoke` and the override calls: `503` + `Retry-After`; both are safe to send again |
| `config.purge` | gateway to `ConfigEntry.forget`, after an archive, a revocation or a flag change | 59 | 93 | 93 | 5,000 | 500 | The write stands. The change shows when the cached copy runs out, which is the staleness bound already stated for that record; a purge only hurries it. One `config.purge` line says so |
| `shard.put` | an issue or namespace object to its home shard | 15,207 | 287 | 429 | 2,000 | 1,000 | No request waits for it: a write waits 200 ms (500 on a create) and answers `X-Indexed: false`. Past the bound the retry alarm owns the row: first after about 2 s, then doubling, for an hour (`index.behind`, `index.retry`) |
| `shard.read` | `ListEntry` to each shard of a list; the audit's reads | 1,012 | 871 | 1,007 | 3,000 | 2,000, second send at 900 | Sent once more at 900 ms (a read changes nothing). Neither answers: the list fails whole, never partial, and the cache serves the last complete page for 60 s (`cache.status: STALE`); with no such page `503 list_unavailable` + `Retry-After` |
| `list` | gateway through the cache to `ListEntry`; inside it the fan-out has its own cut-off | 635 | 1,073 | 1,073 | 10,000 for both, then 10,000 more for the body | 3,500, body included; fan-out cut off at 3,000 | The fan-out's cut-off passes first: `ListEntry` answers `503 no-store` and the cache serves the last complete page for 60 s. Otherwise `503 list_unavailable` + `Retry-After` |
| `flags`, `overrides` | gateway through the cache to `ConfigEntry`, for a flag record | 163,964 / 189,373 | 301 / 147 | 519 / 1,000 | 50 waited, 1,000 behind the answer | unchanged | The request goes on with the isolate's copy or the defaults (`flags.source`, `flags.reason`); the read finishes behind the answer |
| `flags.replica.N`, `flags.store` | `ConfigEntry` or the operator's endpoint to one flag replica | 2,154 each / 23 | 300 / 241 | 300 / 241 | 300 | unchanged | The other two replicas answer; fewer than two on a write: `503` + `Retry-After` |
| `shard.pool`, `config.ask`, pool record reads | the pool's growth: the config object to each shard, a shard to the config object, and a versioned pool record read | 0 / 0 / not separable | | | 2,000 / 5,000 / 5,000 | 1,000 / 5,000 / 5,000 | Announcements are sent again by the next call to the config object; a writer keeps the record it has; a list that needs the newer record fails whole (as `shard.read`) |
| `stream.send` | an object or a Worker to a Pipeline, behind the answer | not measured until now | | | 5,000 | 5,000 | Nothing waits on it; the row is dropped and reported (`stream.send`, `rpc.unanswered`) |

`entity` is one site with two bounds. Split by the gateway's `op`: `issue.get` p99 33, p99.9 68, max 224; `issue.create` median 193, p99 305, p99.9 376, max 1,455; `issue.patch` max 292 of 47; `namespace.create` max 414 of 59. A read's bound is not set from the 224 alone: the reads in this window were mostly of objects already awake, and a read of a sleeping object looks like `config.source` (max 664).

Why each number:

- **Entity reads, second send at 250 ms:** past p99.9 (68) and past a read of an object in another region (92 to 117 ms from EWR to the EU; a first setting of 100 ms sent every such read twice, 7 of 7, and the second never won). Bound 1,000: room for a sleeping object (664 at `config.source`), and the second send still has 900.
- **Entity writes, second send at 600 ms:** a create waits up to 500 ms inside the object for its index (`awaited_create_ms`), and that is not lateness. 600 is past that wait and past p99.9 (376). Bound 2,000: the slowest create seen was 1,455, and the second send has 1,400.
- **`config.source` 1,000, `config` 1,250:** the slowest object read behind the cache was 664. The gateway's bound is longer so that the cache hears the entrypoint's `503` and can answer from its copy.
- **`shard.put` 1,000:** the slowest was 429. Nothing waits on it, and a bound that is too short only sends a row twice (the shard answers "already have it"), so it has more headroom than a bound a request waits on.
- **`shard.read` 2,000, second send at 900:** 1,012 calls is too few to know a p99.9, so the bound stays at twice the maximum, and the second send is not made until a read is slower than all but one in a thousand seen. A shard read can also be slow because its query is (a selective filter on a large shard, see [sql.md](sql.md)); a second send does not help that case, and costs one more query per list.
- **List: fan-out 3,000, gateway 3,500:** the slowest list was 1,073. 3,000 is one worst-case round of shard reads and a short second round.

**Left as they were**, and why:

- **`flags`, `overrides`, `flags.replica.N`, `flags.store`:** the flag read and write protocol is being changed separately, and no request waits more than 50 ms on any of them. One thing in the figures needs that work's attention: about two in three replica reads in the window ran into the 300 ms bound (1,399, 1,384 and 1,371 `rpc.unanswered` timeouts of 2,154 reads each), which is why their median, p99.9 and maximum are all 300.
- **The pool record's path** (`rpc_pool_ms`, 5,000): reading the record drives unfinished growth, up to two rounds of announcements to every shard, so it is not a plain read; and no pool grew in the window, so there is nothing to set it from. No write waits on it. `shard.pool` takes the shard write bound (1,000): it is the same kind of call as a put.
- **`stream.send`** (5,000): it was not measured (it did not go through `call`). It does now, so the next run of `bin/bounds.ts` has its figures.
- **The request body** (`body_ms`, 5,000): how long the service waits for a client to upload. It is the client's time, not an RPC.
- **The list promise to clients** (10 s, 20 s past 8 shards): it follows from the fan-out's cut-off, which is now 3 s. The promise could be shortened to 3 s and 13 s; that is a product decision and has not been made.

### Worst-case time of a request

The sum of the bounds on its path. A request waits on `config` only when its isolate holds no copy recent enough: once for the token's revocations (no copy under 25 s old) and once for the namespace (never seen, or for a write or a list a copy over 5 s old). A slow upload of the body (up to 5 s) is the client's and comes on top.

| Request | Isolate holds the records | Isolate holds nothing | Before (holding nothing) |
|---|---|---|---|
| Read an issue or its comments | 1,000 | 1,250 + 1,250 + 1,000 = 3,500 | 15,000 |
| Create, patch, comment | 2,000 | 1,250 + 1,250 + 2,000 = 4,500 | 15,000 |
| List issues | 3,500 | 1,250 + 1,250 + 3,500 = 6,000 | 20,000 |
| Create or patch a namespace | 2,000 (+ 500 purge on a patch) | 1,250 + 2,000 + 500 = 3,750 | 15,000 |
| Revoke | 1,000 + 500 | 1,250 + 1,000 + 500 = 2,750 | 15,000 |
| Audit one page (operator tool) | 2,000 + 2,000 + 1,000 | 12,500 with a pool record read | 26,000 |

Before, each read through the cache could also wait its bound a second time for the response body (5 s per config read, 10 s for a list); the body is now read inside the one bound.

## Hedged calls to an issue or namespace object

The gateway's call to an issue or namespace object is sent once more if it has not answered in time, and the
first answer wins: a read after 250 ms (`rpc_read_hedge_ms`) inside a 1 s bound, a write after 600 ms
(`rpc_hedge_ms`) inside a 2 s bound. `ListEntry`'s read of a shard is hedged the same way (900 ms inside 2 s).
Total time stays inside the bound: the second send gets what is left of it. This is safe because every
method is idempotent and both sends carry the same operation id (`Call.op`: the `Idempotency-Key`, or one id
made up once per request; a create carries its `Idempotency-Key` as `create_token`). Each hedge is one
`rpc.hedged` line: `site`, `after_ms`, `outcome` (`first`, `second`, `neither`). A create or comment whose first send did the work and whose second
send answered is a `200`, not a `201`. A write that is only waiting for its index is not late: a replayed
create waits for the index like the first send, so it does not answer ahead of it.

Until 2026-12-06 the second send was made at 1.5 s inside a 5 s bound, which is what the account below
describes.

Why it exists: on 2026-12-05 there were 38 `503`s where the gateway waited the full 5 s for an object that
did not answer. 37 of them came from my own load tools, not from deploys: `bin/paths.ts` sends a deliberate
overload (about 1,500 creates in 8 s into one new namespace, peaking at 360 per second), and `bin/audit.ts`
filled and read a namespace at about 100 requests per second. In those windows 0.2% to 1.2% of requests
waited more than 5 s. The failures trail the peak by about 5 s, which is the bound expiring on requests sent
at the peak. Both tools now need `LOAD=yes` for runs of that size. The one remaining `503` was a customer
create at 19:10:17 UTC under the customer's own load of about 26 requests per second; one event, unexplained.

What this says about the service: at several hundred creates per second into one namespace, about 1% of
creates do not answer within 5 s. Which hop is slow in that case (object start-up, the shard put, or the
gateway's own concurrency) was not measured. `rpc.hedged` and `rpc.unanswered` will show it on the next
deliberate run.
