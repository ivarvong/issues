# Production

How this service takes the place of the Worker before it, at the same address, starting empty. Read it to the end first: step 3 deletes everything the old Worker stored, and nothing brings that back.

**Why the old one has to go.** What an object is called is made of permanent IDs now ([spec.md](../spec.md), "Durable Object names"), and the old Worker, `issues`, holds every object under another name. This code deployed over it would find none of them, and would leave them stored and out of reach. So the name is used again only once that Worker is deleted. [`bin/configured.ts`](../bin/configured.ts), the first gate of `bin/ship.sh`, asks Cloudflare every time: a Worker's Durable Object classes say which of the two is behind the name, and any answer it cannot be sure of is a refusal. `cloudflare.config.ts` refuses a `cf deploy` typed by hand.

The order keeps a working service at every point but one: this code is proven under a throwaway name first, and the address answers nothing only between steps 3 and 4.

| | Name | Address |
|---|---|---|
| Old | `issues` | `https://issues.ivar.workers.dev` |
| Trial | `issues-prod` | `https://issues-prod.ivar.workers.dev` |
| New | `issues` | `https://issues.ivar.workers.dev` |

## What is never shared with the old Worker

These outlive a Worker, so the old one's are refused for good ([`ops/deployment.ts`](../ops/deployment.ts)).

| | Old | New | Trial ([`bin/trial.sh`](../bin/trial.sh)) |
|---|---|---|---|
| Pipelines streams, with their sinks and tables | `issues_events`, `issues_reads` | `issues_live_events`, `issues_live_reads` | the new one's |
| R2 bucket of the events | `issues-events` | `issues-live-events` | the new one's |
| Analytics Engine dataset | `issues_requests` | `issues_live_requests` | `issues_trial_requests` |
| Rate-limit namespace ids | 4201, 4202, 4203 | 4211, 4212, 4213 | 4214, 4215, 4216 |
| Secrets | `TOKEN_KEY_k1`, `MAGIC_TOKEN_HASHES` | both new: with the old signing key, whoever holds it could sign tokens for the new service | the new one's |

