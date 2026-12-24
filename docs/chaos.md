# Fault injection in production

The service can break its own calls on purpose, in production, so that each fallback the design promises (a hedge, a stale copy, a retry alarm, two replicas of three) is seen to work on the real platform and not only in `test/faults/`. A **fault rule** is data: which fault, into which call, for whose requests, until when. An operator writes rules through `/v1/faults`; every call the service makes asks the rules before it is sent; `bin/chaos.ts` runs named experiments built from them.

The pure part is [`src/core/faults.ts`](../src/core/faults.ts) (the rule, its validation, the decision). The wiring is in [`src/rpc.ts`](../src/rpc.ts) (`arming`, `planned`, `carried`), the endpoints in [`src/entry/gateway.ts`](../src/entry/gateway.ts).

## A rule

```json
{
  "id": "entity-read-stall",
  "fault": { "t": "stall" },
  "where": { "side": "client", "site": "entity", "attempt": 1 },
  "target": { "accounts": ["internal-chaos"], "namespaces": [], "issues": [], "percentage": 100 },
  "expires_at": "2026-12-06T13:10:00Z",
  "note_code": "chaos_experiment"
}
```

| Field | Meaning |
|---|---|
| `id` | 1 to 64 of `a-z 0-9 . _ -`, unique among the rules. It is what telemetry and `X-Fault` name. |
| `fault` | `delay` (`ms`, 1 to 10,000), `stall` (never answers), `transient` (a retryable error), `overloaded`, `fatal`, and for a library-based object's calls only: `unsupported` (answers as a build that does not know the message) and `reply_lost` (acts, then loses its reply). The same seven as [rpc.md](rpc.md), "Fault injection". |
| `where.side` | `client`: in place of the send, at the caller. `server`: at the object, which only a library-based object (`FlagReplicaDO`) can do; a `stall` there is refused, because a stall is the caller's fault to have. |
| `where.site` | The door name of the call: `entity`, `shard.put`, `shard.read`, `shard.pool`, `config`, `config.source`, `config.ask`, `config.purge`, `list`, `stream.send`, `flags`, `overrides`, `flags.replica.0` to `.2`, `flags.store`. |
| `where.object`, `where.message_kind` | For library calls: the object's class and the message kind (`read`, `prepare`, `accept`, `store`). At least one of `site` and `object` is required. For a door call, `message_kind` is the kind of a config read (`namespace`, `revocations`, ...) where there is one. |
| `where.attempt` | Optional. Only this attempt: 1 is the first send, 2 the hedge or the first retry (3: an entity call's retry after its hedge). Without it, every attempt. |
| `target.accounts`, `.namespaces`, `.issues` | Lists of exact names, 16 at most each; an empty list does not narrow. A request matches when it matches every list that is not empty. |
| `target.percentage` | 0 to 100, up to two decimals. The draw is by (rule id, the request's issue, else namespace, else account), the flag hash: the same requests are hit for as long as the rule stands, on every isolate, every attempt alike. `target.per_attempt: true` draws each attempt independently instead. |
| `widened` | Optional, default false. Without it every name in `target.accounts` must begin `internal-`, and the list must not be empty. With `widened: true` the rule may name customer accounts, or nobody (everyone). |
| `expires_at` | **Required.** ISO 8601 with a zone, in the future, at most one hour ahead. |
| `note_code` | Why, from a fixed list: `chaos_experiment`, `game_day`, `incident_reproduction`, `verification`. No free text. |

Unknown fields are refused. At most 16 rules, 8 KiB in all. Validation is strict at the write and lenient at the read: a stored rule this build cannot read is not in force (so a rule written by a later build is simply ignored by an earlier one).

**Expiry is checked at every decision**, against the deciding isolate's clock; an expired rule injects nothing from that instant, wherever it is still stored. Expired rules are dropped by the next write of the record, whichever section that write replaces.

## Where the rules live, and why there

The rules are a reserved section, `faults`, of the global flag ruleset ([flags.md](flags.md)): the same three `FlagReplicaDO` replicas, the same agreed write, the same cached route, the same 25 seconds of trust in an isolate's copy. Not a record of their own, because everything a control plane for faults needs was already built and measured for flags, and a second copy of it would be a second thing to be wrong:

- **No read is added to any request.** Every authenticated request already loads the ruleset. The rules arrive with it.
- **One version, one agreement.** The kill switch is one write that two replicas of three confirm; that property is the flag write's, proven in `test/faults/flags.test.ts`, not a new claim.
- **No new message kind, no new method.** The replicas carry the section without reading it, so `rpc.lock` is unchanged, and a new kind of rule never needs a replica deploy.

The cost: flags and fault rules share a version and an ETag. A `PUT /v1/faults` between an operator's read and write of `/v1/flags` makes that flags write a `412`, and the other way round. Both are rare, operator-only, and answered by reading again.

## How a rule reaches a call

Whoever starts a unit of work decides, **once**, which rules apply to it, and the result (the unit is *armed*) is carried to everything the unit does:

1. **The gateway**, as soon as the token's MAC is good and before anything is read for the request, takes the rules from the copy of the ruleset its isolate holds, if that copy was read at most 25 s ago. No read, no wait. An isolate with no recent copy arms nothing. The request's account, and the namespace and issue its route names, are matched against each rule's target, and the percentage is drawn.
2. **Every call the request makes** asks what is armed before it is sent (`planned` in `src/rpc.ts`): the calls through the door (`entity`, `shard.read`, `config`, `list`, `stream.send`, `flags`, `overrides`), and library calls, for both sides. The object's side of a library call travels to the object in the call's envelope (`fault`), so an object decides nothing: it injects what its caller sent.
3. **Into the issue's object**: what is armed travels in the RPC argument's field `faults` on `create`, `patch`, `addComment` and `removeComment`, and the object arms its own invocation with it. That is how a rule on `shard.put`, a call the object makes, follows the request that caused it.
4. **The ruleset's own route** (`GET /config?read=flags`, run for the cache, for no account) arms from what its isolate itself read from the replicas at most 25 s ago, and only with rules that name nobody.

With no rule armed, which is every request when no rule is in force, a call pays one array-length check.

Not carried, so not reachable by a rule today: calls made inside the cached list and config origins on behalf of a request (the cache answers for many requests, so there is no one request to carry), `NamespaceDO`'s calls, `editComment`, and alarms.

### One request, by header

`X-Fault: <rule id>` attaches one stored, unexpired rule to that one request, whatever the rule's target says (its `where` and its expiry still apply). It is honoured for:

- a token of an account named `internal-*`, on any route;
- an operator (magic) token, on `/v1/flags` and `/v1/accounts/{account_id}/flags`.

From anyone else the header is ignored: no error, no header on the answer, nothing in the timing. It is never read on `/v1/faults`. A request it was honoured for (and any internal or operator request a rule was armed for) is answered with `X-Fault-Armed: <rule ids>`; that header is never sent to a customer.

The header names a rule and carries none: an operator token is still needed to put a fault into the system, the fault still has an end time and a reason on record, and the kill switch stops header faults with the rest.

## The operator API

Operator (magic) token only; anyone else gets `403`.

| | |
|---|---|
| `GET /v1/faults` | `{ "version", "faults": [...], "injection": "by_rule" \| "off" }`, `ETag: "<version>"`. Read from the replicas, two of three. |
| `PUT /v1/faults` | Body `{ "faults": [...] }`, `If-Match: "<version>"` required. Replaces the whole section. `400` a rule refused (the message says which and why), `412` the version has moved, `409` lost to a concurrent write, `503` fewer than two replicas confirmed (send it again: a retry of a write that happened is answered as that write). |
| `DELETE /v1/faults` | **The kill switch.** Clears every rule. No body, no `If-Match`, nothing about the request can make it refuse. `200` with the now-empty section; `503` if fewer than two replicas confirmed. |

`version` is the ruleset's, the one `/v1/flags` shows.

## Stopping

Four ways, from the gentlest:

1. **The end time.** Every rule has one, an hour ahead at most, checked at every decision.
2. **An ordinary write** without the rule (`PUT /v1/faults`).
3. **The kill switch**, `DELETE /v1/faults` or `node --env-file=.env bin/chaos.ts --kill`. One agreed write of an empty section on top of whatever is current: it needs no version, two replicas of three are enough, and it is safe to send again (once the section is empty it writes nothing). If it loses to a concurrent writer it tries again on top of that writer's ruleset, three times in all. The isolate that took it injects nothing from that moment, the cache is purged, and every other isolate follows as it next reads the record: **25 s at the most**, the time an isolate trusts its copy.
4. **The deploy's own setting**, `FAULT_INJECTION=off pnpm exec cf deploy`. Read at the point of injection and at arming: with it, nothing is injected anywhere, whatever the rules say and whatever a request carries. Rules can still be read, written and cleared. It needs no replica and no record, and takes effect as isolates and objects pick up the deploy (up to 5 minutes for an object).

## Self-healing: a rule cannot keep itself in force

The danger in keeping fault rules where they are read from is a rule that breaks its own removal. Each way that could happen, and why it does not:

- **A rule breaks the gateway's read of the ruleset** (site `flags`). The gateway arms only from a copy read at most 25 s ago. When its reads fail, the copy ages, and after 25 s the isolate arms nothing, including that rule; the next read is clean. Stale flags are still served (that is flags' own fallback); stale *fault rules* never are. Tested: "when the record that carries the rules cannot be read, nothing is injected".
- **A rule breaks the ruleset route's reads of the replicas** (object `FlagReplicaDO`, kind `read`). That route arms only from what its own isolate read from the replicas at most 25 s ago, never from the cache's copy. If the rule stops the read from succeeding, nothing renews what the isolate holds, and within 25 s it reads clean again and sees whatever the replicas hold by then: the rule, or the kill switch's empty section. So even all three replicas stalled is a duty cycle, not a lock, and customer requests are answered throughout from stale flags or defaults. Tested: "a rule on the reads of the flag replicas ... cannot hold that path shut".
- **A rule breaks the operator's writes.** It cannot: an operator request is never armed from the rules. It has no account to match, and the only way to fault it is its own `X-Fault` header on a flags route. `/v1/faults`, the kill switch included, reads no fault header at all. So the path that removes rules is never faulted by rules.
- **The replicas are really down** (not by a rule). Then no rule can be removed, and none needs to be: nothing can read the record either, every isolate's copy ages out in 25 s, and nothing is injected. With one replica down the kill switch works (tested with replica 1 dropped).
- **A rule that survives all of that** still ends at its `expires_at`, an hour at most, and `FAULT_INJECTION=off` needs nothing from the record.

One case is bounded only by expiry and the deploy setting: a rule that leaves exactly one replica readable by the ruleset's route, while that one replica is behind the kill switch's write and cannot be stored to. The route would keep reading the old rule from it. A replica that answers reads and refuses stores is not a state the replica has, the kill's own stores go to all three, and the rule still ends at its `expires_at`.

## Telemetry

| Where | Fields |
|---|---|
| `rpc.call`, every line | `fault.injected` (true or false). When true: `fault.rule` (the rule ids), and for a door call `fault.kind` and `fault.side`; a library call has `attempt.N.fault` as before (`client:<kind>`, `server:<kind>`). |
| `rpc.served` (the object's side) | `fault.injected`, `fault.kind`, as before. |
| The unit's wide event (`gateway`, an object's invocation, `entry`) | `fault.count`, the faults injected into this unit's own calls, and `fault.rules`, their rule ids. Absent when none. |
| `gateway` | `fault.armed`: the rules armed for the request, injected or not. Absent when none. |
| `faults.kill` | `outcome` (`clear` or `unavailable`), `kill.tries`, `flags.version`. |
| `flags.write` | `flags.record: "faults"` for a `PUT /v1/faults`. |

A send that loses to its hedge and is still unanswered when the request ends writes no line (true of real stalls too): the request's `fault.count` and its `rpc.hedged` line are the record of it.

**The SLO** (`node bin/q.ts`). A request with `fault.armed` from an account named `internal-*` is an experiment: it is counted on its own line and left out of the SLI, the burn rate and both alerts, so an experiment cannot page anyone or spend the budget. A request with `fault.armed` from any other account was reached by a widened rule, and what it saw a customer saw: it stays in every figure, and is counted beside them (`NOTE faulted on purpose, customer accounts`). A rule that names nobody is armed for every request for as long as it stands, so that line then counts all traffic, injected into or not.

## Experiments

```
node --env-file=.env bin/chaos.ts --list
node --env-file=.env bin/chaos.ts --run entity-read-stall     # against ISSUES_URL; --base <url> for another
node --env-file=.env bin/chaos.ts --kill
```

An experiment is data in [`bin/chaos.ts`](../bin/chaos.ts): a hypothesis, its rules, a small load from the account `internal-chaos` in a namespace of its own, an abort condition, and how long the rule may live. A run:

1. refuses to start if any rule is already in force, or the deploy has `FAULT_INJECTION=off`;
2. sends the warm-up, with no rule;
3. writes the rule, ending by itself after the experiment's duration (2 to 3 minutes);
4. asks until three answers running carry the rule in `X-Fault-Armed` (40 s at most);
5. sends the load, in small rounds, and **stops and pulls the kill switch** the moment the abort condition is met;
6. removes the rule (an ordinary write; the kill switch if that fails, on Ctrl-C, and on any error), and asks until three answers running are clean;
7. prints `CONFIRMED`, `REFUTED`, `ABORTED` or `NOT ESTABLISHED`, and exits 0 only for the first.

A run sends at most 300 requests, counted where they are sent. Only requests whose answer names the rule are judged, except where the experiment says every request is.

| Experiment | Rule | Hypothesis | Passes when |
|---|---|---|---|
| `entity-read-stall` | `stall`, `entity`, attempt 1 | The hedge answers the read | Every armed read is `200`, p99 under 1.5 s |
| `entity-transient` | `transient`, `entity`, attempt 1 | The read is retried on a fresh stub | Every armed read is `200`, p99 under 1.5 s: the failed send is sent once more after a backoff of 0 to 100 ms ([internals.md](internals.md#sends-to-an-issue-or-namespace-object)). Until that retry was built (2026-12-06) this ended `ABORTED`, 8 of 8 armed reads `503`. Not yet run against a deploy that has the retry |
| `shard-put-stall` | `stall`, `shard.put` | The create is still `201`, `indexed` false on its event, and listed after the retry | Every armed create is `201`/`false` under 2.5 s, and all are listed within 90 s of the rule's removal |
| `config-read-failure` | `fatal`, `config` | A warm isolate answers from the copy it holds | Every armed read is `200` over 15 s of failing config reads |
| `flags-all-replicas-stalled` | `stall`, `FlagReplicaDO` `read`, names nobody (**widened**) | Requests are answered from stale flags or defaults | All 100 reads are `200` over 35 s, and the rule is removed by an ordinary write |
| `flags-replica-unsupported` | `unsupported` at the object, `flags.replica.1` `read`, by `X-Fault` on the operator's own reads | The other two answer | Every armed `GET /v1/flags` is `200` |
| `flags-write-reply-lost` | `reply_lost` at the object, `accept`, attempt 1, by `X-Fault` on the operator's own writes | The write is sent again and made exactly once | Every armed write of the same flags is `200` with the version exactly one more |

## Limits

| | |
|---|---|
| Rules | 16, 8 KiB in all |
| Names per target list | 16 |
| A delay | 10 s |
| A rule's life | 1 hour from the write |
| Time for a write or the kill switch to reach every isolate | 25 s (`LIMITS.trust_ms`) |
| Requests in one experiment run | 300 |

## Deploying it

Two deploys, in this order, 330 s apart (an object can run the previous deploy's code for 300 s):

1. **Expand.** The ruleset has a `faults` section that the replicas store and nothing writes; the call envelope has a `fault` field that objects act on and no caller sends.
2. **Use.** Rules are written, armed and injected.

A replica from before step 1 would drop the section from a ruleset it stored, and an object from before step 1 would ignore a fault sent to it. A write counts a replica as holding a ruleset only if it holds its fault rules too, so a mixed set of replicas cannot confirm a write it has half lost.
