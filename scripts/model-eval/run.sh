#!/usr/bin/env bash
# Run the model evaluation's cases with one OpenRouter model and record the results; see docs/MODEL-EVAL.md.
#   scripts/model-eval/run.sh MODEL [--runs N] [--cases ID,ID] [--cases-file FILE] [--out DIR] [--turn-timeout SECONDS]
#   scripts/model-eval/run.sh meta/muse-ember-1.1
#   scripts/model-eval/run.sh meta/muse-ember-1.1 --out .model-eval/runs/<earlier run>    retries infra errors and timeouts
# The OpenRouter key and Imladris tokens come from Proton Pass (secrets.pass), so log in to pass-cli first. Results go
# to .model-eval/runs/, which Git ignores: they hold your real memory.
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ -d node_modules ]] || npm ci
npx --no-install esbuild scripts/model-eval/run.ts --bundle --platform=node --format=esm --target=node22 --packages=external \
  --loader:.md=text --log-level=warning --outfile=.model-eval/build/run.js
exec pass-cli run --env-file scripts/model-eval/secrets.pass -- node .model-eval/build/run.js "$@"
