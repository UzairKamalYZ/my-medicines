#!/usr/bin/env bash
#
# One-time move from the old setup (root timer, /opt/my-medicines) to the user service
# (~/apps/my-medicines, deployment/deploy.sh). Run as your own user, not with sudo:
#
#   bash deployment/migrate-from-root-timer.sh
#
# It asks for your sudo password. Safe to run again. The data volume is not touched.
set -euo pipefail
[ "$(id -u)" -ne 0 ] || { echo "Run this as your own user, not root/sudo."; exit 1; }

APP_DIR="$HOME/apps/my-medicines"
REPO="${REPO:-https://github.com/UzairKamalYZ/my-medicines.git}"
step() { printf '\n==> %s\n' "$*"; }

step "Backing up the data"
backup="$HOME/medicines-backup-$(date +%F-%H%M%S).json"
if sudo docker cp my-medicines:/data/medicines.json "$backup" 2>/dev/null; then
    sudo chown "$(id -u):$(id -g)" "$backup"
    echo "saved $backup"
else
    echo "no running my-medicines container with data — nothing to back up"
fi

step "Stopping the old root timer"
if [ -e /etc/systemd/system/medicines-deploy.timer ] || [ -e /etc/systemd/system/medicines-deploy.service ]; then
    sudo systemctl disable --now medicines-deploy.timer 2>/dev/null || true
    sudo systemctl stop medicines-deploy.service 2>/dev/null || true
    sudo rm -f /etc/systemd/system/medicines-deploy.timer /etc/systemd/system/medicines-deploy.service
    sudo systemctl daemon-reload
    echo "removed medicines-deploy.timer and .service"
else
    echo "already gone"
fi

step "Giving $(id -un) access to Docker"
if id -nG | tr ' ' '\n' | grep -qx docker; then
    echo "already in the docker group"
else
    sudo usermod -aG docker "$(id -un)"
    echo "added to the docker group"
fi

step "Cloning to $APP_DIR"
if [ -d "$APP_DIR/.git" ]; then
    git -C "$APP_DIR" pull --ff-only
else
    mkdir -p "$(dirname "$APP_DIR")"
    git clone "$REPO" "$APP_DIR"
fi

step "Installing the user service"
mkdir -p "$HOME/.config/systemd/user"
cp "$APP_DIR/deployment/my-medicines.service" "$HOME/.config/systemd/user/"
sudo loginctl enable-linger "$(id -un)"
systemctl --user daemon-reload
systemctl --user enable my-medicines

# The user's systemd manager only gets a new group when it restarts.
if systemd-run --user --wait --quiet --collect docker info >/dev/null 2>&1; then
    systemctl --user restart my-medicines
    step "Done"
    echo "Follow it with: journalctl --user -u my-medicines -f"
    echo "When it says 'running …', the old folder can go: sudo rm -rf /opt/my-medicines"
else
    step "Almost done"
    echo "Your user services can't use the new docker group until they restart. Run ONE of:"
    echo "  sudo reboot"
    echo "  sudo systemctl restart user@$(id -u).service   # restarts your user services (sysdash, my-stats too)"
    echo "my-medicines then starts by itself. The site stays up meanwhile (the container keeps running)."
    echo "Then check: journalctl --user -u my-medicines -f, and remove /opt/my-medicines."
fi
