// My Medicines - zero-dependency Node.js server
// Serves the web UI from ./public and a small JSON API backed by a file.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createSam } = require('./sam');
const ai = require('./ai');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'medicines.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

fs.mkdirSync(DATA_DIR, { recursive: true });

// The container starts as root only to make sure the data folder belongs to the app's user
// (a Docker volume created by an older image can belong to root, so nothing could be saved),
// then drops root for good before doing anything else.
if (process.env.RUN_AS && process.getuid && process.getuid() === 0) {
  // RUN_AS is a user name, or uid:gid (e.g. the server user whose Claude Code login is mounted in)
  const user = process.env.RUN_AS;
  const { execFileSync } = require('child_process');
  const ids = /^(\d+):(\d+)$/.exec(user);
  const uid = ids ? +ids[1] : +execFileSync('id', ['-u', user]).toString();
  const gid = ids ? +ids[2] : +execFileSync('id', ['-g', user]).toString();
  try { execFileSync('chown', ['-R', `${uid}:${gid}`, DATA_DIR]); }
  catch (e) { console.error(`could not give ${DATA_DIR} to ${user}: ${e.message}`); }
  if (ids) process.setgroups([gid]); else process.initgroups(user, gid);
  process.setgid(gid);
  process.setuid(uid);
}
// A failed background job is logged, never fatal
process.on('unhandledRejection', e => console.error('unhandled:', e));

// Belgium's official medicines list, for looking up scanned CNK codes and names
const sam = createSam(DATA_DIR);
const { ALL_PURPOSES } = require('./purpose');
sam.start();

function load() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch { return []; }
}

function save(list) {
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, DATA_FILE); // atomic replace
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req, limit = 1e5) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > limit) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
// What the app learned: product number in the box's DataMatrix/barcode (GTIN) -> CNK.
// The official list (SAM) has only CNK codes, so the first scan of a product is matched by
// hand (or by the AI) and remembered here for the next scan.
const GTIN_FILE = path.join(DATA_DIR, 'gtin-map.json');
function gtinMap() { try { return JSON.parse(fs.readFileSync(GTIN_FILE, 'utf8')); } catch { return {}; } }
function learnGtin(gtin, cnkCode) {
  const cnk = /^CNK(\d{7})$/.exec(cnkCode || '');
  if (!/^\d{14}$/.test(gtin || '') || !cnk) return;
  const map = gtinMap();
  if (map[gtin] === cnk[1]) return;
  map[gtin] = cnk[1];
  try { fs.writeFileSync(GTIN_FILE + '.tmp', JSON.stringify(map)); fs.renameSync(GTIN_FILE + '.tmp', GTIN_FILE); }
  catch (e) { console.error('could not save ' + GTIN_FILE + ': ' + e.message); }
}

// From the official list, for a saved medicine linked by CNK: today's price, what it is for
// (from its ATC code) and its active ingredients; null when it isn't linked or listed
function priceOf(gtin) {
  const cnk = /^CNK(\d{7})$/.exec(gtin || '');
  const p = cnk ? sam.describe(cnk[1]) : null;
  return p && !p.nonMedicinal ? { price: p.price ?? null, reimbursable: p.reimbursable ?? null,
    autoPurpose: p.purpose || '', ingredients: p.ingredients || [], atcName: (p.atc && p.atc.name) || '' } : null;
}
const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm',
};

