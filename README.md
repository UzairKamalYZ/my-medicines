# My Medicines

Scan medicine boxes, keep an overview of your medicines, and see every expiry date.

- Scan the 2D DataMatrix on the box: expiry, batch and product number are filled in automatically
  (the plain barcode only holds the product number, so the expiry is then typed in)
- Overview sorted by expiry: **Expired** (red), **≤ 60 days** (orange), **OK** (green)
- Scans every code on a pack: the GS1 DataMatrix (EU), the German PPN/PZN DataMatrix, EAN/UPC, GS1-128,
  PZN and Belgian CNK (MSI) barcodes, live or from a photo
- **Looks medicines up in Belgium's official medicines list** (SAM, FAMHP / eHealth): a scanned CNK
  code, or a name typed in, fills in the product and shows its ingredients, form, pack, whether it
  needs a prescription, price and links to the official leaflet and the BCFI/CBIP page
- **Optional: reads the box with AI** (Claude, Anthropic's API) from a photo: name, strength, expiry
  date (also faint stamped ones) and lot, for boxes whose barcode doesn't hold the expiry date
- One dependency (`@anthropic-ai/sdk`, for the AI reading); data stored in JSON files (Docker volume);
  the barcode decoder is vendored in `public/vendor/` (no CDN)

## The medicines list (SAM)

The server checks once a day for a new SAM export
(`www.vas.ehealth.fgov.be/websamcivics/samcivics/`, public, no account needed). When there is one it
downloads it (~120 MB), reads the medicines and non-medicinal products out of it in the background
(about 2–3 minutes; the app keeps working), and keeps a compact index in the data volume
(`sam-index.json`, ~35 MB; ~260 MB of memory once loaded). The first start after installing takes
those minutes before lookups work. `GET /api/config` shows the state.

SAM only knows CNK codes, not EAN/GTIN barcodes: for those, the name search (and the AI reading)
finds the product. Set `SAM_UPDATE=off` to turn the daily check off.

## Reading boxes with AI (optional)

Off until the server has an Anthropic API key. On len-srv, in `~/apps/my-medicines`:

```bash
echo 'ANTHROPIC_API_KEY=sk-ant-...' > .env && chmod 600 .env
systemctl --user restart my-medicines
```

`.env` is ignored by git, so deploys leave it alone. Get a key at console.anthropic.com
(API keys). Each photo is one request to Claude Opus 5.5: roughly one to two cents. The photo
(downscaled to 1600 px) is sent to Anthropic; nothing else is. The button then appears under
**Add**, and a scanned code without an expiry date gets it read from the same photo.

## Run locally

```bash
npm ci
node server.js          # http://localhost:3000
ANTHROPIC_API_KEY=sk-ant-... node server.js   # with AI reading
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
