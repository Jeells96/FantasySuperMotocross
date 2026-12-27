#!/usr/bin/env bash
# Deploy the Fantasy SMX push worker with the Cloudflare API (no wrangler needed).
#   CF_API_TOKEN=... ./worker/deploy.sh                # code update (keeps secrets)
#   CF_API_TOKEN=... VAPID_PRIVATE_JWK='{"kty":"EC",...}' ./worker/deploy.sh   # first deploy / key rotation
# The token needs: Workers Scripts Edit + Workers KV Storage Edit.
set -euo pipefail
cd "$(dirname "$0")/.."
ACCOUNT_ID="c5d1f3dd6445b4aec35bbbc341bbc0d1"
SCRIPT="fantasy-smx-push"
KV_ID="c6fe1ca6d95b40a8a1191f07d1860329"
VAPID_PUBLIC_KEY="BCS-NAOjbx_Pf2fDQ3qZfjq4ddm3pM18PHp7lDt6D-ys2kMK1npI8pTzM3ecctfJI8wHv-itFuo5XXr8CS__6o8"
API="https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/workers/scripts/$SCRIPT"
AUTH=(); [ -n "${CF_API_TOKEN:-}" ] && AUTH=(-H "Authorization: Bearer $CF_API_TOKEN")

TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
# Bundle: rules engine + alert logic + league bot + worker in one module
{ cat league-core.js; echo; cat notify-core.js; echo; cat worker/engine.js; echo; grep -v '^import "' worker/worker.js; } > "$TMP/worker.js"

BINDINGS='[{"type":"kv_namespace","name":"SUBS","namespace_id":"'"$KV_ID"'"},{"type":"plain_text","name":"VAPID_PUBLIC_KEY","text":"'"$VAPID_PUBLIC_KEY"'"}'
if [ -n "${VAPID_PRIVATE_JWK:-}" ]; then
  ESC=$(printf '%s' "$VAPID_PRIVATE_JWK" | sed 's/"/\\"/g')
  BINDINGS="$BINDINGS"',{"type":"secret_text","name":"VAPID_PRIVATE_JWK","text":"'"$ESC"'"}'
fi
BINDINGS="$BINDINGS]"
cat > "$TMP/metadata.json" <<JSON
{"main_module":"worker.js","compatibility_date":"2026-11-01","bindings":$BINDINGS,"keep_bindings":["secret_text"]}
JSON

echo "→ uploading $SCRIPT"
curl -sS --fail-with-body -X PUT "$API" "${AUTH[@]}" \
  -F "metadata=@$TMP/metadata.json;type=application/json" \
  -F "worker.js=@$TMP/worker.js;type=application/javascript+module" | head -c 400; echo
echo "→ cron: hourly + every 10 min on race weekends (UTC Sat/Sun)"
curl -sS --fail-with-body -X PUT "$API/schedules" "${AUTH[@]}" -H "Content-Type: application/json" \
  -d '[{"cron":"0 * * * *"},{"cron":"*/10 * * * SAT,SUN"}]' | head -c 300; echo
echo "→ enabling workers.dev URL"
curl -sS --fail-with-body -X POST "$API/subdomain" "${AUTH[@]}" -H "Content-Type: application/json" \
  -d '{"enabled":true,"previews_enabled":false}' | head -c 300; echo