What goes with a Worker when it is deleted, and comes back with the first deploy: its Durable Objects, versions, cron and `workers.dev` address. Its cache cannot leak into the new one: entries are kept per Worker version ([cache keys](https://developers.cloudflare.com/workers/cache/cache-keys/)). Its logs do stay, under the same service name, for seven days: until then `bin/q.ts` and `bin/cost.ts` count both.

## 1. Set it up

On a machine where `cf` is logged in (`pnpm exec cf auth whoami`):

1. Move the old `.env` aside (`mv .env .env.old`; git ignores it), then `cp .env.example .env` and put the Cloudflare account's ID in it.
2. `node bin/new-secrets.ts` fills in the signing key and the operator's token, and prints neither.
3. `bin/provision.sh` makes the bucket, its catalog, the two streams, their sinks and pipelines, and writes the streams' ids into `.env`. It needs an R2 token that can write the catalog, in the file `BASIN_TOKEN_FILE` names.
4. `bin/trial.sh node --env-file=.env bin/configured.ts` must say `deploying to "issues-prod"`. The same without `bin/trial.sh` must say `NOT DEPLOYABLE`, because the old Worker is still there.

Alerts can wait (each change is a deploy). `ALERT_CHANNEL=webhook` posts `{"text": "..."}` to `ALERT_TARGET`, which Slack and Google Chat take as it is; `pagerduty` opens and closes incidents, with the routing key as `ALERT_TARGET`. Either also needs `ANALYTICS_TOKEN`: a Cloudflare API token that can do one thing, Account Analytics: Read. What is said, and when: [internals.md](internals.md#alerts). The alerts run inside this Worker, so they cannot say that it is not running: have something outside ask `GET /v1/tokens/self` with no token, which answers `401`.

## 2. Prove it under the throwaway name

```sh
DIRECT=1 bin/trial.sh bin/ship.sh "trial: first deploy"               # every gate, the deploy, the smoke
bin/trial.sh bin/ship.sh "trial: staged release"                      # nothing changed: the first real run of the stages and the gate
SHIP_DRILL=smoke-fails bin/trial.sh bin/ship.sh "trial: drill"        # must be rolled back by itself, and exit 2
bin/trial.sh node --env-file=.env bin/smoke.ts                        # still well after that
```

`DIRECT=1` because a staged release needs a version to compare with and go back to, and a new Worker has none.

**All four must end as said, or nothing below happens:** exit 0, exit 0, exit 2 with `ROLLED BACK`, exit 0 with no failed call. A failure here costs nothing: the old Worker is still answering. Find the cause, fix it, and start this step again.

With a channel set, page yourself too: make a throwaway account, arm a `widened` fault rule for its ID that fails its reads for ten minutes ([chaos.md](chaos.md)), and send it a few dozen requests. The page must arrive within about ten minutes, and say later that it is over.

## 3. Delete the old Worker

```sh
node --env-file=.env bin/retire.ts             # says what it would delete
node --env-file=.env bin/retire.ts --delete
```

**For good**, with every issue, account and token in it. Not `cf workers delete issues`: from step 4 on that name is production. [`bin/retire.ts`](../bin/retire.ts) deletes it only while the Worker behind it is the old one, and only when the trial has just passed its smoke. It leaves everything else: the old bucket `issues-events` keeps one row per write since 2026-12-05.

Anything worth keeping is exported before this ([export.md](export.md)), and there is a way to bring an account over whole (the appendix).

## 4. Deploy it under its own name

```sh
DIRECT=1 bin/ship.sh "first deploy"
bin/ship.sh "staged release"
```

The gates take a few minutes, and the address answers nothing until the deploy. If the first deploy fails there is nothing to go back to: the trial Worker is the same code and still answers at its own address, and the deploy is run again.

Commit `rpc.lock` if `bin/ship.sh` changed it. Every later release is `bin/ship.sh`, staged, with the gate and automatic rollback.

## 5. Clear up, and open it

1. `pnpm exec cf workers delete issues-prod`: the trial, with its Durable Objects.
2. Create the accounts and mint their tokens with the operator's token (`POST /v1/accounts`, `POST /v1/tokens`; [README](../README.md#tokens)). Every token of the old Worker answers `401`.
3. Announce it on [issue #35](https://github.com/ivarvong/issues/issues/35): the API changed, and what was stored is gone.
4. Watch it: `node --env-file=.env bin/q.ts`.

## Going back

| When | How |
|---|---|
| Before step 3 | Nothing to do: the old Worker never stopped. Delete the trial |
| After step 3 | Not possible. A bad release goes back to the version before it by itself, and keeps the data |

## What an operator can do

All of these take the operator token (`MAGIC_TOKEN`) and answer `403` to an account's.

| Endpoint | |
|---|---|
| `POST /v1/accounts` | Create an account |
| `POST /v1/tokens` | Mint for an account, by `account_id` |
| `POST /v1/accounts/{account_id}/import` | One step of an import, only with `IMPORT=on` |
| `GET /v1/accounts/{account_id}/namespaces/{namespace}/audit` | Compare one page of one index shard with its issues; `bin/audit.ts` does all of them |
| `GET`, `PUT /v1/flags` and `/v1/accounts/{account_id}/flags` | [flags.md](flags.md) |
| `GET`, `PUT`, `DELETE /v1/faults` | [chaos.md](chaos.md) |

## Not yet run against Cloudflare

Everything here ran on one machine, in the local runtime, and the tools that call `cf` against a stand-in for Cloudflare's API. Step 2 is where each of these is first seen for real: the staged release and its gate, the alerts' query of Analytics Engine and their delivery, the rate limits, the Cache under these names, and namespaces with a jurisdiction, which the local runtime does not have. Step 3 deletes a Worker with hundreds of thousands of Durable Objects, most of them from load tests, which has not been done here either.

## Appendix: moving an account whole

Not part of the launch above, which starts empty. This is for a move between two deployments that run side by side, such as from the old Worker to this code under another name. The steps' numbers are the appendix's own.

### A. Rehearse

Rehearse it with nothing frozen: step B's first export, then step C with `--rehearsal` in place of `--after=after.ndjson` and a throwaway `--name`. It says how long the move takes, and must end in `IDENTICAL`. What a full run, freeze included, on one machine gave, the old code to the new, 1,000 issues, with an import killed half way and run again:

| Step | Took |
|---|---|
| Export, 5 namespaces, 1,000 issues, 1,144 comments, 22 requests | 5 s |
| Freeze; a write sent after it was refused | 0.4 s |
| The wait, then the second export | 60 s, 4 s |
| Import, killed after 5 s and run again, 1,765 requests | 5 s, 23 s |
| The same import a third time: nothing to do | 0.4 s |
| Compare: `IDENTICAL`, every field | 5 s |
| Thaw; the old Worker took a write again | 0.5 s |

An import is one request per namespace step, issue and page of comments, 8 at a time (`--at-once`). In production each is a round trip to the objects' region instead of a call inside one machine: at 100 ms each and 8 at a time, 10,000 issues with a page of comments each are about 4 minutes. Measure it in the rehearsal and use that.

### B. Freeze and export

One account at a time. `ISSUES_TOKEN` is a token of the old account with `read` and `admin` on scope `*`, and it must outlast the move.

```sh
OLD=https://issues.ivar.workers.dev
node bin/export.ts --base=$OLD --out=before.ndjson
node bin/move.ts freeze --base=$OLD --before=before.ndjson     # archives every active namespace
sleep 60                                                       # until every location knows it, and every index has every row
node bin/export.ts --base=$OLD --out=after.ndjson
```

`freeze` prints where the account lives, such as `--jurisdiction=us`. It is part of the address of everything the account holds and a promise about where its data stays, so the import takes it from you and assumes nothing.

From here to step D the account's writes are refused with `409 archived`. Its reads go on. That is the outage: about a minute plus the export, the import and the comparison.

Two exports because each knows something the other does not. The freeze itself changes every namespace's `archived`, revision and dates, so those come from the first; the issues and comments come from the second, after the last write. If anything but the freeze happened between them (a namespace made, renamed or changed), the next step says so and does nothing: thaw, and start again.

### C. Import and compare

The import answers only while a deploy allows it, and only to an operator token:

```sh
IMPORT=on bin/ship.sh "importing on"
node --env-file=.env bin/move.ts import  --base=$NEW --before=before.ndjson --after=after.ndjson --name=<account's name> --jurisdiction=<as printed>
node --env-file=.env bin/move.ts compare --base=$NEW --before=before.ndjson --after=after.ndjson --account=<the ID it printed> --jurisdiction=<the same> --moved=moved.ndjson
```

- **Import** may be run again as often as needed: it goes on where it stopped. A namespace takes no normal write until its import is finished, and takes no import once it is finished or was made any other way.
- **Compare** exports the new account and compares every field of every item. Go on only at `IDENTICAL`. If issues are missing, their index rows may still be on the way: wait a minute and compare again into another `--moved`. If it stays different, nothing is lost: thaw, and import later under another account name. An account cannot be deleted, but one nobody has a token for costs only its storage.
- **What comes over:** every issue and comment with its dates, revision, author, comment numbers and edit marks, and every namespace with its creator, dates, revision, location and whether it was archived.

**What does not come over**, and cannot:

| | What it means |
|---|---|
| Tokens and revocations | Every caller needs a new token. An old one is not valid at the new address |
| `Idempotency-Key`s | A write sent to the old Worker and retried at the new one with the same key is a new write. Let callers finish or give up before the freeze |
| Which comment numbers were removed from the end of an issue | If the last comment of an issue had been removed, its number may be used again |
| Lists' `ETag`s and page cursors | A client starts its list again |
| Feature-flag overrides | Set them again ([flags.md](flags.md)) |
| Write events | The old Worker's stay in its bucket. The new event table starts with one row for each imported issue |

### D. Switch the callers

1. `bin/ship.sh "importing off"`: importing is off in every deploy that does not say `IMPORT=on`.
2. Mint the new account's tokens with the operator token (`POST /v1/tokens` with its `account_id`, and its `jurisdiction` if it has one), hand them out, and point the callers at the new address.
3. Keep the old namespaces archived. A caller that was missed gets `409 archived`, not a write that would be lost.
4. Watch it: `node --env-file=.env bin/q.ts` for the invariants, the budget and the burn rate.

### Going back from a move

| When | How | What it costs |
|---|---|---|
| Before a caller writes to the new Worker | `node bin/move.ts thaw --base=$OLD --before=before.ndjson`, and leave the callers where they are | Nothing. The old namespaces' own revision and `updated_at` have moved, and nothing else |
| **After the first write at the new address** | Thaw, and put what was written since back by hand: `GET /v1/export` of the new account shows it | Every write since the switch is lost at the old address until someone re-enters it. There is no import into the old Worker |

So decide at step D, with `IDENTICAL` on the screen and before the first token goes out. After the switch, a bug is fixed forward, or rolled back with a release: `bin/ship.sh` goes back to the version before by itself, and that keeps the data.
