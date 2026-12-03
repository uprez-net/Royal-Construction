#!/usr/bin/env bash
# Install one service release on the Hermes server, from CI only.
#
#   deploy.sh <release.tgz> <sha> [service.env]
#
# The release tarball holds the built service (dist/, package.json, the
# lockfile, ...) and its deploy/ folder:
#
#   deploy/deploy.conf      SERVICE, PORT, HEALTH_PATH, DOMAIN_VAR, KEEP_DIRS
#   deploy/service.unit     the systemd user unit (@@ROOT@@, @@NODE@@, @@PORT@@,
#                           @@SHA@@ filled in)
#   deploy/site.caddy       the Caddy site (@@DOMAIN@@, @@PORT@@ filled in)
#   deploy/post-install.sh  optional, run after the release is in place
#
# Layout, all under the deploy user's home, no Docker:
#
#   ~/services/runtime/node-v<version>-linux-<arch>/   pinned Node, verified
#   ~/services/<service>/releases/<sha>-<time>/        one per deploy, 3 kept
#   ~/services/<service>/current -> releases/<sha>-<time>
#   ~/services/<service>/shared/.env                   from CI (the GitHub environment)
#   ~/services/<service>/shared/<dir>                  state that outlives a release
#
# The workflow builds service.env from the hermes-server environment's secrets
# and variables; it replaces shared/.env (mode 600) on every deploy, so the
# GitHub environment is the one place a setting is changed. Without one, and
# with no shared/.env yet, the release is installed but not started. Once
# started, the new release must answer its health check or the previous
# release and the previous shared/.env are put back and the deploy fails.
#
# Every server file this changes outside ~/services (the Caddyfile) is backed
# up first, next to itself.

set -euo pipefail

TARBALL="${1:?release tarball}"
SHA="${2:?release sha}"
ENV_FILE="${3:-}"

NODE_VERSION="22.23.5"
declare -A NODE_SHA256=(
  [x64]="cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8"
  [arm64]="2babb9eb5264860d540849f4b064a6fbdebcdc323657d9d382ce23d313fd5e09"
)

log() { printf '[deploy] %s\n' "$*"; }
warn() { printf '::warning::%s\n' "$*"; }

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

case "$(uname -m)" in
  x86_64) ARCH=x64 ;;
  aarch64 | arm64) ARCH=arm64 ;;
  *) echo "unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac

SERVICES="$HOME/services"
RUNTIME="$SERVICES/runtime"
NODE_DIR="$RUNTIME/node-v$NODE_VERSION-linux-$ARCH"
NODE="$NODE_DIR/bin/node"

# ── Node ────────────────────────────────────────────────────────────────
if [ ! -x "$NODE" ]; then
  log "installing Node $NODE_VERSION ($ARCH)"
  mkdir -p "$RUNTIME"
  archive="$RUNTIME/node-v$NODE_VERSION-linux-$ARCH.tar.xz"
  curl -fsSL --retry 3 -o "$archive" \
    "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$ARCH.tar.xz"
  echo "${NODE_SHA256[$ARCH]}  $archive" | sha256sum -c - >/dev/null
  tar -xJf "$archive" -C "$RUNTIME"
  rm -f "$archive"
fi
export PATH="$NODE_DIR/bin:$PATH"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
export COREPACK_HOME="$RUNTIME/corepack"

# ── Unpack ──────────────────────────────────────────────────────────────
staging="$(mktemp -d)"
trap 'rm -rf "$staging"' EXIT
tar -xzf "$TARBALL" -C "$staging"
# shellcheck source=/dev/null
source "$staging/deploy/deploy.conf"
: "${SERVICE:?deploy.conf sets SERVICE}" "${PORT:?deploy.conf sets PORT}"
HEALTH_PATH="${HEALTH_PATH:-/healthz}"

ROOT="$SERVICES/$SERVICE"
# A forced re-run of the same commit gets a new folder, never the live one.
RELEASE="$ROOT/releases/$SHA-$(date -u +%Y%m%d%H%M%S)"
SHARED="$ROOT/shared"
UNIT="$SERVICE.service"
mkdir -p "$ROOT/releases" "$SHARED"
chmod 700 "$SHARED"
for dir in ${KEEP_DIRS:-}; do mkdir -p "$SHARED/$dir"; done

# ── Settings ────────────────────────────────────────────────────────────
# Installed before anything reads them (the Caddy host, post-install). The
# previous file is kept until the new release is healthy, for the rollback.
rm -f "$SHARED/.env.previous"
if [ -n "$ENV_FILE" ]; then
  [ -s "$ENV_FILE" ] || { echo "::error::$ENV_FILE is empty" >&2; exit 1; }
  if [ -f "$SHARED/.env" ]; then
    install -m 600 "$SHARED/.env" "$SHARED/.env.previous"
  fi
  install -m 600 "$ENV_FILE" "$SHARED/.env"
  log "settings installed from CI"
fi

log "$SERVICE @ ${SHA:0:12}"
mv "$staging" "$RELEASE"
trap - EXIT

cd "$RELEASE"
corepack pnpm install --prod --frozen-lockfile --reporter=append-only
for dir in ${KEEP_DIRS:-}; do ln -sfn "$SHARED/$dir" "$RELEASE/$dir"; done

# The service reads one value from shared/.env (never printed).
env_value() {
  [ -f "$SHARED/.env" ] || return 0
  sed -n "s/^$1=//p" "$SHARED/.env" | tail -n 1 | tr -d '"'"'"'\r'
}

