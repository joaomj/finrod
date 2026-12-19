# Sourced by the model evaluation's scripts: reads fields of the Proton Pass items that the server uses.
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
