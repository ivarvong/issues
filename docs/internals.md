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
- **A `503` means a part of the service did not answer within its time bound.** Every internal call has one (5 seconds at most for a write, 10 for a list), so a request never hangs. A `503` on a write does not say whether the write happened: retry with the same `Idempotency-Key` and the answer is exact.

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
| `gateway` | one per request: operation, status, outcome, touches |
| `gate` | what a write believed about its namespace (`gate.namespace`), where that came from (`gate.source`: `memory`, `config`, `stale`, `default`) and how old it was (`gate.age_ms`) |
| `revocations` | what a request checked its token against: source, age and count |
| `rpc.unanswered` | a call that failed or outlived its bound: `site`, `outcome` (`timeout` or `error`), `took_ms`, `bound_ms`, and for errors the runtime's `retryable` and `overloaded` flags |
| `index.behind`, `index.retry` | an index write was not confirmed; the retry timer fired |
| `idempotency.replay` | a write was answered as a replay, or refused as a re-used key |
| `storage.undecodable` | a stored row did not decode: table and count |
| `stream.send` | the event stream did not take a row |
| `flags.replicas` | one per read of the flag ruleset behind the cache: each replica's time, outcome and version, and the version chosen |
| `flags.write` | an operator's flag write: which record, the version it left, the outcome |

Every span carries the code version that ran it. Storage is documented in [sql.md](sql.md).

## Hedged calls to an issue or namespace object

The gateway's call to an issue or namespace object is sent once more if it has not answered in 1.5 s
(`rpc_hedge_ms`), and the first answer wins. Total time stays inside the 5 s bound. This is safe because every
method is idempotent and both sends carry the same operation id (`Call.op`: the `Idempotency-Key`, or one id
made up once per request). Each hedge is one `rpc.hedged` line: `site`, `after_ms`, `outcome` (`first`,
`second`, `neither`). A create or comment whose first send did the work and whose second send answered is a
`200`, not a `201`.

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
