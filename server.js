// My Medicines - zero-dependency Node.js server
// Serves the web UI from ./public and a small JSON API backed by a file.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'medicines.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

fs.mkdirSync(DATA_DIR, { recursive: true });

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

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm',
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

    if (url === '/api/medicines' && req.method === 'GET') {
      const list = load().sort((a, b) => a.expiry.localeCompare(b.expiry));
      return send(res, 200, list);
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
        addedAt: new Date().toISOString(),
      };
      if (!item.name) return send(res, 400, { error: 'name is required' });
      if (!isDate(item.expiry)) return send(res, 400, { error: 'expiry must be YYYY-MM-DD' });
      const list = load();
      list.push(item);
      save(list);
      return send(res, 201, item);
    }

    const m = url.match(/^\/api\/medicines\/([\w-]+)$/);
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
