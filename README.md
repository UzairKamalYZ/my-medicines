# My Medicines

Scan medicine boxes, keep an overview of your medicines, and see every expiry date.

- Scan the 2D DataMatrix on the box: expiry, batch and product number are filled in automatically
- Overview sorted by expiry: **Expired** (red), **≤ 60 days** (orange), **OK** (green)
- Zero dependencies: Node.js built-ins only, data stored in a JSON file (Docker volume)

## Run locally

```bash
node server.js          # http://localhost:3000
```

## Deploy on len-srv

It runs in Docker, published on `127.0.0.1:8052`, as the `my-medicines` systemd user service
from `~/apps/my-medicines` (like sysdash and my-stats). The service runs `deployment/deploy.sh`,
which redeploys every new commit on `main`: build, replace the container, check
`/api/health`, and roll back if the new version doesn't come up. So **merging to `main` is
how code reaches the server.**

Cloudflare Tunnel publishes it as `med.kamtechsolutions.eu` (Public Hostname → `HTTP` ·
`localhost:8052`), protected by Cloudflare Access (your email only).

Install, the one-time move from the old root timer, logs and settings:
[deployment/README.md](deployment/README.md).

```bash
systemctl --user status my-medicines         # is it running
journalctl --user -u my-medicines -f         # deploy log
docker logs my-medicines                     # app logs
curl http://localhost:8052/api/health
```

## Backup

```bash
docker cp my-medicines:/data/medicines.json ./medicines-backup.json
```
