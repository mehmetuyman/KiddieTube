#!/usr/bin/env bash
# Deploy Kiddie Tube on the home server. Runs as root (from the PC:
# `ssh home-ops 'sudo /opt/kiddietube/deploy/deploy.sh [git-ref]'`):
#   /opt/kiddietube/deploy/deploy.sh            # deploy origin/master
#   /opt/kiddietube/deploy/deploy.sh <git-ref>   # a tag, commit or origin/<branch>
#
# Steps: fetch -> checkout -> npm ci -> API tests -> build web into a new
# folder -> back up + migrate DB -> drop dev dependencies -> swap web build ->
# restart API -> health check. If anything fails, the previous commit and web
# build are restored.
#
# Who does what [security review T1, T3]:
# - The code belongs to `kiddietube-build`, a system user nothing runs as.
#   git, npm and the build run as that user, so package install scripts never
#   run as root, and neither `ubuntu` (which runs other apps) nor the service
#   user can change the code.
# - .env is root:root 600. Only root reads it: for the pre-deploy dump here,
#   and systemd for the service and for the migration (systemd-run below).
# - After the build only production dependencies stay installed.
set -euo pipefail

APP=/opt/kiddietube
SERVICE=kiddietube
BUILD_USER=kiddietube-build
BUILD_HOME=/var/lib/kiddietube-build
HEALTH=http://127.0.0.1:3007/api/v1/health
REF="${1:-origin/master}"
LOG=/var/log/kiddietube-deploy.log

[ "$(id -u)" -eq 0 ] || { echo "Run as root: sudo $0 ${1:-}" >&2; exit 1; }
log() { echo "[$(date '+%F %T')] $*" | tee -a "$LOG"; }
as_build() { runuser -u "$BUILD_USER" -- env HOME="$BUILD_HOME" PATH="$PATH" "$@"; }
cd "$APP"

if [ -n "$(as_build git status --porcelain --untracked-files=no)" ]; then
  log "Refusing to deploy: uncommitted changes in $APP"
  exit 1
fi

as_build git fetch --quiet --tags origin

# Run the deploy steps of the version being deployed, from a copy: checkout
# rewrites this file, and bash would go on reading the new file at the old
# offset (the first fix to the pre-deploy dump never ran because of that).
if [ -z "${KT_DEPLOY_COPY:-}" ]; then
  copy=$(mktemp /tmp/kiddietube-deploy.XXXXXX)
  as_build git show "$REF:deploy/deploy.sh" > "$copy"
  KT_DEPLOY_COPY=1 exec bash "$copy" "$REF"
fi
rm -f "$0" # the copy; bash keeps it open

PREV=$(as_build git rev-parse HEAD)
log "=== Deploy $REF (current $PREV) ==="
as_build git checkout --quiet --detach "$REF"
NEW=$(as_build git rev-parse HEAD)
log "Checked out $NEW"

rollback() {
  log "!!! Deploy failed - rolling back to $PREV"
  as_build git checkout --quiet --detach "$PREV"
  as_build npm ci --no-audit --no-fund >/dev/null
  as_build npm prune --omit=dev --no-audit --no-fund >/dev/null
  as_build git checkout -- package-lock.json
  if [ -d apps/web/dist.prev ]; then as_build rm -rf apps/web/dist && as_build mv apps/web/dist.prev apps/web/dist; fi
  systemctl restart "$SERVICE" || true
  log "Rolled back to $PREV"
  exit 1
}
trap rollback ERR

as_build npm ci --no-audit --no-fund
log "Dependencies installed"

as_build npm test -w @kiddietube/api
log "API tests passed"

# Build into a fresh folder; the live build keeps serving until the swap.
as_build rm -rf apps/web/dist.next
(cd apps/web && as_build env VITE_SERVER_MODE=true BASE_PATH=/ npx vite build --outDir dist.next)
log "Web app built"

# .env is NOT sourced by bash: values such as `Kiddie Tube <noreply@...>` are
# fine for systemd and Node but are shell syntax [review K3]. Read only the
# one value the shell needs (not exported, so the build user never sees it).
DATABASE_URL=$(grep -E '^DATABASE_URL=' "$APP/.env" | tail -n 1 | cut -d= -f2- | sed -E 's/^"(.*)"$/\1/' || true)
[ -n "$DATABASE_URL" ] || { log "DATABASE_URL missing in $APP/.env"; false; }
# Migrations only go forward: keep a restorable copy from just before them
# (deploy/README.md "Restore" says how to use it).
install -d -m 700 /var/backups/kiddietube
# Row-level security is FORCE'd, so it applies to this (owner) role too and
# a plain pg_dump refuses those tables. System mode is what the policies
# allow for maintenance (as withSystem() does), so the dump has every family.
PGOPTIONS="-c app.system=on" pg_dump --enable-row-security -Fc "$DATABASE_URL" \
  > "/var/backups/kiddietube/pre-deploy-$(date +%Y%m%d-%H%M%S).dump"
ls -1t /var/backups/kiddietube/pre-deploy-*.dump | tail -n +6 | xargs -r rm -f
log "Pre-deploy database backup taken"
# Migrate as the service user with the service's environment, read by systemd
# (like the service itself), instead of handing .env to anyone else.
systemd-run --quiet --wait --pipe --collect --uid=kiddietube --gid=kiddietube \
  -p EnvironmentFile="$APP/.env" -p Environment=NODE_ENV=production \
  -p WorkingDirectory="$APP/apps/api" -p PrivateTmp=yes -p NoNewPrivileges=yes \
  /usr/bin/node --import tsx src/db/migrate.ts
log "Database migrated"

# Build and test tools (vite, vitest, eslint, drizzle-kit, ...) leave the server
as_build npm prune --omit=dev --no-audit --no-fund
as_build git checkout -- package-lock.json # prune rewrites it; keep the tree clean for the next deploy
log "Dev dependencies removed"

as_build rm -rf apps/web/dist.prev
[ -d apps/web/dist ] && as_build mv apps/web/dist apps/web/dist.prev
as_build mv apps/web/dist.next apps/web/dist
log "Web build swapped in"

systemctl restart "$SERVICE"
for i in $(seq 1 20); do
  if curl -fsS -m 2 "$HEALTH" >/dev/null; then
    trap - ERR
    log "=== Deployed $NEW (healthy after ${i}s) ==="
    exit 0
  fi
  sleep 1
done
log "Health check failed"
false
