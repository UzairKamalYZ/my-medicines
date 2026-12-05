#!/usr/bin/env bash
# LEGACY: the old root timer (medicines-deploy.timer) runs this until the server is moved
# to the user service in deployment/ (deployment/migrate-from-root-timer.sh). Kept only so
# the running setup keeps deploying until then; this folder is removed afterwards.
#
# Pulls main and rebuilds the container only when there are new commits.
set -euo pipefail
cd "$(dirname "$0")/.."

git fetch --quiet origin main
LOCAL=$(git rev-parse HEAD)
REMOTE=$(git rev-parse origin/main)

if [ "$LOCAL" != "$REMOTE" ] || [ "${1:-}" = "--force" ]; then
  echo "$(date '+%F %T') deploying $REMOTE"
  git reset --hard origin/main
  docker compose up -d --build --remove-orphans
  docker image prune -f --filter label=app=my-medicines >/dev/null
fi
