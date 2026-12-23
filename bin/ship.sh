#!/bin/bash
# Gate, then release in stages with automatic rollback (bin/release.ts), then record the wire surface.
#   bin/ship.sh ["message"]
#   FULL=1                     also runs the checker
#   SHIP_DRILL=smoke-fails     the ship drill: a version whose smoke fails, which must be rolled back (src/settings.ts)
#   DIRECT=1                   `cf deploy` straight to 100%, then smoke. For the first deploy of a new Worker, which has no
#                              version to go back to, and for a Durable Object class lifecycle change
#                              (a new, renamed or deleted class), which the platform will not take as an uploaded
#                              version, and which no rollback can cross (docs/internals.md "Deploying").
set -euo pipefail
cd "$(dirname "$0")/.."
started=$(date +%s)
# Where this deploys, and that everything it needs is its own (ops/deployment.ts).
node --env-file=.env bin/configured.ts
node bin/schema.ts
# Callers may only use what the objects out there already have (expand in one deploy, use in the next).
node bin/rpc-lock.ts
pnpm exec tsc --noEmit
pnpm exec oxlint --type-aware --deny-warnings
if [ "${FULL:-}" = 1 ]; then pnpm exec vitest run; else pnpm exec vitest run test/core; fi
# The tests are of the code as customers get it: a drill's header, or importing left on, is not theirs to trip over.
SHIP_DRILL='' IMPORT='' pnpm exec vitest run --config vitest.workers.config.ts
secrets=$(mktemp)
trap 'rm -f "$secrets"' EXIT
grep -E "^(TOKEN_KEY_[A-Za-z0-9]+|MAGIC_TOKEN_HASHES)=" .env >"$secrets"
# The two alert secrets are declared, and so uploaded, only while a channel is set (cloudflare.config.ts).
if grep -qE "^ALERT_CHANNEL=." .env; then grep -E "^(ALERT_TARGET|ANALYTICS_TOKEN)=" .env >>"$secrets"; fi
message="${1:-$(git log -1 --format=%s)} ($(git rev-parse --short HEAD))"
if [ "${DIRECT:-}" = 1 ]; then
  deployed=0
  said=$(timeout 300 node --env-file=.env bin/configured.ts pnpm exec cf deploy --secrets-file "$secrets" --message "$message" 2>&1) || deployed=$?
  if [ "$deployed" != 0 ]; then
    echo "$said" | tail -20
    echo "NOT DEPLOYED (exit $deployed)"
    exit 1
  fi
  echo "$said" | grep -E "Version ID|Uploaded" || true
  # A new Worker's address takes a while to answer. This code says X-Request-Id on every answer; nothing before it did.
  url=$(node --env-file=.env -p process.env.ISSUES_URL)
  up=0
  for _ in $(seq 60); do
    if curl -s -m 5 -o /dev/null -D - "$url/v1/tokens/self" | grep -qi "^x-request-id:"; then up=$((up + 1)); else up=0; fi
    if [ "$up" = 3 ]; then break; fi
    sleep 3
  done
  if [ "$up" != 3 ]; then echo "DEPLOYED, but $url does not answer as this code does"; exit 1; fi
  released=0
  timeout 300 node --env-file=.env bin/smoke.ts | tail -4 || released=$?
else
  released=0
  timeout 1800 node --env-file=.env bin/configured.ts node --env-file=.env bin/release.ts --message "$message" --secrets-file "$secrets" || released=$?
fi
# Promoted: the new surface is out there from now. Record it; commit rpc.lock, and the next deploy is checked against it.
if [ "$released" = 0 ]; then node bin/rpc-lock.ts --write; fi
echo "shipped in $(($(date +%s) - started))s (exit $released)"
exit "$released"
