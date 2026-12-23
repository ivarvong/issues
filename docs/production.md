# Production

How this service gets its own Worker, how data comes over from the Worker before it, and how to go back. Read it to the end before starting: step 6 is where going back stops being free.

**Why a new Worker.** What an object is called is made of permanent IDs now ([spec.md](../spec.md), "Durable Object names"), and the Worker `issues` holds every object under another name. This code deployed there would find none of them. So it goes to a Worker of its own, `cloudflare.config.ts` refuses the name `issues`, and the old Worker is left as it is: it is the way back.

## What is separate

A Worker that shares one of these reads the other's events, spends the other's error budget or counts against the other's allowances. [`ops/deployment.ts`](../ops/deployment.ts) holds what belongs to the old Worker, and [`bin/configured.ts`](../bin/configured.ts), the first gate of `bin/ship.sh`, refuses to deploy with any of it.

| | Old | New | Made by |
|---|---|---|---|
| Worker, and with it all six Durable Object classes and their data | `issues` | `ISSUES_WORKER`, default `issues-prod` | the first deploy |
| Address | `issues.ivar.workers.dev` | `ISSUES_URL` | you: attach the hostname to the Worker, or use its `workers.dev` address |
| Pipelines streams, with their sinks and tables | two ids | `ISSUES_READS_STREAM`, `ISSUES_EVENTS_STREAM` | you, once |
| R2 bucket the events end up in | `issues-events` | `ISSUES_EVENTS_BUCKET` | with the pipelines |
| Analytics Engine dataset | `issues_requests` | `ISSUES_REQUESTS_DATASET` | the first point written |
| Rate-limit namespace ids | 4201, 4202, 4203 | `ISSUES_RATE_NAMESPACES`, default 4211, 4212, 4213 | nothing to make |
| Secrets | `TOKEN_KEY_k1`, `MAGIC_TOKEN_HASHES` | both new: with the old signing key, whoever holds it could sign tokens for the new service | you, once |
| Cron, `*/5 * * * *` | the canary | the canary and the alerts | the deploy |

The Cache is not in the list: its keys are a Worker's own.

## 1. Set it up

