#!/usr/bin/env bash
# Check the flagged memory claims of the model evaluation against Imladris with read-only SQL; see docs/MODEL-EVAL.md.
#   scripts/model-eval/query.sh OUTPUT_FILE
# The Imladris token comes from the Proton Pass item the server reads, so log in to pass-cli first.
set -euo pipefail
shopt -s inherit_errexit
cd "$(dirname "$0")/../.."
source scripts/model-eval/secrets.sh
FINROD_IMLADRIS_URL=$(field imladris-token-finrod URL)
FINROD_IMLADRIS_TOKEN=$(field imladris-token-finrod password)
export FINROD_IMLADRIS_URL FINROD_IMLADRIS_TOKEN
exec node scripts/model-eval/query.ts "$@"
