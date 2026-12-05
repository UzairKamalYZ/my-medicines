# My Medicines

Scan medicine boxes, keep an overview of your medicines, and see every expiry date.

- Scan the 2D DataMatrix on the box: expiry, batch and product number are filled in automatically
- Overview sorted by expiry: **Expired** (red), **≤ 60 days** (orange), **OK** (green)
- Zero dependencies: Node.js built-ins only, data stored in a JSON file (Docker volume)

## Run locally

```bash
node server.js          # http://localhost:3000
```

## Deploy on len-srv (one time)

**Step 1:** SSH into the server and run setup:
```bash
ssh uk@192.168.1.200
git clone https://github.com/UzairKamalYZ/my-medicines.git /tmp/my-medicines
sudo bash /tmp/my-medicines/deploy/setup.sh
```
This installs Docker (if missing), clones to `/opt/my-medicines`, starts the app on `localhost:8052`
and enables a systemd timer that checks `main` every minute and redeploys on new commits.

> Private repo? Add a deploy key (read-only) for root and run with
> `sudo REPO=git@github.com:UzairKamalYZ/my-medicines.git bash ...`

**Step 2:** Check it runs:
```bash
curl http://localhost:8052/api/health
```

**Step 3:** Expose via Cloudflare Tunnel: Cloudflare dashboard → Zero Trust → Networks → Tunnels →
your tunnel → **Public Hostname** → Add:
- Subdomain: `meds` · Domain: `kamtechsolutions.eu`
- Service: `HTTP` · URL: `localhost:8052`

**Step 4:** Protect it (recommended, it's your health data): Zero Trust → Access → Applications →
Add → Self-hosted → `meds.kamtechsolutions.eu` → policy: allow your email only.

## Useful commands

```bash
systemctl list-timers medicines-deploy.timer      # next check
journalctl -u medicines-deploy -n 20              # deploy logs
sudo /opt/my-medicines/deploy/auto-deploy.sh --force   # redeploy now
docker logs my-medicines                          # app logs
```

## Backup

```bash
docker cp my-medicines:/data/medicines.json ./medicines-backup.json
```
