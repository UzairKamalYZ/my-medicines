#!/usr/bin/env bash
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
  docker image prune -f >/dev/null
fi
