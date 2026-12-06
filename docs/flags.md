# Feature flags

Flags for this service's own behaviour, set by an operator and targeted at accounts, namespaces and issues. They are internal: customers do not see them, and the README does not mention them.

| Where | What |
|---|---|
| [`src/core/flags.ts`](../src/core/flags.ts) | the registry, the two records, evaluation, the replica's part in a write (`replicaStep`), validation. Pure |
| [`src/do/flag-replica.ts`](../src/do/flag-replica.ts) | `FlagReplicaDO`: one replica of the global ruleset, served through the RPC library ([rpc.md](rpc.md)): one wire method, the messages `read`, `prepare`, `accept`, `store` |
| [`src/do/account-config.ts`](../src/do/account-config.ts) | the account's overrides, beside its pool and revocation records |
| [`src/entry/flags.ts`](../src/entry/flags.ts) | asking the three replicas; the operator's read and write protocol |
| [`src/entry/config.ts`](../src/entry/config.ts) | the two cached routes, and how a request loads the records |
| [`src/entry/gateway.ts`](../src/entry/gateway.ts) | deciding once per request; the operator endpoints |

## The registry

Code is the source of truth for which flags exist. A flag has a name, a rollout unit and a default.

| Flag | Unit | Default | When `false` |
|---|---|---|---|
| `hedge_entity_reads` | account | `true` | The gateway's read of an issue object (`GET` of an issue, or of its comments) is not sent a second time for being late (no hedge). A send that fails with a retryable error is still sent once more |
| `index_await_put` | issue | `true` | An issue write (create, patch, comment add or remove) does not wait for its index put to be acknowledged. It answers at once, as if the awaited put had not answered in time: `X-Indexed: false`, unless the row was already confirmed (a replay). The put has still left, and is confirmed or retried by the issue's timer exactly as before |

Adding a flag: add it to `REGISTRY`, `FLAG_NAMES`, `decideAll` and `DEFAULT_DECISIONS` in `src/core/flags.ts` (the compiler and a core test insist on all four), then name the endpoints that act on it in `flagsUsed` in the gateway.

## Two records

The global ruleset also carries a second section, `faults`: the fault rules of [chaos.md](chaos.md). The replicas store it without reading it, a flags write carries it forward (less the rules that have expired), and it shares the ruleset's version: a write of either section moves the version both are conditional on.

**The global ruleset**, one for the whole service:

```json
{ "version": 7, "change_id": "…", "flags": { "index_await_put": { "percentage": 25, "salt": "a" } } }
```

`percentage` is 0 to 100 with at most two decimals. At most 256 KiB encoded. It is held by three Durable Objects of class `FlagReplicaDO`, named `flags-0`, `flags-1` and `flags-2`, outside any jurisdiction, with location hints `wnam`, `weur` and `apac`. Each holds the ruleset, and its part in the agreement on the next one. It takes four messages, all idempotent and safe to send again, through the one wire method of the RPC library ([rpc.md](rpc.md)):

