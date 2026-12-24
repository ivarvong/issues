# Internals

How the service is built, how it is measured, and how to work on it. The API reference is the [README](../README.md).

## How it works

Each issue is its own Durable Object: a single-threaded, strongly consistent unit with its own SQLite database. That object is the source of truth for the issue, which is why one issue is always read current and why a write to one issue never waits on another.

Lists come from index shards, also Durable Objects. An issue has one home shard for life. After an issue commits, it sends its row to that shard and waits up to 500 ms on a create, 200 ms on any other write, for the answer; that wait is what `indexed` on the write's wide event reports, and `X-Indexed` to the service's own tools (never to a customer). A list reads every shard of the namespace in parallel, merges the pages, and is cached at the edge under a key built from the canonical query.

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

Every call that leaves an object goes through one door, `door.pass` in [`src/rpc.ts`](../src/rpc.ts), named by what it is: `shard.put`, `shard.read`, `entity`, `config`, `stream.send`, and for feature flags `flags`, `overrides`, `flags.replica.0` to `flags.replica.2` (a read of that replica, or its part in agreeing on a write) and `flags.store`. In production the door itself does nothing; faults are injected in production by rule, just inside it ([chaos.md](chaos.md)). [`test/faults/`](../test/faults) replaces it with a vitest spy and runs each scenario three ways: with no fault (the positive control), with one named call failing (the degraded answer the design promises, and nothing worse), and after the fault clears (the system heals without help).

A fault is either **dropped** (the call is never sent) or **reply lost** (the call runs and its answer is lost). They are different failures, and the second is the one that makes idempotency necessary.

| Fault | While it lasts | Recovery |
|---|---|---|
| Index write dropped | `201`, readable, not listed (`indexed` false) | The retry timer lists it; no client involved |
| Index answer lost | `201`, already listed (`indexed` false) | The retry is answered "already have it" and the timer stops |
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
| **Objective** | 99.9% over a rolling 7 days |
| **Error budget** | The remaining 0.1%: 1 request in 1,000, over the same 7 days |
| **Alerts** | Customers' requests alone, burn rate over two windows: page from 14x over 1 hour and 5 minutes; ticket from 3.5x over 6 hours and 30 minutes ([Alerts](#alerts)) |
| **Policy** | While the budget is overspent, reliability work comes before features |