function serveStatic(req, res) {
  const urlPath = decodeURIComponent(req.url.split('?')[0]);
  const file = path.normalize(path.join(PUBLIC_DIR, urlPath === '/' ? 'index.html' : urlPath));
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, { error: 'forbidden' });
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];

  try {
    if (url === '/api/health') return send(res, 200, { ok: true });

    if (url === '/api/config') return send(res, 200, { ai: ai.enabled(), aiVia: ai.provider(), sam: sam.status(), purposes: ALL_PURPOSES });

    // Everything the official list knows about a CNK code
    const pm = url.match(/^\/api\/product\/(\d{7})$/);
    if (pm) {
      const product = sam.describe(pm[1]);
      return product ? send(res, 200, product) : send(res, 404, { error: 'not in the medicines list', sam: sam.status().state });
    }

    const g = url.match(/^\/api\/gtin\/(\d{14})$/);
    if (g) {
      const cnk = gtinMap()[g[1]];
      const product = cnk ? sam.describe(cnk) : null;
      return product ? send(res, 200, product) : send(res, 404, { error: 'not matched yet' });
    }

    if (url === '/api/search') {
      const q = new URL(req.url, 'http://x').searchParams.get('q') || '';
      return send(res, 200, sam.search(q.slice(0, 100)));
    }

    // Read a photo of a box with AI, then find the product in the official list
    if (url === '/api/recognize' && req.method === 'POST') {
      const b = await readBody(req, 8e6);
      const m = typeof b.image === 'string' && b.image.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
      if (!m) return send(res, 400, { error: 'send the photo as a JPEG, PNG or WebP data URL' });
      let read;
      try { read = await ai.readPackage({ mediaType: m[1], data: m[2] }); }
      catch (e) { return send(res, e.status || 502, { error: e.message }); }
      const cnk = (read.cnk || '').replace(/\D/g, '');
      let product = cnk.length === 7 ? sam.describe(cnk) : null;
      let matches = product ? [] : sam.search([read.name, read.strength].filter(Boolean).join(' '), 8);
      if (!product && matches.length === 1) { product = sam.describe(matches[0].cnk); matches = []; }
      return send(res, 200, { read, product, matches });
    }

    if (url === '/api/medicines' && req.method === 'GET') {
      const list = load().sort((a, b) => a.expiry.localeCompare(b.expiry));
      // Today's official price for each linked medicine. Medicines saved before prices were
      // tracked get today's price as their starting point, so later changes show up.
      let changed = false;
      const out = list.map(m => {
        const p = priceOf(m.gtin);
        if (p && p.price != null && m.priceAtAdd == null) { m.priceAtAdd = p.price; changed = true; }
        return { ...m, price: p ? p.price : null, reimbursable: p ? p.reimbursable : null,
          // the user's own "Used for" wins over the one from the official list
          purpose: m.purpose || (p ? p.autoPurpose : ''), ingredients: p ? p.ingredients : [], atcName: p ? p.atcName : '' };
      });
      if (changed) save(list);
      return send(res, 200, out);
    }

    if (url === '/api/medicines' && req.method === 'POST') {
      const b = await readBody(req);
      const item = {
        id: crypto.randomUUID(),
        name: str(b.name),
        expiry: str(b.expiry, 10),
        gtin: str(b.gtin, 14),
        batch: str(b.batch, 40),
        serial: str(b.serial, 40),
        notes: str(b.notes, 500),
        purpose: str(b.purpose, 60),
        ntin: /^\d{14}$/.test(str(b.ntin, 14)) ? str(b.ntin, 14) : '',
        link: /^https?:\/\//i.test(str(b.link, 500)) ? str(b.link, 500) : '',
        addedAt: new Date().toISOString(),
      };
      const p = priceOf(item.gtin);
      if (p && p.price != null) item.priceAtAdd = p.price;
      learnGtin(item.ntin, item.gtin);
      if (!item.name) return send(res, 400, { error: 'name is required' });
      if (!isDate(item.expiry)) return send(res, 400, { error: 'expiry must be YYYY-MM-DD' });
      const list = load();
      list.push(item);
      save(list);
      return send(res, 201, item);
    }

    const m = url.match(/^\/api\/medicines\/([\w-]+)$/);
    // Link a saved medicine to a product in the official list (by CNK)
    // Change a saved medicine: link it to a product in the official list (cnk), and/or set
    // what it is used for (purpose; empty = from the official list again)
    if (m && req.method === 'PATCH') {
      const b = await readBody(req);
      const list = load();
      const item = list.find(x => x.id === m[1]);
      if (!item) return send(res, 404, { error: 'not found' });
      if (b.cnk !== undefined) {
        const cnk = str(b.cnk, 7);
        const product = /^\d{7}$/.test(cnk) ? sam.describe(cnk) : null;
        if (!product) return send(res, 400, { error: 'unknown CNK' });
        if (/^\d{14}$/.test(item.gtin || '') && !item.ntin) item.ntin = item.gtin;
        item.gtin = 'CNK' + cnk;
        learnGtin(item.ntin, item.gtin);
        if (product.price != null) item.priceAtAdd = product.price; else delete item.priceAtAdd;
      }
      if (str(b.name)) item.name = str(b.name);
      if (typeof b.purpose === 'string') item.purpose = str(b.purpose, 60);
      save(list);
      return send(res, 200, item);
    }
    if (m && req.method === 'DELETE') {
      const list = load();
      const next = list.filter(x => x.id !== m[1]);
      if (next.length === list.length) return send(res, 404, { error: 'not found' });
      save(next);
      return send(res, 200, { ok: true });
    }

    if (url.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    if (req.method === 'GET') return serveStatic(req, res);
    send(res, 405, { error: 'method not allowed' });
  } catch (e) {
    send(res, 400, { error: 'bad request' });
  }
});

server.listen(PORT, () => console.log(`My Medicines running on port ${PORT}`));
