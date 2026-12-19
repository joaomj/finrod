#!/usr/bin/env bash
# Run the model evaluation's cases with one OpenRouter model and record the results; see docs/MODEL-EVAL.md.
#   scripts/model-eval/run.sh MODEL [--runs N] [--cases ID,ID] [--cases-file FILE] [--out DIR] [--turn-timeout SECONDS]
#   scripts/model-eval/run.sh meta/muse-ember-1.1
#   scripts/model-eval/run.sh meta/muse-ember-1.1 --out .model-eval/runs/<earlier run>    retries infra errors and timeouts
# The OpenRouter key and Imladris tokens come from the Proton Pass items the server reads, so log in to pass-cli first.
# Results go to .model-eval/runs/, which Git ignores: they hold your real memory.
set -euo pipefail
shopt -s inherit_errexit
cd "$(dirname "$0")/../.."

VAULT=minipc
# The id of the active item titled $1. A title can also match an item in the trash, which item view may pick instead.
item_id() {
  local ids
  ids=$(pass-cli item list "$VAULT" --filter-state active --output json </dev/null |
    jq -r --arg title "$1" 'first(.. | objects | select(has("id") and ([.. | strings] | index($title) != null))) | .id') ||
    { echo "Proton Pass could not list the items of $VAULT. Check that pass-cli is logged in." >&2; exit 1; }
  [[ -n $ids && $ids != null ]] || { echo "Proton Pass has no active item titled $1 in $VAULT." >&2; exit 1; }
  printf '%s' "$ids"
}
# One field of one active item. The value goes only to the environment.
field() {
  local id value
  id=$(item_id "$1") || exit 1
  value=$(pass-cli item view --vault-name "$VAULT" --item-id "$id" --field "$2" </dev/null | tr -d '\n') ||
    { echo "Proton Pass could not read the field $2 of $VAULT/$1 (item $id)." >&2; exit 1; }
  [[ -n $value ]] || { echo "Proton Pass returned nothing for the field $2 of $VAULT/$1." >&2; exit 1; }
  printf '%s' "$value"
}
OPENROUTER_API_KEY=$(field finrod-llm-key api-key)
FINROD_IMLADRIS_URL=$(field imladris-token-finrod URL)
FINROD_IMLADRIS_TOKEN=$(field imladris-token-finrod password)
FINROD_IMLADRIS_LIBRARY_TOKEN=$(field imladris-token-finrod library)
export OPENROUTER_API_KEY FINROD_IMLADRIS_URL FINROD_IMLADRIS_TOKEN FINROD_IMLADRIS_LIBRARY_TOKEN

[[ -d node_modules ]] || npm ci
npx --no-install esbuild scripts/model-eval/run.ts --bundle --platform=node --format=esm --target=node22 --packages=external \
  --loader:.md=text --log-level=warning --outfile=.model-eval/build/run.js
exec node .model-eval/build/run.js "$@"
