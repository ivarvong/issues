#!/bin/bash
# Gate, deploy with cf, smoke production. Usage: bin/ship.sh ["message"]   (FULL=1 also runs the checker)
set -euo pipefail
cd "$(dirname "$0")/.."
started=$(date +%s)
node bin/schema.ts
npx tsc --noEmit
npx oxlint --type-aware --deny-warnings
if [ "${FULL:-}" = 1 ]; then npx vitest run; else npx vitest run test/core; fi
npx vitest run --config vitest.workers.config.ts
secrets=$(mktemp)
trap 'rm -f "$secrets"' EXIT
grep -E "^(TOKEN_KEY_[A-Za-z0-9]+|MAGIC_TOKEN_HASHES)=" .env >"$secrets"
npx cf deploy --secrets-file "$secrets" --message "${1:-$(git log -1 --format=%s)} ($(git rev-parse --short HEAD))" | grep -E "Version ID|Uploaded|error" || true
# Two versions answer for a few seconds after a deploy (measured 3 s on 2026-12-05). A smoke run inside that
# window fails whenever the deploy changed the token format: one version cannot read the other's tokens.
sleep 10
node --env-file=.env bin/smoke.ts | tail -4
echo "shipped in $(($(date +%s) - started))s"
