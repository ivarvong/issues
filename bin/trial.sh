#!/bin/bash
# Run a tool against the trial Worker: this code under a name that is thrown away (docs/production.md).
#   DIRECT=1 bin/trial.sh bin/ship.sh "trial"        bin/trial.sh node --env-file=.env bin/smoke.ts
# What is set here wins over .env (node --env-file never replaces a variable that is set), so the trial has a name, an
# address, a dataset and rate-limit ids of its own. It shares the two streams and the secrets: its rows are of accounts
# that go when it does, and nobody is given a token of it.
set -euo pipefail
export ISSUES_WORKER=issues-prod
export ISSUES_URL="${TRIAL_URL:-https://issues-prod.ivar.workers.dev}"
export ISSUES_REQUESTS_DATASET=issues_trial_requests
export ISSUES_RATE_NAMESPACES=4214,4215,4216
exec "$@"
