#!/usr/bin/env bash
# Fetch what OpenRouter charged for each recorded request, and which provider served it; see docs/MODEL-EVAL.md.
#   scripts/model-eval/costs.sh RUN_DIR [RUN_DIR ...]
# Writes costs.jsonl into each run folder. Running it again fetches only the requests still missing.
# The OpenRouter key comes from the Proton Pass item the server reads, so log in to pass-cli first.
set -euo pipefail
shopt -s inherit_errexit
cd "$(dirname "$0")/../.."
source scripts/model-eval/secrets.sh

OPENROUTER_API_KEY=$(field finrod-llm-key api-key)
export OPENROUTER_API_KEY
exec node scripts/model-eval/costs.ts "$@"