- `read` answers the ruleset held: version 0 and no flags when the replica was never written, which is every flag at its default.
- `prepare` and `accept` are the two steps by which the replicas agree on which ruleset becomes the next version ([the write protocol](#the-write-protocol-for-the-global-ruleset)). What a replica has accepted is not what it holds, and `read` never shows it.
- `store` keeps the offer only if its `(version, change_id)` is greater than what is held, compared in that order, and answers what is now held.

Only a ruleset the replicas agreed on is ever sent to `store`, and they agree on one per version. So a version names one document, everywhere and for good, and `store` only carries it to the replicas that do not hold it yet: stores may be lost, repeated or arrive in any order. (The `change_id` in the comparison no longer decides anything between two writers. It is kept so that replicas converge whatever they are handed.)

**An account's overrides**, one per account, in a table of its `AccountConfigDO`:

```json
{ "version": 3, "flags": { "index_await_put": { "account": false, "namespaces": { "main": true }, "issues": { "main/fix-login": false } } } }
```

Names are matched exactly, in their folded (lower-case) form. There are no patterns. At most 16 KiB encoded and at most 100 issues per flag.

## How a flag is decided

`decide` in `src/core/flags.ts`. Pure and total: it always answers `true` or `false`. The most specific setting wins:

1. the account's override for this issue (`"namespace/key"`),
2. its override for this namespace,
3. its override for the whole account,
4. the global percentage: the unit is in when `fnv1a32("{flag}:{salt}:{unit}") % 10000 < round(percentage * 100)`, where the unit is the account, `account/namespace` or `account/namespace/key`, as the flag's unit says. A request that is not about such a unit (a list, for a flag whose unit is the issue) skips this step,
5. the registry's default.

A record that is missing, or could not be loaded, only removes its steps. A flag name inside a stored record that the registry does not hold is never looked up. A stored percentage outside 0 to 100 is clamped.

The bucket does not depend on the percentage, so raising a percentage only ever adds units, and lowering it only removes them. Changing the salt draws a different set.

A percentage of 0 is a setting, not an absence: it turns the flag off for every unit, whatever the default. To go back to the default, leave the flag out of the document.

## In the request path

Once a token's signature is verified its account is known, and the gateway asks for both records at once, alongside the revocation record it already reads. Each record has its own cached route on `ConfigEntry`, its own cache key and tag, and its own lifetime.

| | Global ruleset | Account overrides |
|---|---|---|
| Route | `/config?read=flags` | `/config?read=overrides&account=…` |
| Cache tag | `flags` | `overrides:{account}` |
| Cache-Control setting | `CACHE_FLAGS` | `CACHE_OVERRIDES` |
| Default | `max-age=2, stale-while-revalidate=3, stale-if-error=3600` | the same |
| Isolate memory | 1 MiB | 4 MiB |
| Read kind in `issues.reads` and `bin/reads.ts` | `flags` | `overrides` |

Each record is resolved in this order, and the result is a value, never an error:

1. **`fresh`**: this isolate's copy, at most `LIMITS.trust_ms` old (25 s).
2. **`cache`**: the cached route, waited for at most `LIMITS.rpc_flags_ms` (50 ms).
3. **`stale`**: this isolate's copy, however old.
4. **`defaults`**: nothing. Every flag is decided without this record. The reason is recorded: `timeout`, `error`, `undecodable`, or `never_written` (the ordinary state before the first write).

**Refresh behind the answer.** Once the isolate's copy is 1 s old (`LIMITS.refresh_after_ms`), the request that notices reads the record again after it has answered, one read at a time per record. A busy isolate therefore never waits on the cache; only a new isolate, or one idle for more than 25 s, does. The revocation record and the namespace record are trusted for the same 25 s, so a revocation or an archive is in force everywhere within 30 s. A namespace remembered as missing is trusted for `MEMO_MS` (5 s) only, so a new namespace is still usable everywhere within 10 s.

A read the request stopped waiting for is not abandoned: it carries on behind the answer (`waitUntil`, at most `LIMITS.rpc_flags_fill_ms`, 1 s) and fills the isolate's copy for the next request. An isolate never replaces the ruleset or the overrides it holds with an older version.

Flags are decided once per request (`flagged` in the gateway) into a plain value, `{ hedge_entity_reads, index_await_put }`, which is passed down. Nothing evaluates a flag inside a Durable Object: `index_await_put` reaches the issue as the field `await_index` of the RPC argument. That field is additive: an issue object running older code ignores it, and one running newer code that receives no such field waits, as before.

**Behind the cache**, the ruleset's route asks all three replicas at once, each within `LIMITS.rpc_flag_replica_ms` (300 ms), and answers the greatest `(version, change_id)` among those that answered. One answer is enough. If none answered it answers `503`, so the cache goes on serving what it has (`stale-if-error`). A replica that answered with less is sent the greater ruleset behind the answer (read repair). It is sent what another replica holds, never what one has only accepted. The overrides' route reads the account's `AccountConfigDO`, as the revocation route does.

## Telemetry

On every authenticated request's `gateway` line:

| Attribute | Says |
|---|---|
| `flags.version` | the ruleset's version; 0 when there was none |
| `flags.source` | `fresh`, `cache`, `stale` or `defaults` |
| `flags.reason` | with `defaults`: `never_written`, `timeout`, `error` or `undecodable` |
| `overrides.source`, `overrides.reason` | the same for the account's overrides |
| `flag.hedge_entity_reads`, `flag.index_await_put` | what the flag was decided to be, on the endpoints that act on it |

So "which source served this request" is `flags.source` and `overrides.source`; `stale` or a `defaults` whose reason is not `never_written` means the record could not be read in time.

One `flags.replicas` line per read behind the cache: `replica.0.ms`, `replica.0.outcome` (`answered`, `timeout`, `error`), `replica.0.version` (-1: no answer), the same for replicas 1 and 2, `replicas.answered`, and the `flags.version` chosen (-1: none). One `flags.write` line per operator write: `flags.record` (`ruleset` or `overrides`), `flags.version`, `outcome` (for the ruleset: `written`, `stale`, `lost`, `contended` or `unavailable`). One `flags.transition` line per `prepare`, `accept` and `store` at a replica: `method`, `outcome` (`granted`, `refused`, `too_large`), `flags.version` held, `flags.offered`, and `flags.round`, the round of the greatest ballot promised. The cached reads are `read` lines and rows of `issues.reads` like every other cached read. Each call is one `rpc.call` line (and is summed on its span as `rpc.<site>.count`, `.total_ms`, `.max_ms`), for the sites `flags`, `overrides`, `flags.replica.0` to `flags.replica.2` (a read of that replica, or its `prepare` or `accept` in a write) and `flags.store` (`node bin/bounds.ts`); for `flags` and `overrides` that is the whole read, of which a request waits at most 50 ms.

No flag telemetry carries a token, a body or free text. A salt is never logged.

## Operator API

Operator tokens only (the tokens that mint for any account). An account token gets `403 forbidden`. These endpoints are not in the README.

| | |
|---|---|
| `GET /v1/flags` | The global ruleset: `{ version, flags, registry }`. `ETag` is the version |
| `PUT /v1/flags` | Replace it. Body `{ "flags": { name: { "percentage": 0-100, "salt": optional } } }`. `If-Match` required |
| `GET /v1/accounts/{account}/flags` | One account's overrides: `{ version, flags, registry }` |
| `PUT /v1/accounts/{account}/flags` | Replace them. Body `{ "flags": { name: { "account": optional boolean, "namespaces": { name: boolean }, "issues": { "namespace/key": boolean } } } }`. `If-Match` required |

The two account endpoints take `?jurisdiction=…&location_hint=…`, with the values given when minting for that account. The same account name in another jurisdiction is another account, with its own overrides: give the jurisdiction the account's tokens carry. `location_hint` only matters the first time the account's config object is reached.

Every write is a whole-document replace, and strict: an unknown field or flag is refused by name. `If-Match` carries the version being replaced (`"3"`, `W/"3"` or `3`; `"0"` when nothing was ever written).

| Status | Code | When |
|---|---|---|
| `200` | | Read, or written. A write answers the new document and its `ETag` |
| `400` | `invalid_request` | Unknown flag or field, percentage outside 0 to 100 or with more than two decimals, a salt that is not 0 to 64 characters of `A-Z a-z 0-9 . _ -`, a name not in lower case, more than 100 issues for a flag, a document over its size cap, a missing or malformed `If-Match`, an unknown query parameter, a malformed account name |
| `403` | `forbidden` | Not an operator token |
| `409` | `conflict` | Global ruleset only: another change was written at the same time and is the one that stands, or was being written and this one gave way. Either way this change was not written. Read again |
| `412` | `precondition_failed` | `If-Match` is not the current version. Read again |
| `503` | `unavailable` | Global ruleset: fewer than two of the three replicas answered at some step. Overrides: the account's config object did not answer. On a write the outcome is unknown: send the same request again |

A write is safe to send again. If the first attempt did happen, the retry finds its own document current, one version past its `If-Match`, and is answered `200` with it instead of writing a second time.

```sh
# Read. The ETag is the version to send back.
curl -si https://$HOST/v1/flags -H "Authorization: Bearer $OPERATOR_TOKEN"
# {"version":0,"flags":{},"registry":[{"name":"hedge_entity_reads","unit":"account","default":true},{"name":"index_await_put","unit":"issue","default":true}]}

# Stop waiting for the index put on a quarter of issues.
curl -si -X PUT https://$HOST/v1/flags -H "Authorization: Bearer $OPERATOR_TOKEN" -H 'If-Match: "0"' \
  -H 'Content-Type: application/json' -d '{"flags":{"index_await_put":{"percentage":75,"salt":"a"}}}'

# Keep it on for one account whatever the percentage says, and off for one of its issues.
curl -si -X PUT "https://$HOST/v1/accounts/acme/flags?jurisdiction=eu" -H "Authorization: Bearer $OPERATOR_TOKEN" -H 'If-Match: "0"' \
  -H 'Content-Type: application/json' -d '{"flags":{"index_await_put":{"account":true,"issues":{"main/fix-login":false}}}}'

# Back to the defaults: an empty document, on the current version.
curl -si -X PUT https://$HOST/v1/flags -H "Authorization: Bearer $OPERATOR_TOKEN" -H 'If-Match: "1"' \
  -H 'Content-Type: application/json' -d '{"flags":{}}'
```

### The write protocol for the global ruleset

Which document becomes version `n + 1` is agreed by the replicas before any of them stores it: single-decree Paxos, run once per version. Until 2026-12-06 a writer simply stored to all three and the greater `change_id` won, so a write answered `200` could later lose to a concurrent one sitting on a replica it had not reached.

A writer has a **ballot** `(round, change_id)`, compared in that order; the `change_id` is fresh for every request, so no two ballots are equal. Beside the ruleset it holds, a replica keeps the state of the one agreement that is open for it, the one on the version after the one it holds: the greatest ballot it has **promised**, and the last ruleset it **accepted** with the ballot it was accepted under. A `prepare` or `accept` about any other version is refused. When the replica comes to hold that version, that state is over.

1. **Read** all three replicas, each within 300 ms. Fewer than two answers: `503`. The current ruleset is the greatest among the answers, version `n`. `If-Match` must be `n`: otherwise `412`, or the replay described above, which only stores the current ruleset again.
2. **Catch up**: `store` the current ruleset to any replica that answered with less, so that it can take part.
3. **Prepare** version `n + 1` at all three, under a ballot whose round is one more than the greatest round the replicas reported in step 1. A replica that has promised no greater ballot promises this one, and answers with what it has accepted for `n + 1`, if anything. Fewer than two promises: nothing was proposed, so the change is not written. `409` if a replica already holds `n + 1` or has promised a greater ballot, else `503`.
4. **Accept**: the document to agree on is the one accepted under the greatest ballot among those the promising replicas reported, and the writer's own only if they reported none. It is sent to all three, and a replica accepts it unless it has promised a greater ballot since. Once two accept it, it is version `n + 1`. Fewer than two: `409` if a replica already holds `n + 1`, or if all three answered and none accepted (no replica holds this change, so it is not written); otherwise `503`, outcome unknown.
5. **Store** it to all three. Two hold it: `200` if it is the document this request asked for, and `409` if it was another writer's that this one had to finish. Fewer than two: `503`; the document is version `n + 1` all the same, and a retry finds it.
6. After a `200`, the isolate that took the write holds the new ruleset at once, and the `flags` cache tag is purged, best effort.

A write is four or five rounds of calls, each bounded by 300 ms. Reads are unchanged: one `read` of each replica, and the greatest ruleset held.

**Why a version is only ever one document.** Say two replicas accepted document D for version `n + 1` under ballot b. Take any writer with a greater ballot b′ that gets as far as step 4. It holds promises from two replicas, and any two of three share one with the two that accepted D. That replica accepted D before it promised b′, because after promising b′ it would have refused b. So it reported an accepted document to the writer. The greatest ballot reported is at least b, and (by the same argument applied to every ballot between b and b′) every document accepted under a ballot from b up is D. So the writer proposes D. Every `accept` after D was agreed on therefore carries D, and no other document is ever accepted by two replicas for that version. A replica that has come to hold `n + 1` and dropped its agreement state makes no promise for `n + 1` any more, so it is never the shared replica that reports nothing.

**Why only an agreed document is ever stored.** `store` is sent from three places: step 5, after two replicas accepted the document; step 2 and the replay, which send a ruleset a replica already held; and read repair, the same. The ruleset every replica held when this protocol was introduced counts as agreed. By induction every ruleset any replica holds was agreed on, and an accepted document is never shown by `read`. With the paragraph above: all replicas that hold version `n + 1` hold the same document, and so does every reader.

**Why a `200` stands.** It is sent only after two replicas accepted the document and two hold it. Any two replicas a later read or write reaches include one of them, so every later write sees version `n + 1` and must name it in `If-Match`.

The cases considered, each also run by the tests (`test/core/flags.test.ts` explores every interleaving of two writers of one version with lost, late and repeated messages; `test/faults/flags.test.ts` runs the first, third and fourth below against the real replicas):

| Case | What happens |
|---|---|
| Two writers read the same version and both prepare | They hold the same round, so their `change_id`s order them. The lesser is refused, at `prepare` or at `accept`, by every replica the greater reached first. If no replica accepted its document it is answered `409`, not written. If one did, `503`: the greater writer either never sees that document and writes its own, or finds it and finishes it. If two did before the greater prepared there, the lesser is answered `200`, and the greater finds that document, finishes it, and is itself answered `409` |
| A writer stops after `prepare` | Its promises stay. The next writer reads that round, uses the next, and is promised. Nothing was accepted, so it writes its own document |
| A writer stops after `accept` | If two replicas accepted, the document is version `n + 1` though no read shows it yet. The next writer is promised by at least one of them, finishes that document, and is answered `409` (or `200`, if it is the same document sent again). If one replica accepted, the next writer finishes that document if that replica is among its promises, and otherwise replaces it with its own: either way one document is agreed on |
| A replica is unreachable for the whole write, and returns holding another writer's accepted document for that version | It never stored it, so no read shows it and repair never spreads it. The first `store` or read repair that reaches it gives it the agreed document, and its agreement state for that version is over. The other writer's late `accept` is refused everywhere |
| A replica is unreachable for `prepare` and back for `accept` | It promised nothing, so it accepts, which is also a promise under that ballot. The argument above only needs two acceptors |
| A replica is behind (it missed the last version) | It refuses `prepare` and `accept` for `n + 1` until step 2, a `store` or a repair brings it up; the other two are enough |
| A message is repeated, or arrives after its writer gave up | The same `prepare` or `accept` again changes nothing. A late one is refused if a greater ballot was promised or the version is held; if it is accepted, it is one acceptance under a ballot that every later writer outranks and reads |

An account's overrides are written by one object in one transaction, so that write has no such protocol: the object compares `If-Match` with the version it holds.

## Bounds

| Bound | Value | Where |
|---|---|---|
| A request's wait for a flag record | 50 ms | `LIMITS.rpc_flags_ms` |
| The read itself, behind the request | 1 s | `LIMITS.rpc_flags_fill_ms` |
| One replica read, prepare, accept or store | 300 ms in all, with one more attempt on a new stub inside it if the first failed at once with a transient error | `LIMITS.rpc_flag_replica_ms`, `REPLICA_POLICY` in `src/entry/flags.ts` |
| The overrides read behind the cache, and the operator's calls to the account object | 1 s | `LIMITS.rpc_config_source_ms` |
| Global ruleset | 256 KiB | `FLAG_LIMITS.ruleset_bytes` |
| Account overrides | 16 KiB, 100 issues per flag | `FLAG_LIMITS` |
| Isolate memory | 1 MiB ruleset, 4 MiB overrides | `src/entry/config.ts` |

## Measuring a degraded run

A replica is degraded on purpose with a fault rule ([chaos.md](chaos.md)), on a running deploy, with an end time: for example `{ "fault": { "t": "stall" }, "where": { "side": "client", "object": "FlagReplicaDO", "site": "flags.replica.1", "message_kind": "read" }, "target": { "accounts": [], "percentage": 100 }, "widened": true, ... }` makes the reads of replica 1 by the ruleset's route never answer, so each runs into its 300 ms bound, as a stalled replica would. The operator API is never faulted by a rule. (The measurements below were made with `FLAGS_STALL`, a deploy-time setting that did the same thing and that the rules replaced.)

## What is guaranteed, and what is not

**Guaranteed**

- A flag record that cannot be read never fails a request and never holds one up for more than 50 ms. The request is decided by an older copy, or by the defaults.
- Within one isolate the ruleset never goes backwards, and neither do an account's overrides.
- A ruleset write answered `200` is that version for good. Two of the three replicas accepted it before any replica stored it, at least two hold it when the answer is sent, and no other document is ever that version on any replica. It is replaced only by a later write whose `If-Match` named it.
- A version of the ruleset names one document: `ETag` (the version) tells any two documents apart.
- Replicas converge: read repair and any later write bring a lagging replica up to the greatest ruleset, and neither spreads a ruleset that was not agreed on.
- A flag decision is a pure function of the flag, the two records and the request's account, namespace and issue.

**Not guaranteed**

- **Reads can be stale.** A change is in force everywhere within `LIMITS.trust_ms` + `max-age` + `stale-while-revalidate` (30 s with the defaults; about 1 s + the cache on a busy isolate) when the cache can revalidate. The purge after a write only hurries that along, and purges are scarce (see `src/entry/config.ts`). While no replica can be read, the last cached ruleset is served for up to an hour (`stale-if-error=3600`), and an isolate's own copy for as long as the isolate lives.
- **Different isolates can decide differently for a few seconds** after a change, and a new isolate that cannot read a record decides by the defaults while an older one decides by its stale copy.
- **A flag never changes a request already in flight**: flags are decided once, at the start.
- **Writes need two of three replicas.** With two unreachable the ruleset cannot be changed; requests go on being served from what is cached.
- **A `503` on a write says nothing about whether it happened**, and neither does a write that was never answered. Its document may already be the next version, or may become it later: when the next write finds it accepted by a replica and finishes it, or when read repair spreads it from the one replica that stored it. It can only ever become the version after the one its `If-Match` named, and never once another document is that version. Send the same request again to find out: it is answered `200` if the document is that version, `412` if another is.
- **Two writes at the same time can both fail.** Each can outrank the other at a different step, and then both are answered `409` or `503` and neither is written. Nothing is retried for the operator: read again and send one of them.
- **The replicas must keep what they stored.** The agreement rests on a replica remembering its promises, as any such protocol does. Durable Object storage is the only place they are kept.
- **`X-Indexed: false` from `index_await_put` is not a failure.** The row is sent either way; the answer only stops waiting for it.

## Measured in production (2026-12-06, 07:10-07:40 UTC)

One client in one place (EWR). The isolate's in-memory copy was off (`MEMO_MS=0`) for the read sweeps, so
every request asked the cache; with it on, most requests ask nothing. Percentiles are Basin estimates.

**Operator write.** `PUT /v1/flags`: 767-818 ms (22 writes), measured with the earlier three-round protocol (read, store, read back). The agreement takes one round more and has not been measured in production. `GET /v1/flags`: about 320 ms. Stale `If-Match`: 412.

**Replicas, from the cached route's location.** Answer time, median: replica 0 (wnam hint) 81 ms, replica 1
(weur hint) 85 ms, replica 2 (apac hint) 280 ms, which also timed out at 300 ms in 4 of 64 reads.

**Read latency for the ruleset, as the gateway saw the cache** (about 830 requests a second):

| | Reads | p50 | p99 | p99.9 | p99.99 | max | Over the 50 ms bound |
|---|---|---|---|---|---|---|---|
| Waiting for all three replicas (first build) | 48,630 | 2 | | | | 341 | not counted |
| Answering on the first two (current) | 57,929 | 2 | 12 | 37 | 76 | 355 | 23 (0.04%) |

By cache status, current build: `HIT` 55,225 reads, p50 2, p99 5, p99.9 22, p99.99 43, max 51. `UPDATING`
2,702 reads, p50 5, p99 42, p99.9 80, max 83. One `MISS` at 355 ms and one `EXPIRED` at 194 ms.
The refresh behind the cache took a median of 280 ms when it waited for all three replicas and 92 ms once it
answered on two; the number of readers given the slower `UPDATING` answer roughly halved (5,212 to 2,702 per
~60,000). The replicas were read 33 times for 57,929 requests. The overrides record: `HIT` p50 2, p99 6,
p99.9 29, p99.99 48, max 50.

**Replicas stalled** (`FLAGS_STALL`, 20,000 requests a step, every request answered 200 in every step):

| Stalled | What readers saw |
|---|---|
| Replica 0 (first build) | Unchanged: `HIT` p50 2, p99 6, p99.9 23 |
| Replica 0 (current build) | `HIT` p50 2, p99 5, p99.9 21; refresh median 228 ms, since the far replica is now one of the two |
| Replicas 0 and 1 | Unchanged: `HIT` p50 2, p99 5, p99.9 18; every refresh waits the full 300 ms and uses replica 2 |
| All three | The route answers 503 after 300 ms; 19,892 of the sampled requests ran on code defaults (`flags.source=defaults`, reason `timeout`). Client latency unchanged (p50 37 ms). The replicas route was asked 1,350 times for 20,000 requests: a request does not wait again within a second of an unanswered read |

**Propagation.** `index_await_put` flipped between 0% and 100%, creates watched for 12 s after each write answered.
- 4 writers: across 16 flips and 3,300 creates, no create used the old value after the write answered.
- 80 writers (more isolates): across 6 flips and 26,000 creates, the last create using the old value came
  0.8, 2.3, 2.8, 3.9, 5.2 and 5.3 s after the write answered. Inside the stated 10 s.

**Not shown by these runs.**
- `stale-if-error` was not exercised: each step began with a deploy, and every deploy started with a cache
  `MISS`, so there was no stored copy to serve when all three replicas stalled. Whether a deploy always empties
  Workers Cache for an entrypoint was seen in every step here but not looked up.
- Every isolate in the all-stalled step was new, so none held an old copy: the `stale` source was not seen in
  production (it is covered by the fault tests).
- One location only. A reader near the apac replica would see different replica timings.

### Refresh behind the answer (2026-12-06)

300 reads of one issue at 20 a second for 15 s, default settings, before and after the change (Workers
Observability, account `internal-sweep`):

| | Requests | Waited on the cache for flags | Waited for revocations | Client p50 | p99 | max |
|---|---|---|---|---|---|---|
| Before | 310 | 3 | 3 | 32 ms | 104 ms | 105 ms |
| After | 312 | 0 | 1 (the first) | 32 ms | 46 ms | 74 ms |

Before, one request per `MEMO_MS` per isolate waited (15 s / 5 s = 3). The sample is small: the counts show
the mechanism, the client percentiles are indicative only.

### Flag records trusted for 25 s (2026-12-06)

Eight reads sent 8 s apart (an idle isolate), default settings: every request decided by its isolate's flag
copy (`flags.source: fresh` on all of them), while the revocation read, still trusted for 5 s, waited on the
cache on 7 of 19 requests. A flag change is now in force everywhere within 30 s, not 10.

### Writes by agreement (2026-12-06)

- **One write:** `200` in 1.07 to 1.10 s (5 writes), against 0.77 to 0.82 s under the old protocol: one more round.
- **Two writers at once, same `If-Match`, 3 rounds:** exactly one `200` and one `409` each time, and the
  ruleset read back is the `200` writer's.
- **Right after the deploy that added `prepare` and `accept`:** four writes answered `503` for one to two
  minutes; every replica answered with a TypeError in 68 to 89 ms, which reads as the objects still running
  the previous code. Nothing was written. Reads were unaffected.
