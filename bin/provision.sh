#!/bin/bash
# Make what a deployment needs before its first deploy, once: the bucket with its catalog, and two streams, each with a
# sink and a pipeline that copies it (docs/production.md). Writes the two streams' ids into .env.
#   bin/provision.sh          BASIN_TOKEN_FILE: a file with an R2 token that can write the catalog (as bin/basin.ts)
# Not to be run twice: a name that is taken stops it. What it had made by then stays, and `cf pipelines` lists it.
set -euo pipefail
cd "$(dirname "$0")/.."
from() { node --env-file=.env -p "process.env.$1"; }
CLOUDFLARE_ACCOUNT_ID=$(from CLOUDFLARE_ACCOUNT_ID)
export CLOUDFLARE_ACCOUNT_ID
bucket=$(from ISSUES_EVENTS_BUCKET)
token=$(tr -d '[:space:]' <"${BASIN_TOKEN_FILE:-$HOME/.config/ephem/r2-admin-token}")
cf() { pnpm exec cf "$@"; }

cf r2 buckets create --name "$bucket" >/dev/null
cf basin-catalog enable "$bucket" >/dev/null
for table in events reads; do
  name="$(echo "${bucket%-events}" | tr - _)_$table" # issues-live-events: issues_live_events, issues_live_reads
  id=$(cf pipelines streams create --name "$name" --format-type json --worker-binding-enabled --http-enabled=false --http-authentication=false \
    --schema-fields "@ops/basin/$table.schema.json" | node -e 'let s="";process.stdin.on("data",(d)=>{s+=d}).on("end",()=>console.log(JSON.parse(s).id))')
  cf pipelines sinks create --name "${name}_sink" --type basin_catalog --format-type parquet --format-compression zstd \
    --sink-config-account-id "$CLOUDFLARE_ACCOUNT_ID" --sink-config-bucket "$bucket" --sink-config-namespace issues --sink-config-table-name "$table" \
    --sink-config-rolling-policy-interval-seconds 30 --sink-config-token "$token" >/dev/null
  cf pipelines create --name "${name}_pipeline" --sql "INSERT INTO ${name}_sink SELECT * FROM $name" >/dev/null
  setting="ISSUES_$(echo "$table" | tr '[:lower:]' '[:upper:]')_STREAM"
  NAME="$setting" ID="$id" node -e 'const fs=require("fs");const {NAME,ID}=process.env;fs.writeFileSync(".env",fs.readFileSync(".env","utf8").replace(new RegExp(`^${NAME}=.*$`,"m"),`${NAME}=${ID}`))'
  echo "$setting is stream $name"
done
