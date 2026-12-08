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
- Dependencies only for the AI reading (Claude Code and `@anthropic-ai/sdk`); data stored in JSON files (Docker volume);
  the barcode decoder is vendored in `public/vendor/` (no CDN)

## Connecting the medicines database (SAM)

The app looks medicines up in **SAM v2**, Belgium's official medicines list, published by the
medicines agency FAMHP with eHealth. It's public: **no account, key or sign-up is needed**. The
server keeps its own copy, so there's nothing to connect to by hand. These steps check that it's
working.

### 1. Make sure the server can reach the download site

The server downloads the list from `https://www.vas.ehealth.fgov.be/websamcivics/samcivics/`.
On len-srv:

```bash
curl -s https://www.vas.ehealth.fgov.be/websamcivics/samcivics/download/samv2-full-getLastVersion?xsd=6
```

It should print a number (the latest export version, e.g. `12780`). If it doesn't, the server
can't reach the site (firewall, DNS or proxy) and the lookup stays off until it can.

### 2. Deploy, then wait 2–3 minutes for the first import

After a deploy (or restart), the server checks for a new export after 15 seconds. The first
time, it downloads it (~120 MB), reads the medicines out of it in the background (about 2–3
minutes; the app keeps working meanwhile), and stores an index in the data volume
(`/data/sam-index.json`, ~35 MB). Follow it in the app log:

```bash
docker logs -f my-medicines
```

```
[sam] downloading export 12780
[sam] importing
[sam] loaded: 126701 CNK codes (export 12780)
[sam] imported export 12780: 20217 medicines, 101421 other products, 126701 CNK codes
```

### 3. Check it's ready

```bash
curl -s http://localhost:8052/api/config
```

`"state":"ready"` means lookups work. `"error"` says what went wrong if an update failed.
Try a lookup (Colludol, CNK 0894-162) and a search:

```bash
curl -s http://localhost:8052/api/product/0894162
```

```bash
curl -s "http://localhost:8052/api/search?q=dafalgan"
```

In the app: scan a Belgian box (or type at least 3 letters of a name under **Add**) and the
product's details and leaflet links appear.

### Keeping it up to date

Nothing to do: the server checks once a day and only downloads when a new export is out. The
index stays in the data volume across deploys, so a restart doesn't download it again.

| To | Do |
|---|---|
| Force a fresh download | `docker exec my-medicines rm /data/sam-meta.json /data/sam-index.json && systemctl --user restart my-medicines` |
| Turn the daily check off | add `SAM_UPDATE: "off"` under `environment:` in `docker-compose.yml` |
| See when it last checked / imported | `curl -s http://localhost:8052/api/config` (`checkedAt`, `importedAt`, `version`) |

It uses about 300 MB of memory once loaded, and about 350 MB at most while importing.

### What it can and can't find

- **CNK codes** (the Belgian pharmacy number, printed like `0894-162`): looked up directly, for
  medicines and non-medicinal pharmacy products.
- **EAN/GTIN barcodes and DataMatrix product numbers**: not in SAM. Type the name (or use the AI
  reading) and pick the product from the suggestions; the app remembers the name for that
  barcode next time.
- **Expiry dates and lots** are never in a database (they differ per box): they come from the
  box's DataMatrix code, the AI reading, or you.

### Expiry reminders and QR codes

Medicines that expired, or expire within 60 days, are marked red in the list, with a reminder
at the top. Besides barcodes and DataMatrix codes, the scanner reads QR codes: a GS1 Digital
Link QR (an address with /01/ product, /10/ lot, /17/ expiry) fills in the details; any other
QR address (usually the leaflet) is saved with the medicine as a "Leaflet / info" link.

The square DataMatrix code holds the international product number (GTIN), which the official
list doesn't have. The first time you scan a product, pick it from the list (or let the AI read
the name); the app remembers the match in `/data/gtin-map.json` and fills it in by itself next time.

### What a medicine is for