- **A `500` is a bug.** The service is built never to answer one; each is recorded and fixed. To date: 0.
- **A `503` means a part of the service did not answer within its time bound.** Every internal call has one (see [RPC bounds](#rpc-bounds): 1 second for a read, 2 for a write, 3.5 for a list, and at the very most 3.5, 4.5 and 6 for a whole request), so a request never hangs. Every `503` carries `Retry-After: 1`. A `503` on a write does not say whether the write happened: retry with the same `Idempotency-Key` and the answer is exact.

**Where the Worker before this one stood (2026-12-05):** 99.9675% since launch, 46 bad requests of 141,683 against a budget of 14. The budget is overspent 3.2 times, so the objective is not being met. 34 of the 46 are creates, most from a deliberate overload test; the last 30 minutes of customer traffic had 1 bad request in 10,673.

**The canary** ([`src/entry/canary.ts`](../src/entry/canary.ts)) is the service's one cron trigger: every 5 minutes (`*/5 * * * *`, approved by Ivar on 2026-12-07; it ran every minute before, creating a new issue each time). The cadence is also held in code: a firing runs the canary only when it carries `*/5 * * * *` or the minute it was scheduled for is a multiple of 5, and any other firing writes one `canary.skipped` line (with the `cron` it carried) and touches no object. That is because on 2026-12-07 the platform kept firing the old `* * * * *` for more than 30 minutes after `cf deploy` reported `*/5` (notebook). The canary's requests go through the gateway's `fetch`, exactly as a real request does (since 2026-12-08; before, it called the handler in process and its requests wrote no wide event and no Analytics Engine point, so a canary 503 was invisible to the SLI): each has its own scope, its own `gateway` wide event with its status, and its own Analytics Engine point, and runs in a span of its own, `canary.<step>` (namespace, ensure_issue, reopen, list, patch, comment, read, close), under the canary's. That is at least 9 requests a run (more when a list has to be asked again), about 2,600 a day. They are on the account `internal-canary`, so they count in the SLI and its burn, and are left out of the customer line. The canary runs under the account `internal-canary`, in the namespace `canary`, on one issue that it keeps for good, `canary`. Each run: ensures the namespace (`PUT` with a fixed `Idempotency-Key`); ensures the issue (`PUT .../issues/canary` with the fixed key `canary-issue` and the same body every time, so it is `201` once and a `200` replay after, answered with the issue as it is now; that answer's revision is where the run starts); reopens it with a new title (a real patch, revision + 1) and lists until the list has that revision; patches the title (+ 2) and lists again the same way; adds a comment (+ 3); reads the issue, which must be at exactly + 3; and closes it (+ 4). So a run moves the revision by 4 and adds one comment (8,640 a month); the patch log holds a day of patches, 864, under its cap of 1,024. Its span (`op: canary`) has `result`, `failed` (the names of the failed checks), `canary.status.<step>` (what each step was answered with), `canary.issue` and `canary.revision` (the revision the run started from: 4 more than the last complete run's). The real create path is no longer exercised every 5 minutes: `bin/smoke.ts` creates on every deploy, and customer creates are in the SLI. Cost: about 17 object requests and 25 rows written a run (from the table in [Cost](#what-the-main-operations-cost)), 8,640 runs a month: about 150,000 requests and 220,000 rows, $0.25 a month at list price before the included amounts, and no new object. At one a minute with a new issue each it was about 650,000 requests, 1.4 million rows and 43,200 new objects a month, about $1.50.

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

These were measured on the Worker before this one, whose answers told every client `X-Indexed`.

In short: a write is in every list sent 10 seconds or more after it (the README gives the derivation), and nearly always in the next one. A client that lists at once sees its own write about 996 times in 1,000 (customer measurement, 500 creates at 5-way concurrency, 2026-12-05, before the create path waited 500 ms), and the rest within a second. Re-measured after that change (version 7eb446ca, 200 creates at 5-way concurrency into a new namespace, each followed at once by a list with no read token): 200 of 200 listed at once, 0 `X-Indexed: false`; create took p50 271 ms, p99 518 ms from the client. 200 is too few to claim better than about 99%.

## Developing

TypeScript in a deliberately strict style: algebraic data types, exhaustive matches, `Option` in place of `null`, no early returns, enforced by `tsc` and type-aware `oxlint` rules.

```sh
pnpm install
pnpm run check          # typecheck, lint, core tests (state machines and model checker)
pnpm run test:workers   # API tests against a local runtime
pnpm run dev            # serve locally on :8787
bin/checkout.sh         # every answer of every endpoint, over HTTP, from this code served locally (below)
bin/ship.sh            # every gate, then a staged release with automatic rollback (below)
```

The first thing `bin/ship.sh` does is ask [`bin/configured.ts`](../bin/configured.ts) whether the settings may be deployed: the Worker's name, streams, dataset and rate-limit ids must be its own, and the name `issues` only once the Worker that had it before is deleted ([`ops/deployment.ts`](../ops/deployment.ts), [production.md](production.md)). Two of its gates are about what is already out there: `bin/schema.ts` (stored data: no object's name changes, and stored shapes change only by migration steps, [migrations.md](migrations.md)) and `bin/rpc-lock.ts` (objects running the previous build, [rpc.md](rpc.md)).

### The full checkout

[`bin/checkout.ts`](../bin/checkout.ts) asks every endpoint for every answer it can give: each success, each refusal by its code, a `429` and a `503` included. It fails when an endpoint of the route table has no list of answers, or an answer on a list was never seen, and prints what cannot be asked for from outside. It takes about a minute.

```sh
bin/checkout.sh                             # this working tree, served locally, with imports on
bin/checkout.sh production some-branch      # each of these branches, one after another
node --env-file=.env bin/checkout.ts        # what is deployed (ISSUES_URL)
```

Against a deploy it writes to `internal-` accounts, creates one empty account a run, writes the flags back as they are, and holds fault rules for about a minute: it does not start while there are others. The first run in 90 days adds 1,000 token revocations to `internal-checkout-full`.

### Deploying

After the gates, `bin/ship.sh` hands over to [`bin/release.ts`](../bin/release.ts), which never sends a new version straight to all traffic. Everything goes through `cf` (`cf workers versions create`, `cf workers deployments create|list`, `cf o11y telemetry query`); every `cf` call is bounded at 120 s, every request at 5 s (15 s in the smoke), the wait for a version at 300 s (90 s for one that was put back to be gone, 600 s for the address after a `DIRECT=1` deploy), and the whole release at 30 minutes.

| Stage | Deployment | What runs the new code | Passes when |
|---|---|---|---|
| upload | unchanged | nothing | `cf workers versions create` gives an id, and `cf workers versions get` confirms it |
| dark | new 0%, previous 100% | only requests that ask for it with `Cloudflare-Workers-Version-Overrides: <worker>="<id>"`; no Durable Object | 400 pinned answers in a row, over 25 s or more, carry the new `x-build` ([`bin/steady.ts`](../bin/steady.ts)), then `bin/smoke.ts --version <id>` passes (every answer must come from that version). The gate then measures the previous version: the baseline |
| canary | new 10%, previous 90% | 10% of requests, and the objects the platform assigns to it | the pinned smoke passes again, and a 60 s watch of the new version's answers stays under the threshold. The gate finds the new version no worse than the baseline |
| full | new 100% | everything | 400 unpinned answers in a row come from it, the smoke passes unpinned, a 45 s watch stays under the threshold, and the gate finds it no worse again, now with every object on the new version |

**The watch** counts the new version's own `gateway` wide events in Workers Observability (`build` = the version id, grouped by `status`), from a minute before the upload, every 15 s. **The threshold:** any `5xx` other than `503` (a bug, always), or `503`s that are 2 or more and over 1% of the version's answers (one `503` in a small sample is the platform's background: a 2 s Durable Object stall, notebook 2026-12-08 22:00).

**The gate** ([`bin/gate.ts`](../bin/gate.ts)) sends 3,000 requests (70% reads of an issue, 15% lists, 15% patches, 16 at a time, from the account `internal-release`, over 64 issues it made once and keeps) to the previous version in the dark stage and to the new one in each later stage. The new version may not have more than 3 more failures than the baseline, a median read, list or write more than 25% and 5 ms slower, or a p95 more than 25% and 10 ms slower. Why 3,000: no failure in 3,000 says with 95% confidence that fewer than 1 in 1,000 fail, which is the objective; the first release was promoted on 262 answers. Why those margins: in a simulation of two samples of one version, with a 5% drift between them and 0.8% of requests stalled for up to a second, a version no slower was refused 1 time in 3,000, one 25% slower 1 in 4, one 40% slower 5 in 6 and one 60% slower always. It costs 9,000 requests a release, about 5 cents, and a few minutes. Not yet run against production.

**When a stage fails**, the release deploys the previous version at 100% (with `--durable-objects-code-update-mode immediate` once objects have run the new code, so they move back at once rather than up to 300 s later), waits until three answers in a row come from something other than the new version, prints a `ROLLED BACK` banner and exits 2; `ship.sh` then does not write `rpc.lock`. A smoke gets two runs (a real fault fails both). Exit codes: 0 promoted, 1 not started (production unchanged), 2 rolled back, 3 the rollback itself failed (production may be split: look at `cf workers deployments list --worker <worker>`), 4 interrupted.

**Another deploy during a release** (exit 4): before each deployment it makes, rollback included, the release reads the live deployment, and if it holds any version other than the new and the previous one, it stops and touches nothing more. This was learned the hard way on 2026-12-09: a session shipping with the old `ship.sh` deployed its version during this script's canary stage, and the full stage then replaced it (notebook). A release also refuses to start when the live deployment is a split.

**What each stage proves, and the platform facts it rests on:**

- **A version can be uploaded without serving anything, and reached by override at 0%.** An override is applied only if the version is in the current deployment, at any percentage, including 0% ([version overrides](https://developers.cloudflare.com/workers/versions-and-deployments/version-overrides/)). Version URLs, which would not need that, are not generated for a Worker that implements a Durable Object ([version URLs, limitations](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/#limitations)). A location whose deployment has not arrived ignores the override and answers with the percentages, so every answer is checked by its `x-build` header (measured: in the first release, one pinned answer came from the old version after the first had come from the new; the second smoke run passed).
- **Durable Objects: gradual deployments work, one version per object.** When a deployment splits traffic, each object is assigned a version by the percentages, and keeps it until the next deployment; an object is reset only when its version changes; listing the versions in the same order while raising the new one's share never moves an object back ([gradual deployments with Durable Objects](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/with-durable-objects/)). So at 0% every object runs the previous version, and the dark smoke is the new gateway against the objects that are out there: the skew `bin/rpc-lock.ts` guards, exercised before any customer sees it. Measured on 2026-12-09: in the dark stage 204 of 204 object events were the previous build; at 10%, 19 of 88. `deployments create` always lists the new version first.
- **A rollback is a deployment.** It puts the chosen version at 100% and removes the other ([rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)). It cannot cross a Durable Object class lifecycle change, and old code then meets whatever the new code stored, which is why [migrations.md](migrations.md) keeps every step readable by the build before it and why `use` waits until `expand` will not be rolled back.
- **What cannot go through this path.** A version that changes a Durable Object class's lifecycle (a new, renamed or deleted class in `exports`) cannot be uploaded as a version ([same page, lifecycle changes](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/with-durable-objects/#durable-object-class-lifecycle-changes)). Ship such a change alone with `DIRECT=1 bin/ship.sh`, which is `cf deploy` to 100% and a smoke, with no rollback possible. Cron triggers are the Worker's, not a version's: a change of schedule is not applied by this path (none is pending; the canary's is unchanged).
- **The code update mode.** Each deployment uses `deferred` (an active object keeps its code until it hibernates, at most 300 s, [code updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/)) except a rollback after the dark stage, which uses `immediate`. `rpc.lock` is written only after promotion to 100%, so its 330 s count from when every object can have the new code.

**The drill.** `SHIP_DRILL=smoke-fails bin/ship.sh "drill"` uploads a version that answers every request exactly as usual and adds `x-ship-drill: smoke-fails`, which `bin/smoke.ts` refuses. It fails in the dark stage, while it serves no customer request, and must be rolled back. Every answer to an operator's token or an `internal-*` account carries `x-build` (the version id), a refusal by method and path alone included,, which is how the release and the smoke know who answered. A customer's answer carries only `x-request-id`; the build is on that request's wide event.

**At today's traffic the 10% window sees almost nothing but the smoke**: in the first release, 0 customer requests reached either version during the 78 s canary stage. It is the dark stage, the pinned smoke and the full-stage watch that protect production now; the canary stage earns its place as traffic grows.

| Tool | Does |
|---|---|
| [`bin/examples.ts`](../bin/examples.ts) | Runs this document's examples against the live service and prints the exchanges |
| [`bin/smoke.ts`](../bin/smoke.ts) | End-to-end check of a deployment |
| [`bin/chaos.ts`](../bin/chaos.ts) | Chaos experiments against a deployment, and the kill switch ([chaos.md](chaos.md)) |
| [`bin/trace.ts`](../bin/trace.ts) | Renders a production trace to a picture |
| [`bin/q.ts`](../bin/q.ts) | Checks the invariants, the SLO and its burn-rate alerts against production traces |
| [`bin/cost.ts`](../bin/cost.ts) | What each operation and each object method costs in Durable Objects, from production telemetry ("Cost", below) |
| [`bin/move.ts`](../bin/move.ts) | Moves an account whole to another deployment, and compares every field ([production.md](production.md)) |
| [`bin/audit.ts`](../bin/audit.ts), [`bin/repair.ts`](../bin/repair.ts) | Compare the index with the issues, and re-list anything missing |

Telemetry is Workers Observability traces plus one wide event per write to a Cloudflare Pipeline. Neither carries tokens, titles or bodies. Beside them, one Workers Analytics Engine point per gateway request (the dataset is a setting, [`src/requests.ts`](../src/requests.ts): indexed by status class, so a rare 5xx is in effect never sampled; op, status class, route kind, internal account, fault armed, account ID, status, `answer_ms`) is the source of the SLI and the error budget in `bin/q.ts`, because it keeps three months and answers SQL; Workers Observability keeps seven days and stays the debugging record.

### Alerts

The rules are data in [`src/core/slo.ts`](../src/core/slo.ts), and the service evaluates them itself ([`src/entry/alerts.ts`](../src/entry/alerts.ts)) on the canary's cron, every 5 minutes: no cron, alarm or object was added for them. They are off until the deploy names a channel ([production.md](production.md)).

| Says | When | How urgent |
|---|---|---|
| customers are failing | both windows burn at 14x or more: at that rate the week's budget lasts 12 hours | page |
| customers are failing slowly | 3.5x or more: it lasts two days | ticket |
| the canary failed twice in a row, the second run a moment after the first | at every evaluation while it lasts | page |
| the counts could not be read, so nothing is being watched | on the hour while it lasts | ticket |

- **Customers only.** Accounts named `internal-*` neither hide a customer's failures nor page anybody. At least 3 failures are needed: with little traffic, one failure is any burn rate you like.
- **Why 14 and 3.5.** The figures usually quoted, 14.4 and 6, are shares of a 30-day budget. The objective here is over 7 days, where they would leave 12 and 28 hours.
- **No state is kept.** Each evaluation asks Analytics Engine for the windows as they are and as they were 5 minutes ago, so it knows what started and what ended. A rule is said when it starts, again every 15 minutes, and once when it is over. Windows end 90 seconds ago, because a point took 47 to 70 s to become visible.
- **What it cannot see:** this Worker not running at all, or Cloudflare not reaching it. That takes a check from outside.

`bin/q.ts` prints the same rules on demand, from Workers Observability.

Every unit of work has one wide event (`gateway`, `object`, `entry`: "Cost", below, lists their fields), and every trouble path has a line, so a wrong answer can be traced to its cause:

| Line (`span`) | Says |
|---|---|
| `gateway` | one per request, its wide event: operation, status, outcome, build, touches, `answer_ms` (the time until the response was returned; the span's duration also covers work behind the answer) and where it went, and what the request cost in Durable Objects |
| `object` | one per object method call or alarm, its wide event: class, method, outcome, build, `ran_ms`, time in calls it made and time busy behind its reply, and what it cost |
| `entry` | one per run of a cached entrypoint (a cache miss), its wide event: which read, outcome, build, time, and what the objects it called cost |
| `gate` | what a write believed about its namespace (`gate.namespace`), where that came from (`gate.source`: `memory`, `config`, `stale`, `default`) and how old it was (`gate.age_ms`) |
| `revocations` | what a request checked its token against: source, age and count |
| `rpc.call` | every call between a Worker and an object, one line each, keyed by `call_id`: `site`, `object`, `kind`, `outcome`, `took_ms`, `bound_ms`, both build ids; for a call on the RPC library also its attempts, which one answered, `skew`, and the object's own facts ([rpc.md](rpc.md)) |
| `rpc.served` | a library-based object's side of a call: `kind`, `outcome`, both builds, `woke`, `sql_statements`, `rows_read`, `rows_written`, `rerun`, `fault.injected` (with `fault.kind`: a fault the library was told to inject, [rpc.md](rpc.md); exclude these from SLO queries) |
| `rpc.unanswered` | a call that failed or outlived its bound: `site`, `outcome` (`timeout` or `error`), `took_ms`, `bound_ms`, and for errors the runtime's `retryable` and `overloaded` flags |
| `entity.wake` | an issue or namespace object loaded its state from SQL for this call |
| `rpc.hedged` | a call that was late and was sent once more: `site`, `after_ms`, `outcome` (which send answered: `first`, `second`, `third`, `neither`), and the sends in the library's words: `attempts`, `answered_by`, `retried`, `backoff_ms`, `attempt.N.outcome`, `attempt.N.ms` |
| `rpc.retried` | a call one of whose sends failed with a retryable error and was sent once more: `site`, `outcome` (`answered`, `unanswered`), and the same fields as `rpc.hedged`. Counted on the unit's wide event as `retry.<site>.count`, with the backoff waited in `retry.<site>.total_ms` |
| `index.behind`, `index.retry` | an index write was not confirmed; the retry timer fired |
| `idempotency.replay` | a write was answered as a replay, or refused as a re-used key |
| `storage.undecodable` | a stored row did not decode: table and count |
| `storage.migrated` | an object brought its storage up to date when it woke: the steps it applied, and `outcome` (`applied`, or `failed`: nothing was changed and the call that woke it failed). [migrations.md](migrations.md) |
| `alerts` | one per evaluation of the alerts: `outcome` (`evaluated`, `blind`), what was said, and how many messages were not delivered |
| `export.skipped`, `export.unreadable` | an export met an index row whose object says it does not exist (passed over), or whose name is not of the account being exported (the page ends there). The page's own figures (`export.items`, `export.bytes`, `export.ended`) are on its gateway event, `op: account.export`. [export.md](export.md) |
| `stream.send` | the event stream did not take a row |
| `flags.replicas` | one per read of the flag ruleset behind the cache: each replica's time, outcome and version, and the version chosen |
| `flags.write` | an operator's flag write: which record, the version it left, the outcome |

Every span carries the code version that ran it. Storage is documented in [sql.md](sql.md), and how a stored shape changes without losing what is stored in [migrations.md](migrations.md).

## Rate limits

Per account, through the Workers Rate Limiting binding: [`src/core/rate.ts`](../src/core/rate.ts) (the figures and why), [`src/entry/limit.ts`](../src/entry/limit.ts) (the check), three bindings in `cloudflare.config.ts`. The client-facing rule is in the README, "Rate limits".

| Allowance | Binding (default namespace id, `ops/deployment.ts`) | A minute | Counts |
|---|---|---|---|
| `read` | `READ_LIMIT` (4211) | 1,200 | `GET` from an account token |
| `write` | `WRITE_LIMIT` (4212) | 300 | every other method from an account token |
| `tight` | `TIGHT_LIMIT` (4213) | 5 | every request from an account named in `RATE_LIMIT_TIGHT_ACCOUNTS` |

The key is the account. Accounts named `internal-*` (smoke, canary, chaos, sweeps, drills) are exempt unless named in `RATE_LIMIT_TIGHT_ACCOUNTS` or named `internal-ratelimit-*`: those probes are held to the read and write allowances a customer has, so the real figures can be proven in production without a setting. `RATE_LIMIT_TIGHT_ACCOUNTS` is a comma-separated setting read at deploy (`RATE_LIMIT_TIGHT_ACCOUNTS=a,b node --env-file=.env bin/configured.ts pnpm exec cf deploy`; every deploy without it clears it). An operator token has no account and is not limited.

The check runs in the gateway once the token is known to be good and before the body is read or anything is addressed, so a refused request costs no object. Over the allowance: `429 rate_limited`, `Retry-After: 60` (the binding does not say when its window ends, so the whole period). A 429 is a 4xx and spends none of the SLO; it shows in Analytics Engine through its status. The check waits at most `CHECK_MS` (50 ms). If the binding throws or does not answer in that time the request goes through, and its wide event says so.

On every request from an account token, the `gateway` wide event carries `limit.outcome` (`allowed`, `refused`, `exempt`, `unchecked`), `limit.allowance`, `limit.ms`, and with `unchecked` `limit.reason` (`error`, `timeout`).

What the binding is, from developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/ (read 2026-12-09):

- `period` is 10 or 60 seconds; `limit` is the count allowed in a period "in a single Cloudflare location". Whether the window is fixed or sliding is not stated.
- "Rate limits are approximate and apply separately in each Cloudflare location"; "Counts are eventually consistent: each check uses a local count", and "These counts do not combine into one worldwide limit." A burst can pass the limit before it is refused.
- A call that returns `success: false` does not add to the count.
- `namespace_id` is a positive integer, as a string, unique in the Cloudflare account; bindings with the same id share counts, across Workers too.
- The binding is not billed separately as far as the docs say: neither the binding page nor the Workers pricing page (developers.cloudflare.com/workers/platform/pricing/) names a price, and the limits page names no cap.
- Called from a cache-invoked entrypoint (`ListEntry`, `ConfigEntry`), the binding counts per isolate and never shares its count (~/code/lab_notebook/mpl-web-limiter-render-rca-2026-11-11.md). It is called from the gateway only, which has Workers Cache off.

What it did in production (issue #36; notebook/2026-12-05-build-log.md, 2026-12-09 "#36"):

- **EWR, exact.** A probe account (`internal-ratelimit-*`, `PATCH {}` to a namespace that does not exist: 404, no object touched) got its first 429 at the 302nd write, over 1 connection (341 sent in 9.4 s) and over 8 (348 sent in 1.5 s). A burst from the first account at the start of the next clock minute, 51 s after its last write, had 5 of 58 allowed: the previous minute still counts, so the window is not a fixed clock minute that starts afresh.
- **IAD, not enforced.** Account `c1`, build dc2e8609, 05:06:43–05:07:34: 678 `PATCH` writes in 51.6 s (8 connections, then 2), every one `limit.outcome=allowed`, `limit.allowance=write`, `limit.ms` 0 to 3, none `unchecked`, none `refused`. Our check ran on each with the account as the key and `WRITE_LIMIT` at 300 a minute; the binding answered `success: true` 678 times. Why IAD did not count is not visible to us.
- So the figures are a brake, not a promise: the README says so and gives both measurements.

## RPC bounds

Every call that leaves a Worker or an object races a timer: `send` in the RPC library for an object that is on it ([rpc.md](rpc.md); today `FlagReplicaDO`), and `call`, `ask` and `attempted` in [`src/rpc.ts`](../src/rpc.ts) for the rest. The bounds are `LIMITS.rpc_*` in [`src/core/pool.ts`](../src/core/pool.ts). Three rules set them:

- **A bound sits near the call's own p99.9 to maximum**, with headroom for an object that has to wake. Each call writes one `rpc.call` line with its `took_ms` and `bound_ms` (and is summed on its span as `rpc.<site>.count`, `.total_ms`, `.max_ms`), and [`bin/bounds.ts`](../bin/bounds.ts) prints one against the other by site, object and message kind, with the count of calls answered by another build than the caller's. Until 2026-12-06 a call set `rpc.<site>.ms` on its span, and the last call to a site overwrote the others.
- **Every bound has a named fallback**, so a tighter bound is not more `503`s: a second send, a stale copy, the retry alarm, or as the last resort a `503` with `Retry-After: 1`.
- **Bounds nest.** A bound a caller waits on is longer than the bounds of the calls made inside it, so the inner call gives up first: the entrypoint behind the cache answers `503` and the cache serves the copy it holds (`stale-if-error`), instead of both giving up at the same instant. A core test pins the order.

Measured in production over the 12 hours to 2026-12-06 15:48 UTC (`node bin/bounds.ts 720`; milliseconds; Workers Observability has no p99.99). In that window no call to an issue, a shard, the config cache or the list entrypoint went unanswered, and no call was sent twice.

| Site | Call | Calls | p99.9 | Max | Was | Now | When the bound is hit |
|---|---|---|---|---|---|---|---|
| `entity` (read) | gateway to an issue or namespace object: `GET` of an issue, its comments, a namespace, an audit verdict | 200,892 (`issue.get`) | 68 | 224 | 5,000, second send at 1,500 | 1,000, second send at 250 | Sent once more at 250 ms, first answer wins (`rpc.hedged`). A send that fails with a retryable error is sent once more after 0 to 100 ms (`rpc.retried`). No answer in 1,000: `503` + `Retry-After`. With `hedge_entity_reads` off: no second send for lateness, 1,000 |
| `entity` (write) | gateway to an issue or namespace object: create, patch, comment add, edit, remove | 29,692 (`issue.create`) | 376 | 1,455 | 5,000, second send at 1,500 | 2,000, second send at 1,000 | Sent once more at 1,000 ms with the same operation id, so the work is done once. A send that fails with a retryable error is sent once more after 0 to 100 ms, the same way. No answer in 2,000: `503` + `Retry-After`, outcome unknown, and the same `Idempotency-Key` gives the exact answer |
| `config` | gateway through the cache to `ConfigEntry`: a namespace record or a revocation record, by a request whose isolate holds no copy recent enough | 201,823 | 174 | 636 | 5,000, then 5,000 more for the body | 1,250, body included | The isolate's last copy, up to an hour old (`gate.source: stale`, `revocations.source: stale`). No copy at all: `503` + `Retry-After` (`unavailable`), fail closed |
| `config.source` | `ConfigEntry` (behind the cache) to a namespace, account or pool object; the gateway's `revoke`, mint record and token list, and the operator's override calls | 1,894 | 636 | 664 | 5,000 | 1,000 | `ConfigEntry` answers `503 no-store`, and the cache serves the copy it holds for up to an hour (`stale-if-error=3600`). `revoke`, the mint record, the token list and the override calls: `503` + `Retry-After`; all are safe to send again (a mint that is not recorded issues no token) |
| `config.purge` | gateway to `ConfigEntry.forget`, after an archive, a revocation or a flag change | 59 | 93 | 93 | 5,000 | 500 | The write stands. The change shows when the cached copy runs out, which is the staleness bound already stated for that record; a purge only hurries it. One `config.purge` line says so |
| `shard.put` | an issue or namespace object to its home shard | 15,207 | 287 | 429 | 2,000 | 1,000 | No request waits for it: a write waits 200 ms (500 on a create) and answers without it. Past the bound the retry alarm owns the row: first after about 2 s, then doubling, for an hour (`index.behind`, `index.retry`) |
| `shard.read` | `ListEntry` to each shard of a list; the audit's reads | 1,012 | 871 | 1,007 | 3,000 | 2,000, second send at 900 | Sent once more at 900 ms (a read changes nothing). Neither answers: the list fails whole, never partial, and the cache serves the last complete page for 60 s (`cache.status: STALE`); with no such page `503` + `Retry-After` |
| `list` | gateway through the cache to `ListEntry`; inside it the fan-out has its own cut-off | 635 | 1,073 | 1,073 | 10,000 for both, then 10,000 more for the body | 3,500, body included; fan-out cut off at 3,000 | The fan-out's cut-off passes first: `ListEntry` answers `503 no-store` and the cache serves the last complete page for 60 s. Otherwise `503` + `Retry-After` |
| `flags`, `overrides` | gateway through the cache to `ConfigEntry`, for a flag record | 163,964 / 189,373 | 301 / 147 | 519 / 1,000 | 50 waited, 1,000 behind the answer | unchanged | The request goes on with the isolate's copy or the defaults (`flags.source`, `flags.reason`); the read finishes behind the answer |
| `flags.replica.N`, `flags.store` | `ConfigEntry` or the operator's endpoint to one flag replica | 2,154 each / 23 | 300 / 241 | 300 / 241 | 300 | unchanged | The other two replicas answer; fewer than two on a write: `503` + `Retry-After` |
| `shard.pool`, `config.ask`, pool record reads | the pool's growth: the pool object to each shard, a shard to the pool object, and a versioned pool record read | 0 / 0 / not separable | | | 2,000 / 5,000 / 5,000 | 1,000 / 5,000 / 5,000 | Announcements are sent again by the next call to the config object; a writer keeps the record it has; a list that needs the newer record fails whole (as `shard.read`) |
| `stream.send` | an object or a Worker to a Pipeline, behind the answer | not measured until now | | | 5,000 | 5,000 | Nothing waits on it; the row is dropped and reported (`stream.send`, `rpc.unanswered`) |

`entity` is one site with two bounds. Split by the gateway's `op`: `issue.get` p99 33, p99.9 68, max 224; `issue.create` median 193, p99 305, p99.9 376, max 1,455; `issue.patch` max 292 of 47; `namespace.create` max 414 of 59. A read's bound is not set from the 224 alone: the reads in this window were mostly of objects already awake, and a read of a sleeping object looks like `config.source` (max 664).

Why each number:

- **Entity reads, second send at 250 ms:** past p99.9 (68) and past a read of an object in another region (92 to 117 ms from EWR to the EU; a first setting of 100 ms sent every such read twice, 7 of 7, and the second never won). Bound 1,000: room for a sleeping object (664 at `config.source`), and the second send still has 900.
- **Entity writes, second send at 1,000 ms** (600 until the shard-put-stall experiment of 2026-12-06 showed a create with a stalled index put taking 780 to 850 ms at p99, so each was sent twice for nothing)**:** a create waits up to 500 ms inside the object for its index (`awaited_create_ms`), and that is not lateness. 600 is past that wait and past p99.9 (376). Bound 2,000: the slowest create seen was 1,455, and the second send has 1,400.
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

## Sends to an issue or namespace object

The gateway's call to an issue or namespace object is **at most three sends**: the first, at most one hedge, at
most one retry. `attempted` in [`src/rpc.ts`](../src/rpc.ts) drives them and
[`src/rpc/sends.ts`](../src/rpc/sends.ts) is the machine that decides, as a pure function with a test of its own.

| What happened to a send | What is done |
|---|---|
| The first send has not answered after `rpc_read_hedge_ms` (250, a read) or `rpc_hedge_ms` (1,000, a write), and has not failed | **The hedge:** one more send, and the first answer wins |
| It threw an error marked `.retryable` and not `.overloaded` (`transient`) | **The retry:** one more send after a random wait under `min(rpc_entity_backoff_max_ms, 2 * rpc_entity_backoff_ms)` = 100 ms (exponential backoff with full jitter; there is one retry, so one step of it). Once per call, whichever send failed |
| It threw an error marked `.overloaded` | Nothing more is ever sent for this call: no retry, no hedge, and a retry already waiting is given up. A send that is already out is still waited for |
| It threw any other error (`fatal`), or outlived the bound | It is not sent again. A send that is already out is still waited for |

The classes are the RPC library's (`classOf`, from Cloudflare's rules for Durable Object errors). How the
hedge and the retry meet: the hedge is only for a first send that is still out, so once a retry is waiting or
sent no hedge joins it (two sends, never three, when the first send fails fast); after a hedge, a transient
failure of either send is still retried (three sends). Never more than one retry, never more than one hedge.

**Bounds.** Everything happens inside the one bound there was before: 1,000 ms for a read, 2,000 ms for a
write (`rpc_entity_read_ms`, `rpc_entity_ms`). Each send has its own timeout, which is what is left of that
bound when it is sent, and a backoff that would end at or past the bound is not begun. The worst-case time of
a request is unchanged. Each of our sends may also be up to three of the runtime's own (the stub's
`retry.maxRetries: 2`, for a send that did not reach the object), as before: 3 sends of ours is at most 9 of its.

**A new stub for every send.** The `work` each call site passes makes its stub itself (`issueStub`,
`namespaceStub`), so the hedge and the retry each get their own: a stub that threw may be broken for good.

**Why sending a write again is safe.** Every write the gateway sends this way does its work once however
often it arrives, and every send of one request is the same argument:

| Write | What makes a second arrival harmless |
|---|---|
| Create an issue or a namespace | The `Idempotency-Key` is the `create_token` stored with the entity: the same token and body is a replay, answered with the entity |
| Patch an issue or a namespace | `Call.op` (the `Idempotency-Key`, or an id made up once per request) is in the patch log (`op` table): a key seen with the same body is answered and not applied |
| Add a comment | `Call.op` is stored on the comment: an add whose op has a comment returns that comment |
| Edit a comment | It sets the body: setting it twice leaves it as set (the second arrival moves no revision; `updated_at` only moves when the body changes) |
| Remove a comment | A remove of a sequence number that was already removed is answered as removed |

Reads (`get`, `listComments`, `audit`) change nothing. A shard read through the same function has a hedge and
no retry: `ListEntry` was not part of this change.

**`201` whichever send answers** (GitHub #32). A create or a comment add whose first send did the work could
be answered by a later send that found the work done, as a replay: `200` to a client that sent one request and
whose request made the thing. The production canary saw it 3 times in 40 runs. Now every send of one gateway
request carries that request's own random id (`request_id` in the argument), the object remembers which
request made each create and each comment, and a replay with the same id is answered as the write it is:
`created: true`, `replayed: false`, so `201`. A client's own retry is another gateway request with another
id: still `200`. The memory is the object's, in memory only, the last 64 writes: nothing is stored, so no
write costs a row more (the cost pins did not move). If the object lost its memory between the two sends
(evicted, or restarted by a deploy), the later send answers `200` as before. Each such answer is counted:
`write.own_replay: true` on the object's wide event and on the gateway's. Version skew: the field is additive
both ways (an older object ignores it, an older gateway sends none and none never matches), so it needs no
deploy order, and both sends of one request always come from one gateway.

**Telemetry.** Each send is its own `rpc.call` line with `attempt` (1, 2, 3) and `backoff_ms` (what was
waited before it), and a failed one has `class` (`transient`, `overloaded`, `fatal`). A hedged call is one
`rpc.hedged` line and a retried call one `rpc.retried` line, both with `attempts`, `answered_by`,
`backoff_ms` and each send's `attempt.N.outcome` and `attempt.N.ms`. The gateway's wide event has
`retry.entity.count` (and `.total_ms`, the backoff) when a call of the request was retried, beside
`rpc.entity.count`, which counts every send.

**Hedges.** A read is sent once more after 250 ms (`rpc_read_hedge_ms`) inside a 1 s bound, a write after
1,000 ms (`rpc_hedge_ms`) inside a 2 s bound. `ListEntry`'s read of a shard is hedged the same way (900 ms
inside 2 s). A write that is only waiting for its index is not late: a replayed create waits for the index
like the first send.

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

## Cost

What the service costs in Durable Objects is measured where it is spent: every object counts what each invocation uses, in the dimensions Cloudflare bills, and reports it twice. Once on its own wide event, and once back to its caller, so the request that caused the work carries the total.

### What is billed

From [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) (SQLite storage backend, Workers Paid; read 2026-12-06, page dated 2026-11-13) and the [SQLite storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/). List prices, after the included monthly amounts:

| Dimension | Price | What counts |
|---|---|---|
| Requests | $0.15 per million (1 million a month included) | "Every RPC method call on a Durable Objects stub is its own RPC session and therefore a single billed request." Alarm invocations are requests too |
| Duration | $12.50 per million GB-s (400,000 GB-s included) | Wall-clock time "while the Durable Object is actively running or is idle in memory but unable to hibernate", at 128 MB "regardless of actual usage". It is "shared across all requests active on an Object at once". "Pending I/O operations keep an object in memory for up to 15 minutes each" |
| Rows read | $0.001 per million (25 billion included) | The statement's cursor counts them: `rowsRead` "may increase as you iterate the cursor. The final value is used for SQL billing" |
| Rows written | $1.00 per million (50 million included) | `rowsWritten`, the same way. "When writing data, every row update of an index counts as an additional row." "Deletes are counted as rows written." "Each `setAlarm()` is billed as a single row written." Key-value methods "store and query data in a hidden SQLite table and are billed as rows read and rows written" |
| Stored data | $0.20 per GB-month (5 GB included) | Until the data is removed. "All writes to a SQLite-backed Durable Object stores nominal amounts of metadata in internal tables in the Durable Object, which counts towards your billable storage" |

An idle object that can hibernate is not billed for duration, "even during the brief window before the runtime hibernates it" (10 seconds, per the [lifecycle page](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)). One that cannot (a timer is set, a promise given to `waitUntil` is unfinished, an outbound connection is open) stays in memory and billed until it is evicted "after 70-140 seconds of inactivity". None of the objects here holds a WebSocket or a timer between requests, so what keeps one billed is the work of its invocations: the request itself and whatever it leaves running behind its reply.

The pricing page still words SQLite storage billing as upcoming ("will be enabled in January 2026, with a target date of January 7, 2026 (no earlier)", also in the [changelog of 2025-12-12](https://developers.cloudflare.com/changelog/post/2025-12-12-durable-objects-sqlite-storage-billing/)). No page read says that it began.

### One mechanism

Every Durable Object class reaches its SQLite through one port, `metered` in [`src/do/sql.ts`](../src/do/sql.ts) (the RPC library's `counted`, [`src/rpc/sqlite.ts`](../src/rpc/sqlite.ts)). The port runs each statement **to its end** (`toArray`) before it reads the cursor's `rowsRead` and `rowsWritten`, whatever the caller does with the result. So no cursor is ever left part-read, and the number counted is the final one, which is the one billed. Every `exec` in the code is a single statement (for several in one string "the returned cursor is only for the last SQL statement", and the rest would go uncounted). No object uses the key-value API, and the only `setAlarm` and `deleteAlarm` are in [`src/do/invocation.ts`](../src/do/invocation.ts), which counts them.

What is counted is charged to the invocation that ran it. Every public method and every alarm of every class runs inside `invoked` ([`src/do/invocation.ts`](../src/do/invocation.ts)), which opens a unit of work (`scoped`, [`src/telemetry.ts`](../src/telemetry.ts)); the unit follows the invocation through every `await` and into the work it leaves behind its reply (AsyncLocalStorage), so two invocations that interleave in one object do not mix their counts.

[`test/ledger/cost.test.ts`](../test/ledger/cost.test.ts) checks the port against the documentation in the local runtime: an insert into a table with no index is 1 row written, with two indexes 3, nine such rows 27; a scan of ten rows reads 10, a seek by rowid 1, a seek through an index 2. Two things the documentation does not say, as measured there (local workerd, 2026-12-06): **schema statements count rows** (`CREATE TABLE` 2 rows written, 3 when its primary key is text, since that is an index; `CREATE INDEX` 1; a `CREATE … IF NOT EXISTS` that finds its table 0), and a delete counted the row but not its index entries. Whether production counts those the same way is not established.

### One wide event per unit of work

Three kinds of unit, each with exactly one wide event, written as a log line and never carrying a token, a body, a title, an operation id or free text. Each event starts with everything that was set on its span while the unit ran (the sums by call site, the namespace gate, the list's statistics), then states its own fields.

**`gateway`**: one per request.

| Field | Says |
|---|---|
| `request_id` | the `X-Request-Id` the client was given |
| `op`, `account_id`, `account`, `namespace`, `token.id`, `jurisdiction` | who and what; `account` is what the account is called |
| `error.reason` | on a `503`: which part did not answer. The client is told only `unavailable` |
| `outcome`, `status`, `build` | how it ended, and the build id of the code that ran |
| `answer_ms` | until the response was returned |
| `authentication_ms` | of that, until the token was checked (its signature, and the revocation record through the cache). With `read.ahead` the read ran during this time, not after it |
| `read.ahead` | `true`: the isolate held no copy of the revocation record to decide by, and this read of one thing (an issue, its comments, a namespace) was started alongside the wait for it and released once the token passed. Absent otherwise |
| `read.discarded` | `true`: such a read's answer was thrown away, because the token turned out revoked or the record could not be read. The response (`401`, `503`) did not wait for the read; this event did, so its `touch.*` and `cost.*` say what the read touched and cost |
| `config_reads_ms`, `entity_ms`, `list_ms` | time waited on cached config reads, on calls to the issue or namespace object, on the list. Sums of calls: calls made at once overlap, so the parts can exceed the whole. Each is also there by site: `rpc.<site>.count`, `.total_ms`, `.max_ms`, `read.cache.<kind>.*` |
| `touch.*` | the touch ledger's counts, as before |
| `cost.do_requests` | billed requests to objects made for this request, as reported back: the gateway's own calls, the calls those objects made (the shard put), and the calls a cached entrypoint made when this request's read missed the cache |
| `cost.statements`, `cost.rows_read`, `cost.rows_written` | SQL statements those calls ran, and the rows they read and wrote |
| `cost.alarms_set` | `setAlarm()` calls: each is billed as one more row written |
| `cost.<class>.requests`, `.rows_read`, `.rows_written` | the same by class (`issue`, `namespace`, `shard`, `config`), for the classes the request reached. A flag replica reports as `config`, as in the ledger |

```json
{"span":"gateway","revocations.source":"memory","revocations.age_ms":38,"revocations.count":0,"locate.namespace":"active","locate.source":"memory","locate.jurisdiction":"","locate.location_hint":"","gate.namespace":"active","gate.source":"memory","gate.age_ms":38,"rpc.entity.count":1,"rpc.entity.total_ms":7,"rpc.entity.max_ms":7,"op":"issue.create","account":"acme","jurisdiction":"","location_hint":"","token.id":"567cfa70-12e3-470a-829b-239016d6debc","namespace":"capture","flags.version":0,"flags.source":"defaults","flags.reason":"never_written","overrides.source":"defaults","overrides.reason":"never_written","flag.index_await_put":true,"authentication_ms":0,"pool.k":2,"pool.version":0,"indexed":true,"index_lag_ms":3,"outcome":"ok","status":201,"build":"91bd73e2-3e22-49c8-9f34-242a1c4b5bdf","answer_ms":7,"config_reads_ms":0,"entity_ms":7,"list_ms":0,"touch.issue":1,"touch.namespace":0,"touch.shard":1,"touch.config":0,"touch.entities":1,"touch.total":2,"config.miss":0,"cost.do_requests":2,"cost.statements":27,"cost.rows_read":33,"cost.rows_written":36,"cost.alarms_set":1,"cost.issue.requests":1,"cost.issue.rows_read":15,"cost.issue.rows_written":21,"cost.shard.requests":1,"cost.shard.rows_read":18,"cost.shard.rows_written":15}
```

**`object`**: one per object method call or alarm, of every class, written when the invocation is over: when the work it left behind its reply has ended too.

| Field | Says |
|---|---|
| `object`, `method` | the class (`IssueDO`, `NamespaceDO`, `IndexShard`, `AccountDO`, `FlagReplicaDO`) and the method, or `alarm`. A flag replica's one method is `rpc`; its message kind is `rpc.kind` |
| `account_id`, `namespace_id`, `namespace` | for an issue or namespace object that exists |
| `outcome`, `build`, `jurisdiction` | the reply's outcome (`threw` if it threw), the build that ran, where the object is |
| `ran_ms` | until it replied |
| `downstream.count`, `downstream_ms` | calls it made (the shard put, the config ask, the event stream send) and their time in all; by site in `rpc.<site>.*` |
| `background_ms` | time it stayed busy after replying |
| `cost.statements`, `cost.rows_read`, `cost.rows_written` | everything the invocation ran, work behind the reply included |
| `cost.alarms_set`, `cost.alarms_deleted` | `setAlarm()` calls (one billed row written each) and `deleteAlarm()` calls (the documentation does not say whether they are billed) |
| `cost.active_ms` | wall time from the call's arrival until its last piece of work ended: how long this invocation kept the object from hibernating. The proxy for billed duration |

```json
{"span":"object","entity.woke":true,"entity.wake_found":false,"jurisdiction":"","effects":"store,retry_cancel","revision":1,"indexed_revision":1,"rpc.shard.put.count":1,"rpc.shard.put.total_ms":3,"rpc.shard.put.max_ms":3,"cost.statements":4,"cost.rows_read":4,"cost.rows_written":4,"cost.alarms_set":1,"cost.alarms_deleted":1,"account":"acme","namespace":"capture","object":"IssueDO","method":"create","outcome":"ok","build":"db00a8fb-ec8b-4f1f-b6bf-3bb77077bf81","ran_ms":3,"downstream.count":1,"downstream_ms":3,"background_ms":0,"cost.active_ms":3}
```

**`entry`**: one per run of a cached entrypoint (`ListEntry`, `ConfigEntry`), which is once per cache miss.

| Field | Says |
|---|---|
| `entrypoint`, `read` | which one, and which read (`list`, `pool`, `namespace`, `revocations`, `flags`, `overrides`) |
| `outcome`, `status`, `build`, `jurisdiction` | `ok` or the status; the build |
| `took_ms`, `downstream.count`, `downstream_ms` | its whole run, and the calls it made (they run at once, so their sum can exceed the run) |
| `pool.k`, `shards.read`, `rows.fetched`, `rows.returned`, `refills` | for a list |
| `cost.*` | as on the gateway's event: what the objects it called reported back |

```json
{"span":"entry","rpc.shard.read.count":2,"rpc.shard.read.total_ms":5,"rpc.shard.read.max_ms":3,"pool.k":2,"shards.read":2,"rows.fetched":2,"rows.returned":2,"refills":0,"pool.refetched":0,"read.origin.list.count":1,"read.origin.list.total_ms":4,"read.origin.list.max_ms":4,"entrypoint":"ListEntry","read":"list","outcome":"ok","status":200,"build":"91bd73e2-3e22-49c8-9f34-242a1c4b5bdf","jurisdiction":"","took_ms":4,"downstream.count":2,"downstream_ms":5,"cost.do_requests":2,"cost.statements":2,"cost.rows_read":2,"cost.rows_written":0,"cost.alarms_set":0,"cost.shard.requests":2,"cost.shard.rows_read":2,"cost.shard.rows_written":0}
```

All three are from the local runtime (2026-12-06): the create of an issue with one label, whose row went to a shard that made its tables in that same put, then a list of the namespace. The lines that already existed are all still written: each call's `rpc.call`, the transition log, `rpc.served`, the trouble lines. The wide events do not repeat a call's own fields (its `call_id`, attempts, builds): they carry the sums.

### How cost travels back

An object's reply carries `touched`, and the first entry of it is the object itself. That entry now has a `cost`: `{ requests, statements, rows_read, rows_written, alarms_set }`, as of the moment it replied ([`src/core/cost.ts`](../src/core/cost.ts)). An object that called another (the issue's put to its shard, the pool object's `setPool`) passes the other's entry on with the cost the other reported. `ListEntry` and `ConfigEntry` pass theirs in `X-Touched`, as before. A library-based object ([rpc.md](rpc.md)) reports through the library's facts (`rows_read`, `rows_written` beside `sql_statements`, also on `rpc.call` and `rpc.served`), and its caller counts one request per attempt.

The gateway adds up the entries. It reads every entry through one tolerant function: an entry with no `cost` (an object still running the code from before this, for up to 300 s after the deploy) is one request that used nothing, and a field that is missing is zero. Nothing was added to any call or message, so this is one deploy, not two.

### What is not captured

- **Work after the reply cannot travel back.** It is on the object's own `object` event only: the index put when the write did not wait for it or stopped waiting, a put sent again by the retry alarm (its own `alarm` event), the issue's rewrite of its row when the shard confirms late, and the event stream send when no request was left to carry the row (otherwise the gateway sends it, and says so on a `stream.send` line with `sender: "gateway"`).
- **A comment's index put is never in `touched`** (the touch ledger's contract: `touch.shard` is 0 for `comment.add` and `comment.remove`), so the gateway's event has the issue's cost and not the shard's. The shard's `put` event has it.
- **A call that was not answered, and the losing send of a hedged call.** Both are billed requests and may have run statements; neither has a reply to carry a cost. They are counted in `rpc.<site>.count` on the caller's event and each has its own `rpc.call` or `rpc.hedged` line; the object's own event has what it used. The runtime's own retries of a call (`retry.maxRetries`) are invisible to the caller.
- **A cache hit costs nothing and says so**: `cost.*` is zero for a list or a config read served from Workers Cache. The run that filled the cache is its own `entry` event.
- **Work behind the gateway's answer** (a flag record refreshed in `waitUntil`, a purge, a pool follow-up) is not on the request's event. Each such read is an `entry` event of its own.
- **Duration is a proxy.** `cost.active_ms` is this invocation's own span of activity. Two invocations that overlap in one object are billed once ("shared across all requests active on an Object at once") and their `cost.active_ms` add up to more. It does not include time the object stays in memory after its last work ends. The runtime's clock only advances across I/O, so an invocation that does none reads 0 or 1.
- **Stored data** is not measured per invocation. A shard reports its database size on every put (`db_bytes` on its event, `shard_bytes` in the event stream); issue and namespace objects do not.
- **The platform's own metadata rows**, point-in-time recovery, and whether `deleteAlarm()` is billed: the documentation does not say, and nothing here can see them. `cost.alarms_deleted` is counted so that the answer can be applied when there is one.

### What the main operations cost

Measured in the local runtime; [`test/ledger/cost.test.ts`](../test/ledger/cost.test.ts) holds the create, read, patch, comment, list, revoke and mint rows and fails when they change. Where two numbers are added, the first is the issue's object and the second its shard's. "Warm": the object has its state in memory and its tables made. Estimates are list prices with no included amount taken off, per million operations, without duration.

| Operation | Requests | Statements | Rows read | Rows written (+ alarms set) | Estimate per million | Until 2026-12-06 |
|---|---|---|---|---|---|---|
| Create an issue | 2 (issue, shard put) | 4 + 2 | 4 + 0 | 4 + 4 (+ 1) | $9.30 | 14 + 4, 15 + 2, 21 + 5 (+ 1): $27.32 |
| Create a namespace | 2 (namespace, shard put) | 4 + 2 | 4 + 0 | 4 + 4 (+ 1) | $9.30 | 9, 9, 14 (+ 1) in its object: $20.31 |
| Read an issue, warm | 1 | 0 | 0 | 0 | $0.15 | the same |
| Patch the title (an issue with one label) | 2 | 4 + 2 | 4 + 2 | 3 + 2 (+ 1) | $6.31 | 6 + 6, 7 + 5, 4 + 6 (+ 1): $11.31 |
| Add a comment (the same issue) | 2 | 4 + 2 | 3 + 2 | 4 + 2 (+ 1) | $7.31 | 5 + 6, 3 + 5, 4 + 6 (+ 1): $11.31 |
| Read comments (two comments) | 1 | 1 | 2 | 0 | $0.15 | 2 statements, 10 rows read |
| List issues, cache miss, 2 shards | 2 | 2 | rows returned | 0 | $0.30 | the same |
| List issues, cache hit | 0 | 0 | 0 | 0 | $0 | the same |
| Revoke a token | 1 | 7 | 7 | 2 (12 the first time: 10 for the schema) | $2.16 | 14, 22 (17 after the first), 2: $2.17 |
| Mint a token (recorded in the account object) | 1 | 2 (3 when the mint wakes the object, 7 the first time) | 4 (7; 10) | 2: the row and its index entry (8 the first time: the record's tables) | $2.15 | nothing: a mint wrote nothing |
| Read the flags (operator) | 3 | 0 warm | 0 warm | 0 | $0.45 | the same |
| Replace the flags (operator) | 12 | 9 (15 the first time) | 9 (15) | 9 (21 the first time) | $10.81 | 27 statements |
| Read an account's flag overrides | 1 | 1 | 1 | 0 | $0.15 | 2 statements, 6 rows read |
| Replace them | 1 | 3 | 3 | 1 | $1.15 | 10 statements, 13 rows read |

Rows written are nearly all of it: a create is $0.30 of requests and $9 of rows. What a create's 9 rows are: the `issue` table [2] and its row [1], the row again when the shard confirms [1], the alarm [1], and the shard's `row` with its three index entries [4].

Costs that come once, on top of the table:

- **A shard's first put** makes its tables: 10 more rows written, once per shard.
- **A shard's first put after it wakes** reads its `meta` row and its row estimate and stores a new version lease: 4 statements, 9 rows read and 1 row written more than the table says. A shard that sleeps between puts pays it on every put; a busy shard pays it once per wake and once every 1,024 puts.
- **An issue's first patch** makes its `op` table (2 rows written), **its first comment** `comment` and its index (3 rows written), its first long body (over 4,096 characters) `body` (2), its first removed comment `gone` (2). An issue that is created and never changed has one table.
- **Every eighth patch** of an issue runs one more statement, which tidies its patch log.

Duration comes on top and has to be read from production: at 128 MB, each millisecond an invocation keeps its object active is $0.0016 per million invocations, so a create whose object stays busy for one second behind its reply is $1.60 per million.

`node bin/cost.ts [minutes]` prints both views from Workers Observability: by operation (count; median, p99 and maximum of requests, rows read and rows written per request; the mean active time of the object methods that serve it; the estimate by dimension) and by object method (statements, rows, active time, estimate).

### Reconciling with the bill

The dashboard's Durable Objects page is the one documented place to see SQLite storage usage (the changelog above: "To view your SQLite storage usage, go to the Durable Objects page").

The GraphQL Analytics API has four Durable Objects datasets, per [Metrics and analytics](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/): `durableObjectsInvocationsAdaptiveGroups`, `durableObjectsPeriodicGroups`, `durableObjectsStorageGroups`, `durableObjectsSubrequestsAdaptiveGroups`. That page documents only these fields: `sum { requests responseBodySize }` on the first, `sum { cpuTime }` and the `memoryUsageBytes` quantiles on the second, `max { storedBytes }` on the third. **It documents no field for rows read, rows written or billed duration, and no dimensions**; it says to "use GraphQL Introspection to get information on the fields exposed by each datasets". Introspection needs the account's API token and was not run for this document, so whether a dataset has per-namespace rows and duration is **not established**. (`rowsRead` and `rowsWritten` are documented on `d1AnalyticsAdaptiveGroups`, which is D1's dataset, not this.)

Until that is settled, reconcile by totals over the same UTC day:

| Bill | Telemetry |
|---|---|
| Requests | the count of `object` events (each is one method call or alarm that ran) |
| Rows read | the sum of `cost.rows_read` over `object` events |
| Rows written | the sum of `cost.rows_written` plus the sum of `cost.alarms_set`, over `object` events |
| Duration | at most the sum of `cost.active_ms` × 0.128 GB ÷ 1000, less where invocations overlapped |

Use the `object` events for this, not the gateway's: only they have the work done behind replies. A gap that stays after that is one of the things under "What is not captured", and the size of it is the measurement of them.

### Waste seen in the counts, and what became of it

Ten things were read off the per-statement counts of these operations on 2026-12-06 and eight were removed the same day (commits "Cost (1)" to "Cost (10)"). The counts as they are now, statement by statement, are in [`evidence/cost-per-statement.txt`](../evidence/cost-per-statement.txt) (rows written per statement in brackets below); the counts before are in that file's history.

1. **An issue's schema was 15 of the 21 rows its create wrote.** Seven schema statements in every create. Now one table: the identity is columns of the `issue` row, a body lives in the row unless it is long, and `op`, `comment`, `gone` and `body` are made by the first write that needs them. Fixed.
2. **A create stored the issue twice** (the transition returned `store` twice). Fixed: one store per step.
3. **Every listed write arms the retry alarm and then cancels it.** `setAlarm()` when the row leaves [1 billed row], `deleteAlarm()` when the shard confirms a few milliseconds later. **Not changed.** The alarm is set in the transaction that commits the write, and that is the whole guarantee: there is no moment at which a committed write has an unconfirmed row and nothing that will wake the object to send it again, whatever dies and whenever. The only way to not pay for it is to arm it later (when the wait for the shard ends without a confirmation), and then an object that dies after its commit and before it arms has a committed row that nothing retries until something touches the issue. That is the guarantee, weakened; it is 1 of a create's 9 rows.
4. **The issue row is rewritten when the shard confirms** [1], to record `indexed_revision`. **Not changed.** It is the only durable record that the row was confirmed. Without it an object that wakes cannot tell a confirmed row from one that was never taken, and has to ask its shard (a read touches no shard today) or send the row again (a put, 2 rows, on every wake).
5. **A shard put rewrote labels that did not change** [2 per label per put]. Fixed: only the labels a row lost or gained are touched.
6. **The patch log cost 2 rows per patch** and two pruning deletes on every patch. Fixed: `op` is keyed by its sequence number [1], and one statement tidies it every eighth patch.
7. **The shard's `meta` row was rewritten on every put** [1], `max(seq)` was read again for every reply, and the upsert rewrote the `by_created` index entry of a row it held [1]. Fixed: the version is stored as a lease (see `VERSION_LEASE` in [`src/core/shard.ts`](../src/core/shard.ts)), the estimate is read once per wake, and `created_at` is not in the upsert's SET.
8. **Reads that read more than they returned.** `AccountDO` probed the schema on every read (10 of the 13 rows a revocations read counted), and a page of one comment read 6 rows in 2 statements. Fixed: one probe per wake, and one statement per page.
9. **`FlagReplicaDO` ran its two `CREATE TABLE IF NOT EXISTS` on every change.** Fixed: a table is made when it is missing.
10. **The event stream send kept the issue's object active behind every write**: 0.5 to 1.7 s after a create in production, at $0.0016 per million per millisecond $0.80 to $2.70 per million creates in duration, and the reason an issue's `cost.active_ms` was far above its `ran_ms`. Fixed: the row rides the write's reply and the gateway sends it ("the event" in [`src/do/entity.ts`](../src/do/entity.ts)). The object sends a row itself only when no request is left to carry it. What production's `cost.active_ms` says after this is not measured yet.