# ── systemd (user) ──────────────────────────────────────────────────────
mkdir -p "$HOME/.config/systemd/user"
sed -e "s#@@ROOT@@#$ROOT#g" -e "s#@@NODE@@#$NODE#g" -e "s#@@PORT@@#$PORT#g" \
  -e "s#@@SHA@@#$SHA#g" deploy/service.unit > "$HOME/.config/systemd/user/$UNIT"
systemctl --user daemon-reload
systemctl --user enable "$UNIT" >/dev/null

# ── Caddy ───────────────────────────────────────────────────────────────
domain=""
if [ -n "${DOMAIN_VAR:-}" ]; then
  domain="$(env_value "$DOMAIN_VAR" | sed -e 's#^[a-z]*://##' -e 's#/.*$##')"
fi
if [ -f deploy/site.caddy ] && [ -n "$domain" ] && ! sudo -n true 2>/dev/null; then
  warn "$SERVICE: no passwordless sudo, so the Caddy site for $domain was not written. Allow the deploy user: mkdir/install/cp/tee/cmp/grep/rm under /etc/caddy, caddy validate, systemctl reload caddy."
elif [ -f deploy/site.caddy ] && [ -n "$domain" ] &&
  sudo grep -Eq "^[[:space:]]*(https?://)?${domain//./\.}(:[0-9]+)?[[:space:]]*[{,]" /etc/caddy/Caddyfile; then
  # Caddy refuses one host defined twice, and the main Caddyfile's sites are
  # not ours to change (the bare sslip.io name is Hermes's API server).
  warn "$SERVICE: $domain is already a site in /etc/caddy/Caddyfile. Give $DOMAIN_VAR its own host (e.g. a subdomain of it) and redeploy."
  exit 1
elif [ -f deploy/site.caddy ] && [ -n "$domain" ]; then
  site="/etc/caddy/sites/$SERVICE.caddy"
  rendered="$(mktemp)"
  sed -e "s#@@DOMAIN@@#$domain#g" -e "s#@@PORT@@#$PORT#g" deploy/site.caddy > "$rendered"
  if ! sudo cmp -s "$rendered" "$site" 2>/dev/null; then
    log "Caddy site for $domain"
    sudo mkdir -p /etc/caddy/sites
    if ! sudo grep -q '^import /etc/caddy/sites/\*.caddy' /etc/caddy/Caddyfile; then
      sudo cp -p /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak-$(date -u +%Y%m%dT%H%M%SZ)"
      printf '\nimport /etc/caddy/sites/*.caddy\n' | sudo tee -a /etc/caddy/Caddyfile >/dev/null
    fi
    previous="$(mktemp)"
    sudo cp -p "$site" "$previous" 2>/dev/null || : > "$previous"
    sudo install -m 644 "$rendered" "$site"
    if sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then
      sudo systemctl reload caddy
    else
      warn "Caddy refused the $SERVICE site; the previous one is kept."
      if [ -s "$previous" ]; then sudo install -m 644 "$previous" "$site"; else sudo rm -f "$site"; fi
      exit 1
    fi
    rm -f "$previous"
  fi
  rm -f "$rendered"
elif [ -f deploy/site.caddy ]; then
  warn "$SERVICE: $DOMAIN_VAR is not set in $SHARED/.env, so no Caddy site yet."
fi

# ── Switch, start, check ────────────────────────────────────────────────
previous_release="$(readlink "$ROOT/current" 2>/dev/null || true)"
ln -sfn "$RELEASE" "$ROOT/current.next"
mv -T "$ROOT/current.next" "$ROOT/current"

if [ -f deploy/post-install.sh ]; then
  SERVICE_ROOT="$ROOT" SHARED_DIR="$SHARED" bash deploy/post-install.sh
fi

if [ ! -f "$SHARED/.env" ]; then
  warn "$SERVICE is installed but not started: no settings yet. Set the service's secrets and variables in the hermes-server GitHub environment (see .env.example in the service) and run the deploy again."
  exit 0
fi
chmod 600 "$SHARED/.env"

log "restarting $UNIT"
systemctl --user restart "$UNIT"

healthy=false
for _ in $(seq 1 30); do
  sleep 2
  if curl -fsS -o /dev/null --max-time 5 "http://127.0.0.1:$PORT$HEALTH_PATH"; then
    healthy=true
    break
  fi
done

if [ "$healthy" != true ]; then
  echo "::error::$SERVICE did not pass its health check; recent log:"
  journalctl --user -u "$UNIT" -n 40 --no-pager || true
  if [ -n "$previous_release" ] && [ -d "$previous_release" ]; then
    log "rolling back to $(basename "$previous_release")"
    ln -sfn "$previous_release" "$ROOT/current.next"
    mv -T "$ROOT/current.next" "$ROOT/current"
    if [ -f "$SHARED/.env.previous" ]; then
      mv -f "$SHARED/.env.previous" "$SHARED/.env"
    fi
    # What post-install derived from the settings (Hermes's API token file)
    # goes back with them.
    if [ -f "$previous_release/deploy/post-install.sh" ]; then
      (cd "$previous_release" && SERVICE_ROOT="$ROOT" SHARED_DIR="$SHARED" bash deploy/post-install.sh) || true
    fi
    systemctl --user restart "$UNIT"
  fi
  exit 1
fi
log "$SERVICE is healthy"
rm -f "$SHARED/.env.previous"

# ── Prune: keep the three newest releases, and whatever is current ──────
current="$(readlink "$ROOT/current")"
ls -1dt "$ROOT"/releases/* 2>/dev/null | tail -n +4 | while read -r old; do
  [ "$old" = "$current" ] || rm -rf "$old"
done
