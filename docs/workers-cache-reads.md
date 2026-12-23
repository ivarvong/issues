# Reading one Durable Object through Workers Cache: measurements

Measured on 2026-12-05 and 2026-12-06 against the Worker before this one (`issues.ivar.workers.dev`). The raw log is
`notebook/2026-12-05-build-log.md`; this page is the citable summary.

**The claim.** A Durable Object read through Workers Cache is loaded by how often its cache entry expires,
not by how often it is read. At about 600 reads a second, the object answered 0.1 to 1 read a second, and
callers waited 1 to 2 ms at the median.

**The limit on the claim.** Freshness has to come from `max-age`. Purge is limited to 5 calls a minute and
takes seconds to act once the entry is read a few hundred times a second, so it cannot keep a frequently
written record fresh.

## What was measured

- **The record.** An account's revocation list, held in one `AccountDO` and served by the `ConfigEntry`
  entrypoint with a `Cache-Control` header. Every authenticated request reads it.
- **The read.** The gateway fetches the record through Workers Cache. Each fetch is timed where the caller
  waits (layer `cache`, with its `cf-cache-status`) and again where the entrypoint runs (layer `origin`).
  "Object reads" below are the `origin` count.
- **The load.** One client in one place (EWR) reading one issue; every read asks the cache for the same
  record. The gateway's own 5-second in-memory copy was turned off (`MEMO_MS=0`), so every request reaches
  the cache.
- **The writes.** Every 5 to 11 seconds a token is minted and revoked, which changes the record.
- **Where the numbers live.** Basin table `issues.reads` (one row per read: `ts, layer, read, cache, status,
  took_ms, jurisdiction, policy, memo_ms`) and the `read` log line in Workers Observability. Percentiles
  below are from Basin (`approx_percentile_cont`, a t-digest estimate); Workers Observability has no p99.99.

## Result 1: object reads follow the clock, not the read rate

About 100,000 reads per setting at about 610 reads a second (163 s per step). Latency is the caller's wait
on the cache, in ms.

| Cache-Control | Reads | p50 | p99 | p99.9 | p99.99 | max | Object reads |
|---|---|---|---|---|---|---|---|
| `max-age=5` | 101,577 | 1 | 4 | 38 | 47 | 173 | 37 |
| `max-age=2, stale-while-revalidate=3` | 101,595 | 2 | 7 | 20 | 45 | 185 | 85 |
| `max-age=1, stale-while-revalidate=9` | 101,575 | 1 | 18 | 41 | 114 | 380 | 168 |
| `max-age=60, stale-while-revalidate=60`, purged on write | 102,492 | 1 | 4 | 6 | 40 | 169 | 22 |

- **Object reads are one per `max-age`:** 163 s divided by 5, 2 and 1 gives 33, 82 and 163, against 37, 85
  and 168 measured. With the 60-second lifetime the 22 reads are about one per write, since each purge
  forces one.
- **The tail tracks how often the entry expires.** The longest lifetime has the best p99.9 (6 ms against
  20 to 41).
- **No read failed.** 400,000 reads, all `200`.

## Result 2: what each cache status costs the caller

From the first three rows above (ms).

| `cf-cache-status` | Meaning | p50 | p99 | max |
|---|---|---|---|---|
| `HIT` | answered from the cache | 1–2 | 4–6 | 48–180 |
| `UPDATING` | stale answer, refresh runs behind it | 7–9 | 24–57 | 34–140 |
| `EXPIRED` | no stale window, this reader waits for the object | 40 | | 135 |
| `MISS` | nothing stored | | | 95–380 |

- **`stale-while-revalidate` did not improve the tail.** Without it, only about one reader per expiry waited
  (33 `EXPIRED` for 37 refreshes); the cache already answers the other concurrent readers. With it, 16 to 27
  readers per refresh got the slower `UPDATING` answer.
- **What it does buy:** one refresh took 3,446 ms at the object and no reader waited for it.

## Result 3: `max-age=0` collapses concurrent identical reads

