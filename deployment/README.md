# Deployment

`deploy.sh` runs my-medicines in Docker and keeps it on the latest `main`, the same way
sysdash's and my-stats' `deployment/deploy.sh` do for those apps. It needs `git`, `curl`
and Docker with the compose plugin.

It starts the container (`docker compose up`, published on `127.0.0.1:8052`), then every
minute it:

1. starts the container again if it is not running;
2. asks GitHub whether `main` has moved. If it has, it fast-forwards the checkout, builds
   the new image, replaces the container and waits for `/api/health` to answer.

If the image doesn't build, the checkout is rolled back; the running container was never
touched. If the new container doesn't answer `/api/health` within `DEPLOY_HEALTH_TIMEOUT`
seconds, the checkout is rolled back and the previous image is started again. Either way,
that commit is skipped until `main` moves again.

The script only updates the checkout while it is on `main` with no uncommitted changes to
tracked files; otherwise it logs why and waits. It never touches local changes. Don't develop
in the deployment clone.

## Where it listens

`127.0.0.1:8052`: only reachable on the server itself. Cloudflare Tunnel publishes it as
`med.kamtechsolutions.eu` (tunnel → Public Hostname → `HTTP` · `localhost:8052`); protect that
hostname with Cloudflare Access (your email only), since it is health data.

The data (`/data/medicines.json`) lives in the Docker volume `my-medicines_medicines-data`.
Deploys replace the container, never the volume.

## Moving from the old root timer (once)

The first version deployed with a root systemd timer (`medicines-deploy.timer`) from
`/opt/my-medicines`. To move to this setup, on the server:

```bash
git clone https://github.com/UzairKamalYZ/my-medicines.git ~/apps/my-medicines
bash ~/apps/my-medicines/deployment/migrate-from-root-timer.sh
```

It backs the data up to `~/medicines-backup-<date>.json`, removes the root timer, adds you to
the `docker` group, installs and starts the user service, and tells you if your user services
need a restart (or a reboot) to pick up the new group. The site keeps running throughout. When
`journalctl --user -u my-medicines` shows `running …`, remove the old folder:
`sudo rm -rf /opt/my-medicines`.

Being in the `docker` group is the same as having root on the server, as it is for any
Docker user.

## Install on a fresh server

```bash
sudo usermod -aG docker "$USER"          # then log out and in again
git clone https://github.com/UzairKamalYZ/my-medicines.git ~/apps/my-medicines
mkdir -p ~/.config/systemd/user
cp ~/apps/my-medicines/deployment/my-medicines.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now my-medicines
sudo loginctl enable-linger "$USER"      # once per machine; start at boot without logging in
```

| To | Run |
|---|---|
| See whether it is running | `systemctl --user status my-medicines` |
| Follow the deploy log | `journalctl --user -u my-medicines -f` |
| App output | `docker logs my-medicines` |
| Restart (e.g. after changing the unit's environment) | `systemctl --user restart my-medicines` |
| Stop the app | `systemctl --user stop my-medicines` |

Or run it in the foreground: `./deployment/deploy.sh` (Ctrl-C stops it and the container).

## What the log looks like

```
2026-12-05 14:02:11 [deploy] running b08f318 on 127.0.0.1:8052; checking origin/main every 60s
2026-12-05 14:05:12 [deploy] new commit on main: 4c1e9a2 Show batch number in the list
2026-12-05 14:05:20 [deploy] deploying 4c1e9a2
2026-12-05 14:05:22 [deploy] deployed 4c1e9a2
2026-12-05 14:05:22 [deploy] running 4c1e9a2 on 127.0.0.1:8052; checking origin/main every 60s
```

## Logs

| Where | What is in it |
|---|---|
| `journalctl --user -u my-medicines` | The deploy log: starts, new commits, deploys, rollbacks |
| `docker logs my-medicines` | The app's output — look here when a version doesn't answer `/api/health` |
| `deployment/.logs/build.log` | The last image build — look here when a commit was not deployed |

## Settings

Environment variables, all optional (in the unit: `Environment=DEPLOY_POLL_SECONDS=30`).

| Variable | Default | Meaning |
|---|---|---|
| `MEDICINES_PORT` | `8052` | Port on `127.0.0.1` the container is published on (the tunnel must match) |
| `DEPLOY_BRANCH` | `main` | Branch to follow |
| `DEPLOY_REMOTE` | `origin` | Git remote to fetch from |
| `DEPLOY_POLL_SECONDS` | `60` | How often to check GitHub and the container |
| `DEPLOY_HEALTH_TIMEOUT` | `30` | Seconds a new version gets to answer `/api/health` |
| `DEPLOY_STOP_TIMEOUT` | `20` | Seconds the container gets to shut down when the service stops |
| `DEPLOY_DOCKER_WAIT` | `120` | Seconds to wait for the Docker daemon at start (boot) |

## Good to know

- **Only merges to `main` are deployed.**
- **A deploy replaces the container**, so the app is unavailable for a second or two.
- **Changes to the unit file are not picked up automatically**: after a commit changes
  `deployment/my-medicines.service`, copy it again and run
  `systemctl --user daemon-reload && systemctl --user restart my-medicines`.
- Old images are cleaned up after each deploy, but only this app's (`label=app=my-medicines`).