1. **Pipelines.** Two streams with a Worker binding and no HTTP endpoint, each with a sink and a pipeline that copies it: events with [`ops/basin/events.schema.json`](../ops/basin/events.schema.json), into the table `issues.events`, and reads with [`ops/basin/reads.schema.json`](../ops/basin/reads.schema.json), into `issues.reads`. `wrangler basin pipelines setup` asks for all of it and prints the stream ids ([guide](https://developers.cloudflare.com/basin-pipelines/getting-started/)). The events schema has two columns the old one lacks, `account_id` and `namespace_id`, so the old stream could not be used even if sharing were wanted.
2. **Settings.** Copy [`.env.example`](../.env.example) to `.env` and fill it in. Three fresh secrets, to put in place of the empty lines (this prints them, so run it where nobody is looking):
   ```sh
   node -e 'const c=require("node:crypto");const m=c.randomBytes(32).toString("base64url");console.log("TOKEN_KEY_k1="+c.randomBytes(32).toString("base64url")+"\nMAGIC_TOKEN="+m+"\nMAGIC_TOKEN_HASHES="+c.createHash("sha256").update(m).digest("hex"))'
   ```
3. **Alerts**, now or later (each is a deploy). `ALERT_CHANNEL=webhook` posts `{"text": "..."}` to `ALERT_TARGET`, which Slack and Google Chat take as it is; `pagerduty` opens and closes incidents, with the routing key as `ALERT_TARGET`. Either also needs `ANALYTICS_TOKEN`: a Cloudflare API token that can do one thing, Account Analytics: Read. What is said, and when: [internals.md](internals.md#alerts).
4. **An uptime check from outside**, on `GET /v1/tokens/self` with no token, which answers `401`. The alerts run inside this Worker, so they cannot say that it is not running.
5. **Check:** `node --env-file=.env bin/configured.ts` names everything that is missing or not the service's own.

## 2. Deploy it

```sh
DIRECT=1 bin/ship.sh "first deploy"
```

`DIRECT=1` because a staged release needs a version to compare with and go back to, and there is none yet. It runs every gate, deploys, and runs `bin/smoke.ts`, which must end with no failures. Every later release is `bin/ship.sh`: staged, with the gate and automatic rollback. **Make that second release before any customer arrives**, with nothing changed: it is the first real run of the gate.

Then break it on purpose, while nobody uses it:

- `SHIP_DRILL=smoke-fails bin/ship.sh "drill"` must roll back by itself.
- With a channel set, page yourself: make a throwaway account, arm a `widened` fault rule for its ID that fails its reads for ten minutes ([chaos.md](chaos.md)), and send it a few dozen requests. The page must arrive within about ten minutes, and say later that it is over. `bin/chaos.ts` cannot do this: its account is internal, and internal accounts page nobody.

If there is nothing to move, go to "Open it".

## 3. Rehearse the move

Is there anything worth moving? The old Worker cannot list its accounts. Its Analytics Engine dataset names every account it has answered since 2026-12-07 (`SELECT blob6, sum(_sample_interval), max(timestamp) FROM issues_requests WHERE blob4 = 'false' GROUP BY blob6`), and the event table every account that ever wrote.

An export with each account's token (step 4, first command) says what is in it, and changes nothing. **If that is nothing worth keeping, launch empty**: go to "Open it", and leave the old Worker up for as long as anyone wants to read it.

Otherwise rehearse it, with nothing frozen: step 4's first export, then step 5 with `--rehearsal` in place of `--after=after.ndjson` and a throwaway `--name`. It says how long the move takes, and must end in `IDENTICAL`. What a full run, freeze included, on one machine gave, the old code to the new, 1,000 issues, with an import killed half way and run again:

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

## 4. Freeze and export

One account at a time. `ISSUES_TOKEN` is a token of the old account with `read` and `admin` on scope `*`, and it must outlast the move.

```sh
OLD=https://issues.ivar.workers.dev
node bin/export.ts --base=$OLD --out=before.ndjson
node bin/move.ts freeze --base=$OLD --before=before.ndjson     # archives every active namespace
sleep 60                                                       # until every location knows it, and every index has every row
node bin/export.ts --base=$OLD --out=after.ndjson
```

`freeze` prints where the account lives, such as `--jurisdiction=us`. It is part of the address of everything the account holds and a promise about where its data stays, so the import takes it from you and assumes nothing.

From here to step 6 the account's writes are refused with `409 archived`. Its reads go on. That is the outage: about a minute plus the export, the import and the comparison.

Two exports because each knows something the other does not. The freeze itself changes every namespace's `archived`, revision and dates, so those come from the first; the issues and comments come from the second, after the last write. If anything but the freeze happened between them (a namespace made, renamed or changed), the next step says so and does nothing: thaw, and start again.

## 5. Import and compare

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

## 6. Open it

1. `bin/ship.sh "importing off"`: importing is off in every deploy that does not say `IMPORT=on`.
2. Mint the new account's tokens with the operator token (`POST /v1/tokens` with its `account_id`, and its `jurisdiction` if it has one), hand them out, and point the callers at the new address.
3. Keep the old namespaces archived. A caller that was missed gets `409 archived`, not a write that would be lost.
4. Watch it: `node --env-file=.env bin/q.ts` for the invariants, the budget and the burn rate.

## Going back

| When | How | What it costs |
|---|---|---|
| Before a caller writes to the new Worker | `node bin/move.ts thaw --base=$OLD --before=before.ndjson`, and leave the callers where they are | Nothing. The old namespaces' own revision and `updated_at` have moved, and nothing else |
| **After the first write at the new address** | Thaw, and put what was written since back by hand: `GET /v1/export` of the new account shows it | Every write since the switch is lost at the old address until someone re-enters it. There is no import into the old Worker |

So decide at step 6, with `IDENTICAL` on the screen and before the first token goes out. After the switch, a bug is fixed forward, or rolled back with a release: `bin/ship.sh` goes back to the version before by itself, and that keeps the data.

Leave the old Worker deployed until nobody asks for it. Deleting it deletes its objects for good, and is the one step here that nothing brings back.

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

Everything here ran on one machine, in the local runtime. These need the real thing, and step 2 is where each is first seen: the staged release and its gate against `cf`, the alerts' query of Analytics Engine and their delivery, the rate limits, the Cache's behaviour under these names, and namespaces with a jurisdiction, which the local runtime does not have.
