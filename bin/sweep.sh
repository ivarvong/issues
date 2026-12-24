#!/bin/sh
# One step of a cache sweep: deploy with the given settings, read one issue REQUESTS times at CONCURRENCY,
# and leave the measurements in Workers Observability and the Basin table issues.reads, where every row
# carries the Cache-Control and memo lifetime that produced it. Then: node bin/reads.ts 30
#   CACHE_REVOCATIONS='max-age=1, stale-while-revalidate=4, stale-if-error=3600' MEMO_MS=0 bin/sweep.sh
# Settings not given fall back to the defaults in src/settings.ts. Every request reads the account's
# revocation record (and, with MEMO_MS=0, asks the cache for it every time), so that is the read measured.
# The last step of a sweep should be a plain `pnpm exec cf deploy` to put the defaults back.
# More than 300 requests needs LOAD=yes (see notebook: no big load without a decision).
set -eu
REQUESTS="${REQUESTS:-300}"
CONCURRENCY="${CONCURRENCY:-8}"
[ "$REQUESTS" -le 300 ] || [ "${LOAD:-no}" = "yes" ] || { echo "REQUESTS above 300 needs LOAD=yes"; exit 1; }
node --env-file=.env bin/configured.ts pnpm exec cf deploy >/dev/null
sleep 20 # both versions answer for a while after a deploy
REQUESTS="$REQUESTS" CONCURRENCY="$CONCURRENCY" node --env-file=.env bin/sweep.ts
