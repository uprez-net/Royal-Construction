#!/usr/bin/env bash
# After a release of the owner-calls service is in place on the Hermes server:
# install the royal-owner-calls skill into the royal-construction profile (the
# only profile this touches), and give the skill's script the API token.
#
# Run by .github/hermes-server/deploy.sh with SERVICE_ROOT and SHARED_DIR set.
# Hermes picks the skill up in its next session; the gateway is not restarted.

set -euo pipefail

: "${SERVICE_ROOT:?}" "${SHARED_DIR:?}"
PROFILE="$HOME/.hermes/profiles/royal-construction"
SKILL_DIR="$PROFILE/skills/royal-owner-calls"
RELEASE_SKILL="$SERVICE_ROOT/current/skill/royal-owner-calls"

if [ ! -d "$PROFILE" ]; then
  echo "::warning::No royal-construction Hermes profile at $PROFILE; skill not installed."
  exit 0
fi

mkdir -p "$SKILL_DIR"
# The MCP-era skill is kept once, beside the new one, before it is replaced.
if [ -f "$SKILL_DIR/SKILL.md" ] && [ ! -f "$SKILL_DIR/SKILL.md.bak-pre-owner-calls-service" ] \
  && ! grep -q "owner-calls service" "$SKILL_DIR/SKILL.md"; then
  cp -p "$SKILL_DIR/SKILL.md" "$SKILL_DIR/SKILL.md.bak-pre-owner-calls-service"
fi
install -m 644 "$RELEASE_SKILL/SKILL.md" "$SKILL_DIR/SKILL.md"
mkdir -p "$SKILL_DIR/scripts"
install -m 755 "$RELEASE_SKILL/scripts/owner_calls.py" "$SKILL_DIR/scripts/owner_calls.py"
echo "[deploy] royal-owner-calls skill installed in the royal-construction profile"

# The token the skill sends, alone in its own file, so the script never reads
# the service's whole .env.
if [ -f "$SHARED_DIR/.env" ]; then
  token="$(sed -n 's/^OWNER_CALLS_API_TOKEN=//p' "$SHARED_DIR/.env" | tail -n 1 | tr -d '"'"'"'\r')"
  if [ -n "$token" ]; then
    umask 077
    printf '%s\n' "$token" > "$SHARED_DIR/api-token.next"
    mv -f "$SHARED_DIR/api-token.next" "$SHARED_DIR/api-token"
  fi
fi
