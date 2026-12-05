#!/usr/bin/env bash
# One-time setup on len-srv. Run: sudo bash deploy/setup.sh
set -euo pipefail
APP_DIR=/opt/my-medicines
REPO=${REPO:-https://github.com/UzairKamalYZ/my-medicines.git}

if ! command -v docker >/dev/null; then
  echo "Installing Docker..."
  apt-get update && apt-get install -y docker.io docker-compose-v2
  systemctl enable --now docker
fi

if [ ! -d "$APP_DIR/.git" ]; then
  git clone "$REPO" "$APP_DIR"
fi
git config --global --add safe.directory "$APP_DIR"
chmod +x "$APP_DIR/deploy/auto-deploy.sh"

cp "$APP_DIR/deploy/medicines-deploy.service" /etc/systemd/system/
cp "$APP_DIR/deploy/medicines-deploy.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now medicines-deploy.timer

"$APP_DIR/deploy/auto-deploy.sh" --force
echo "Done. App running on http://localhost:8052"