Lists are served with `max-age=0`: nothing is reused, but identical requests in flight share one answer.

- 4,596 lists, sent in 228 bursts of 20 at once, caused 274 fan-outs: about 1.2 per burst.
- Statuses: `REVALIDATED` 4,322 (p50 30 ms, p99 80), `EXPIRED` 255, `MISS` 19.

## Result 4: purge and invalidate

On a write, the record's cache tag is purged (`ctx.cache.purge`) or invalidated (`CACHE_FORGET` setting).
Measured as the time from the revoke answering until the revoked token is first refused, at
`max-age=60, stale-while-revalidate=60`.

| Reads per second | Mode | Samples | In force after | Never within 30 s |
|---|---|---|---|---|
| about 20 | purge | 21 | 61–167 ms | 0 |
| about 64 | purge | 29 | 42–290 ms | 0 |
| about 154 | purge | 66 | 38–285 ms | 2 |
| about 697 | purge | 16 | 747–7,806 ms | 0 |
| about 721 | invalidate | 15 | 842–6,899 ms | 0 |

- **Purge delay depends on the read rate.** Under 300 ms up to 154 reads a second; 0.7 to 7.8 s at about
  700. The threshold is somewhere between. Invalidate behaves the same.
- **During the delay the cache keeps answering `HIT`.** In the 610 reads-a-second sweep, the object was not
  read for 0.2 to 10.8 s after a purge that reported success, and no reader recorded a `MISS`. The mechanism
  is not known.
- **Purge is rate limited.** Workers Cache always gets the free-tier limit: 5 purge calls a minute with a
  burst of 25 (Cloudflare docs, `workers/cache/purge` and `cache/how-to/purge-cache`). A refused call
  answers `success: false` with error code 1134 in under 10 ms. The docs do not name 1134; reading it as the
  rate limit is an inference from the timing.
- **A refused purge means the change waits out the full lifetime.** At 60 / 60 the revoked token still
  worked after 30 s every time a purge was refused (3 of 43 calls in one probe).
- **With a short lifetime the purge hardly matters:** at `max-age=2, stale-while-revalidate=3` a revocation
  was in force in about 0.85 to 1.07 s (27 samples).

## What to take from it

- **A read-heavy, write-heavy record can sit on one object.** Its load is one read per `max-age` per cache
  location, whatever the read rate and whatever the write rate. Choose `max-age` as the staleness you can
  accept; that is the whole freshness guarantee.
- **Use purge only to hurry rare changes,** fewer than 5 a minute, and never as the guarantee.
- **Prefer a longer `max-age` over `stale-while-revalidate` for tail latency;** add the stale window to
  protect readers from a slow refresh, and `stale-if-error` to survive an outage of the object.
- **For data that must not be reused but is read in bursts,** `max-age=0` still collapses concurrent
  identical requests.

This service's defaults (`src/settings.ts`): revocation and namespace records
`max-age=2, stale-while-revalidate=3, stale-if-error=3600`, purged on revoke and archive; lists of a narrow
index `max-age=0, stale-if-error=60`. Issue writes never touch the cache.

## Limits of this evidence

- One client, one place, one cache key, a few minutes per step. Other locations each hold their own entry,
  so object reads scale with the number of locations reading, not measured here.
- Percentiles are estimates; times are whole milliseconds.
- The purge delay threshold and its cause are not established. `stale-if-error` was configured but never
  exercised.
- The object itself was not pushed: about 610 reads a second straight to one `IssueDO` for 8 minutes showed
  no error, and the client was the limit.

## Reproduce

```
CACHE_REVOCATIONS='max-age=60, stale-while-revalidate=60, stale-if-error=86400' MEMO_MS=0 \
  LOAD=yes REQUESTS=100000 CONCURRENCY=32 bin/sweep.sh     # deploys with the setting, then loads
node bin/reads.ts 30                                        # percentiles by setting, layer and cache status
pnpm exec cf deploy                                               # put the defaults back
```
