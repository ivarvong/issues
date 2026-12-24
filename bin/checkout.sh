#!/usr/bin/env bash
# The full checkout (bin/checkout.ts) against this code served locally, with imports on, so that every answer of
# every endpoint can be asked for. Nothing of Cloudflare's is used, and .env is neither read nor copied.
#   bin/checkout.sh                     the working tree as it is
#   bin/checkout.sh production main     each of these branches (or tags, or commits), one after another
# The local server and its data (.cloudflare/state) live in a temporary folder, removed at the end. PORT (default 8799) is where it listens, and
# PORT + 1000 is its debugger: runs with different ports can go side by side.
# Exit status: 0 when every one passed.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
port=${PORT:-8799}
if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then echo "something already listens on port $port: set PORT to another"; exit 2; fi

work=$(mktemp -d)
server=""
stop() {
  if [ -n "$server" ]; then
    # `cf dev` starts the server as a child of its own: end the whole group.
    kill -TERM -- "-$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
    server=""
  fi
}
trap 'stop; rm -rf "$work"' EXIT

checkout() {
  local name=$1 at=$2
  shift 2
  ln -s "$root/node_modules" "$at/node_modules"
  if [ ! -f "$at/src/entry/route.ts" ] || ! grep -q "^export const table" "$at/src/entry/route.ts" || [ ! -f "$at/bin/checkout.ts" ]; then
    echo "$name: FAILED: it has no bin/checkout.ts (branch from production, or merge it)"
    return 1
  fi
  # Made for this run alone: these guard nothing.
  local token key hash
  token=$(openssl rand -hex 32)
  key=$(openssl rand 32 | openssl base64 -A | tr '+/' '-_' | tr -d '=')
  hash=$(printf %s "$token" | openssl dgst -sha256 | awk '{print $NF}')
  set -m
  (cd "$at" && exec env ISSUES_WORKER=issues-checkout ISSUES_URL="http://localhost:$port" IMPORT=on TOKEN_KEY_k1="$key" MAGIC_TOKEN_HASHES="$hash" MAGIC_TOKEN="$token" \
    ./node_modules/.bin/cf dev --port "$port" --inspector-port "$((port + 1000))") >"$at/server.log" 2>&1 &
  server=$!
  set +m
  local up=no
  for _ in $(seq 60); do
    if curl -s -o /dev/null "http://localhost:$port/v1/tokens/self"; then up=yes; break; fi
    kill -0 "$server" 2>/dev/null || break
    sleep 1
  done
  if [ "$up" = no ]; then echo "$name: FAILED: the local server did not start"; tail -20 "$at/server.log"; stop; return 1; fi
  local status=0
  (cd "$at" && MAGIC_TOKEN="$token" node bin/checkout.ts --base "http://localhost:$port") || status=$?
  stop
  return "$status"
}

failed=0
if [ $# -eq 0 ]; then
  mkdir "$work/tree"
  # What git knows and what is new, less what it ignores (.env among them).
  git ls-files -z --cached --others --exclude-standard | tar --null -T - -cf - | tar -xf - -C "$work/tree"
  checkout "the working tree" "$work/tree" || failed=1
fi
for branch in "$@"; do
  echo "== $branch"
  at="$work/$(printf %s "$branch" | tr -c 'A-Za-z0-9._-' '-')"
  mkdir "$at"
  git archive "$branch" | tar -xf - -C "$at"
  checkout "$branch" "$at" || failed=1
done
exit "$failed"
