#!/bin/bash
# Gate, deploy with cf, smoke production. Usage: bin/ship.sh ["message"]   (FULL=1 also runs the checker)
set -euo pipefail
cd "$(dirname "$0")/.."
started=$(date +%s)
node bin/schema.ts
# Callers may only use what the objects out there already have (expand in one deploy, use in the next).
node bin/rpc-lock.ts
pnpm exec tsc --noEmit
pnpm exec oxlint --type-aware --deny-warnings
if [ "${FULL:-}" = 1 ]; then pnpm exec vitest run; else pnpm exec vitest run test/core; fi
pnpm exec vitest run --config vitest.workers.config.ts
secrets=$(mktemp)
trap 'rm -f "$secrets"' EXIT
grep -E "^(TOKEN_KEY_[A-Za-z0-9]+|MAGIC_TOKEN_HASHES)=" .env >"$secrets"
deployed=$(pnpm exec cf deploy --secrets-file "$secrets" --message "${1:-$(git log -1 --format=%s)} ($(git rev-parse --short HEAD))")
echo "$deployed" | grep -E "Version ID|Uploaded|error" || true
# The deploy is out: record its wire surface and when. Commit rpc.lock; the next deploy is checked against it.
node bin/rpc-lock.ts --write
# Two versions answer for a while after a deploy: 3 s measured at 20:56 UTC on 2026-12-05, more than 12 s at
# 22:09. A smoke run inside that window fails whenever the deploy changed the token format or an
# internal shape, because the two versions disagree. So: up to three runs, 15 s apart. A real fault fails all three.
smoked=1
for attempt in 1 2 3; do
  sleep 15
  if node --env-file=.env bin/smoke.ts | tail -4; then smoked=0; break; fi
  echo "smoke attempt $attempt failed"
done
echo "shipped in $(($(date +%s) - started))s"
exit $smoked