Each medicine shows what it is used for (Pain & fever, Allergy, Cough & cold, Hair loss, …),
worked out from its ATC code in the official list (`purpose.js`). Tap **✏️ Used for** to set
or change it, e.g. for medicines typed in by hand. The search matches the name, what it is used
for, the active ingredients and notes, and the chips under it filter by use.

### Prices

Every medicine linked to a CNK shows today's official public price (from SAM, refreshed with the
daily update). The list shows the total **cabinet value**, and a ▲/▼ chip when the price changed
since the medicine was added. Medicines typed in by hand get a **🔎 Find in database** button to
link them to the right product (and so get info and a price). These are official list prices:
not what you pay after reimbursement, and without pharmacy discounts.

## Reading boxes with AI (optional)

Off until the server can reach Claude. Three ways; use **one**:

### A0. With the Claude Code already logged in on the server — simplest

If `claude` is installed on len-srv and logged in with your Claude Pro/Max account, the app can
use that login: its folder (`~/.claude`) is mounted into the container, and the app runs as
your server user so it can read it. No token to copy, and it stays logged in as long as
`claude` on the server does.

1. As your normal user (not root) on len-srv, check the login works there:

   ```bash
   claude -p "Reply with just OK"
   ```

   It must answer `OK`. "Credit balance is too low" means `claude` is logged in with an API
   (Console) account: run `claude`, type `/login`, and choose your Claude subscription account.
2. Create `docker-compose.override.yml` next to `docker-compose.yml` (Docker Compose reads it
   by itself; git ignores it, so deploys keep it):

   ```bash
   cat <<EOF | sudo tee /opt/my-medicines/docker-compose.override.yml
   services:
     medicines:
       environment:
         CLAUDE_CONFIG: /claude
         RUN_AS: "$(id -u):$(id -g)"
       volumes:
         - $HOME/.claude:/claude
   EOF
   ```

3. `cd /opt/my-medicines && sudo docker compose up -d`
4. Check: `curl -s http://localhost:8052/api/config` shows `"ai":true,"aiVia":"claude-cli"`.

This login wins over a token or API key in `.env`.

### A. With your Claude subscription (Claude Code) — recommended

The image includes Claude Code, which runs on your Claude Pro/Max subscription: no API credit
needed. Photos count towards your subscription's usage limits.

1. On any computer where Claude Code is installed and you can open a browser (len-srv works),
   create a long-lived token for it:

   ```bash
   claude setup-token
   ```

   Sign in when it asks, and copy the token it prints (`sk-ant-oat01-…`).
2. On len-srv, in the folder the app is deployed from (`/opt/my-medicines` with the old root
   timer, `~/apps/my-medicines` with the user service), put it in `.env`:

   ```bash
   echo 'CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-...' | sudo tee .env >/dev/null && sudo chmod 600 .env
   ```

3. Recreate the container so it reads `.env`, from that same folder:

   ```bash
   sudo docker compose up -d
   ```

4. Check: `curl -s http://localhost:8052/api/config` shows `"ai":true,"aiVia":"claude-code"`.

The token is valid for a year; when it expires, the app's message says Claude Code is not
logged in: run `claude setup-token` again and replace it in `.env`.

### B. With an Anthropic API key

Billed as API usage (prepaid credit at console.anthropic.com → Billing; a few cents per photo).
Create a key under **API keys**, then do steps 2–4 above with `ANTHROPIC_API_KEY=sk-ant-...`
instead (`"aiVia":"api"`). If both are set, the subscription token is used.

Either way: `.env` is ignored by git, so deploys leave it alone. Only the photo (downscaled to
1600 px) is sent to Anthropic. Claude can only open that photo: it has no other tool or file.
`AI_MODEL` in `.env` picks another model. The app log shows each reading and, when one fails,
why: `sudo docker logs my-medicines 2>&1 | grep '\[ai\]'`.

## Run locally

```bash
npm ci
node server.js          # http://localhost:3000
CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-... node server.js   # with AI reading (or ANTHROPIC_API_KEY=...)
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
