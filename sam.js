// sam.js — Belgium's official medicines list (SAM v2, published by FAMHP / eHealth), kept
// on this server so a scanned CNK number (the Belgian pharmacy code) or a name can be looked up.
//
// Once a day the server asks whether a new export is out. If so it downloads the full export
// (a ~120 MB zip of XML), reads the medicines (AMP) and non-medicinal products (NONMEDICINAL)
// out of it in a worker thread, and writes a compact index to DATA_DIR/sam-index.json.
// The zip is read as a stream: the 1.7 GB of XML is never held in memory at once.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { purposeOf } = require('./purpose');
const { Worker, isMainThread, workerData, parentPort } = require('worker_threads');

const SAM_URL = process.env.SAM_URL || 'https://www.vas.ehealth.fgov.be/websamcivics/samcivics/download';
const SAM_XSD = 6;
const CHECK_EVERY_MS = 24 * 3600 * 1000;

// ---------- reading a zip entry as a stream (no dependencies) ----------
function zipEntries(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const tailLen = Math.min(size, 65557);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (eocd < 0) throw new Error('not a zip file');
    let count = tail.readUInt16LE(eocd + 10), cdSize = tail.readUInt32LE(eocd + 12), cdOffset = tail.readUInt32LE(eocd + 16);
    if (cdOffset === 0xffffffff || count === 0xffff) {   // zip64
      const loc = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x07]));
      const rec = Buffer.alloc(56);
      fs.readSync(fd, rec, 0, 56, Number(tail.readBigUInt64LE(loc + 8)));
      count = Number(rec.readBigUInt64LE(32)); cdSize = Number(rec.readBigUInt64LE(40)); cdOffset = Number(rec.readBigUInt64LE(48));
    }
    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOffset);
    const entries = [];
    for (let p = 0, i = 0; i < count; i++) {
      const method = cd.readUInt16LE(p + 10), nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30), commentLen = cd.readUInt16LE(p + 32);
      let csize = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24), offset = cd.readUInt32LE(p + 42);
      const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
      // zip64 extra field: the 64-bit values, in this order, for those set to 0xffffffff
      for (let e = p + 46 + nameLen, end = e + extraLen; e + 4 <= end;) {
        const id = cd.readUInt16LE(e), len = cd.readUInt16LE(e + 2);
        if (id === 1) {
          let q = e + 4;
          if (usize === 0xffffffff) { usize = Number(cd.readBigUInt64LE(q)); q += 8; }
          if (csize === 0xffffffff) { csize = Number(cd.readBigUInt64LE(q)); q += 8; }
          if (offset === 0xffffffff) { offset = Number(cd.readBigUInt64LE(q)); }
        }
        e += 4 + len;
      }
      entries.push({ name, method, csize, usize, offset });
      p += 46 + nameLen + extraLen + commentLen;
    }
    // where each entry's data starts: after its local header
    for (const e of entries) {
      const lh = Buffer.alloc(30);
      fs.readSync(fd, lh, 0, 30, e.offset);
      e.dataStart = e.offset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
    }
    return entries;
  } finally { fs.closeSync(fd); }
}

function entryStream(file, entry) {
  const raw = fs.createReadStream(file, { start: entry.dataStart, end: entry.dataStart + entry.csize - 1 });
  const out = entry.method === 8 ? raw.pipe(zlib.createInflateRaw()) : raw;
  out.setEncoding('utf8');
  return out;
}

// Calls onBlock(xml) for each <…:tag …>…</…:tag> element in the stream (they don't nest).
async function eachBlock(stream, tag, onBlock) {
  const startRe = new RegExp(`<([\\w]+:)?${tag}[\\s>]`, 'g');
  let buf = '', n = 0;
  for await (const chunk of stream) {
    buf += chunk;
    let pos = 0;
    for (;;) {
      startRe.lastIndex = pos;
      const m = startRe.exec(buf);
      if (!m) { pos = Math.max(pos, buf.length - tag.length - 20); break; }
      const close = `</${m[1] || ''}${tag}>`;
      const end = buf.indexOf(close, m.index);
      if (end < 0) { pos = m.index; break; }
      onBlock(buf.slice(m.index, end + close.length));
      n++;
      pos = end + close.length;
    }
    buf = buf.slice(pos);
  }
  return n;
}

// ---------- a small XML reader for one block ----------
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = s => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
  e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1)) : (ENT[e] ?? m));

function parseXml(s) {
  const root = { t: '', a: {}, c: [], x: '' }, stack = [root];
  const re = /<(\/?)([\w.:-]+)((?:\s+[\w.:-]+\s*=\s*"[^"]*")*)\s*(\/?)>|([^<]+)|<[^>]*>/g;
  let m;
  while ((m = re.exec(s))) {
    const top = stack[stack.length - 1];
    if (m[5] !== undefined) { top.x += m[5]; continue; }
    if (!m[2]) continue;   // comment, declaration
    if (m[1]) { if (stack.length > 1) stack.pop(); continue; }
    const node = { t: m[2].replace(/^[\w-]+:/, ''), a: {}, c: [], x: '' };
    for (const am of (m[3] || '').matchAll(/([\w.:-]+)\s*=\s*"([^"]*)"/g)) node.a[am[1]] = unescape(am[2]);
    top.c.push(node);
    if (!m[4]) stack.push(node);
  }
  return root.c[0];
}

const kids = (n, t) => (n ? n.c.filter(c => c.t === t) : []);
const kid = (n, t) => (n ? n.c.find(c => c.t === t) : undefined);
const txt = (n, t) => { const k = kid(n, t); return k ? unescape(k.x).trim() : ''; };
function langs(n) {   // <Fr>…</Fr><Nl>…</Nl>… -> { fr, nl, de, en }
  if (!n) return {};
  const o = {};
  for (const c of n.c) { const v = unescape(c.x).trim(); if (v) o[c.t.toLowerCase()] = v; }
  return o;
}
const pick = o => (o && (o.en || o.nl || o.fr || o.de)) || '';
// A string cut out of the XML keeps the whole chunk it came from in memory (V8 "sliced
// strings"), which made an import take over 4 GB. Records are copied into fresh strings.
const detach = v => JSON.parse(JSON.stringify(v));

// Of an element's <Data from=… to=…> versions, the one valid today (else the latest one)
const TODAY = new Date().toISOString().slice(0, 10);
function current(n) {
  const all = kids(n, 'Data');
  const now = all.filter(d => (d.a.from || '') <= TODAY && (!d.a.to || d.a.to >= TODAY));
  const pool = now.length ? now : all.filter(d => (d.a.from || '') <= TODAY).length ? all.filter(d => (d.a.from || '') <= TODAY) : all;
  return pool.sort((x, y) => (y.a.from || '').localeCompare(x.a.from || ''))[0];
}

// "Free delivery - Art 6, §1 bis …" -> "Free delivery"
const shortLegal = s => (s || '').split(/\s+-\s+/)[0].trim();

function readAmp(xml, index) {
  const amp = parseXml(xml);
  const d = current(amp);
  if (!d) return;
  const company = current(kid(d, 'Company'));
  const forms = new Set(), routes = new Set(), ingredients = [];
  for (const comp of kids(amp, 'AmpComponent')) {
    const cd = current(comp);
    if (cd) {
      const f = pick(langs(kid(kid(cd, 'PharmaceuticalForm'), 'Name'))); if (f) forms.add(f);
      const r = pick(langs(kid(kid(cd, 'RouteOfAdministration'), 'Name'))); if (r) routes.add(r);
    }
    for (const ing of kids(comp, 'RealActualIngredient')) {
      const idata = current(ing);
      if (!idata || txt(idata, 'Type') !== 'ACTIVE_SUBSTANCE') continue;
      const q = kid(kid(idata, 'Strength'), 'Quantity');
      const strength = q ? `${+unescape(q.x)} ${q.a.unit || ''}`.trim() : '';
      const name = pick(langs(kid(kid(idata, 'Substance'), 'Name')));
      if (name) ingredients.push(strength ? `${name} ${strength}` : name);
    }
  }
  const a = index.amps.length;
  index.amps.push(detach({
    name: pick(langs(kid(d, 'Name'))) || txt(d, 'OfficialName'),
    company: company ? txt(company, 'Denomination') : '',
    form: [...forms].join(', '), route: [...routes].join(', '),
    ingredients, type: txt(d, 'MedicineType'), status: txt(d, 'Status'),
  }));
  for (const ampp of kids(amp, 'Ampp')) {
    const pd = current(ampp);
    if (!pd) continue;
    const atc = kid(pd, 'Atc'), dm = kid(pd, 'DeliveryModus');
    const pack = {
      a, pack: pick(langs(kid(pd, 'PackDisplayValue'))),
      title: pick(langs(kid(pd, 'PrescriptionNameFamhp'))) || pick(langs(kid(pd, 'AbbreviatedName'))),
      status: txt(pd, 'Status'),
      atc: atc ? { code: atc.a.code, name: txt(atc, 'Description') } : null,
      delivery: dm ? { code: dm.a.code, text: shortLegal(pick(langs(kid(dm, 'Description')))) } : null,
      leaflet: langs(kid(pd, 'LeafletLink')), spc: langs(kid(pd, 'SpcLink')), bcfi: langs(kid(pd, 'CrmLink')),
    };
    for (const dmpp of kids(ampp, 'Dmpp')) {
      if (dmpp.a.codeType !== 'CNK' || !dmpp.a.code) continue;
      const prev = index.cnk[dmpp.a.code];
      if (prev && prev.env === 'P' && dmpp.a.deliveryEnvironment !== 'P') continue;   // public pharmacy first
      const dd = current(dmpp);
      const price = dd && txt(dd, 'Price');
      index.cnk[detach(dmpp.a.code)] = detach({ ...pack, env: dmpp.a.deliveryEnvironment, price: price ? +price : null,
        reimbursable: dd ? txt(dd, 'Reimbursable') === 'true' : null });
    }
  }
}

function readNonMedicinal(xml, index) {
  const p = parseXml(xml);
  const code = p && p.a.code;
  if (!code || index.cnk[code]) return;
  const d = current(p);
  if (!d) return;
  index.cnk[detach(code)] = detach({ nonmed: true, name: pick(langs(kid(d, 'Name'))).replace(/\s{2,}/g, ' '),
    company: pick(langs(kid(d, 'Producer'))), category: txt(d, 'Category') });
}

async function buildIndex(zipFile) {
  const entries = zipEntries(zipFile);
  const find = prefix => entries.find(e => e.name.startsWith(prefix));
  const amp = find('AMP-'), nonmed = find('NONMEDICINAL-');
  if (!amp) throw new Error('no AMP file in the SAM export');
  const index = { amps: [], cnk: {} };
  const nAmp = await eachBlock(entryStream(zipFile, amp), 'Amp', x => readAmp(x, index));
  const nNon = nonmed ? await eachBlock(entryStream(zipFile, nonmed), 'NonMedicinalProduct', x => readNonMedicinal(x, index)) : 0;
  return { index, counts: { medicines: nAmp, nonMedicinal: nNon, cnk: Object.keys(index.cnk).length } };
}

// ---------- the worker: build the index and write it ----------
if (!isMainThread && workerData && workerData.samZip) {
  buildIndex(workerData.samZip)
    .then(({ index, counts }) => {
      const tmp = workerData.out + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(index));
      fs.renameSync(tmp, workerData.out);
      parentPort.postMessage({ ok: true, counts });
    })
    .catch(e => parentPort.postMessage({ ok: false, error: e.message }));
}

// ---------- the server side: keep the index loaded and up to date ----------
function createSam(dataDir, log = console.log) {
  const indexFile = path.join(dataDir, 'sam-index.json');
  const metaFile = path.join(dataDir, 'sam-meta.json');
  let index = null, names = null, busy = false;
  const status = { state: 'not loaded', version: null, exportDate: null, counts: null, error: null, checkedAt: null };
  try { Object.assign(status, JSON.parse(fs.readFileSync(metaFile, 'utf8'))); } catch { /* first run */ }

  // lower case, no accents, "1 g" -> "1g" (so "dafalgan 1g" finds "Dafalgan 1 g")
  const norm = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/(\d)\s+(?=[a-zµ%])/g, '$1');
  function load() {
    try {
      index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      names = Object.entries(index.cnk).map(([cnk, p]) => {
        const amp = p.nonmed ? null : index.amps[p.a];
        return [cnk, norm(`${amp ? amp.name : p.name} ${p.title || ''} ${amp ? amp.ingredients.join(' ') : ''}`)];
      });
      status.state = 'ready';
      log(`[sam] loaded: ${names.length} CNK codes (export ${status.version || '?'})`);
    } catch (e) {
      if (e.code !== 'ENOENT') log('[sam] could not load the index: ' + e.message);
    }
  }

  function describe(cnk) {
    const p = index && index.cnk[cnk];
    if (!p) return null;
    if (p.nonmed) return { cnk, name: p.name, company: p.company, nonMedicinal: true };
    const amp = index.amps[p.a];
    return {
      cnk, name: amp.name, title: p.title, company: amp.company, pack: p.pack, form: amp.form, route: amp.route,
      ingredients: amp.ingredients, atc: p.atc, purpose: purposeOf(p.atc && p.atc.code),
      prescription: p.delivery, status: p.status || amp.status,
      price: p.price, reimbursable: p.reimbursable, leaflet: p.leaflet, spc: p.spc, bcfi: p.bcfi,
    };
  }

  function search(q, limit = 15) {
    if (!names) return [];
    const words = norm(q).split(/[^a-z0-9.]+/).filter(w => w.length > 1);
    if (!words.length) return [];
    const hits = [];
    for (const [cnk, n] of names) if (words.every(w => n.includes(w))) hits.push([cnk, n]);
    const first = words[0];
    hits.sort((x, y) => {
      const px = index.cnk[x[0]], py = index.cnk[y[0]];
      return (!!px.nonmed - !!py.nonmed)                                     // medicines first
        || ((px.env === 'P' ? 0 : 1) - (py.env === 'P' ? 0 : 1))            // sold in pharmacies
        || (!x[1].startsWith(first) - !y[1].startsWith(first))
        || x[1].length - y[1].length;
    });
    return hits.slice(0, limit).map(([cnk]) => {
      const d = describe(cnk);
      return { cnk, name: d.name, pack: d.pack || '', company: d.company || '', nonMedicinal: !!d.nonMedicinal };
    });
  }

  // Never throws: a failed save must not take the app down (it runs from a timer)
  const saveMeta = () => {
    try { fs.writeFileSync(metaFile, JSON.stringify(status)); }
    catch (e) { log('[sam] could not save its state: ' + e.message); }
  };

  async function download(version, file) {
    const res = await fetch(`${SAM_URL}/samv2-download?type=FULL&xsd=${SAM_XSD}&version=${encodeURIComponent(version)}`);
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
    const { Readable } = require('stream');
    const { pipeline } = require('stream/promises');
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(file));
  }

  function runWorker(zip) {
    return new Promise((resolve, reject) => {
      const w = new Worker(__filename, { workerData: { samZip: zip, out: indexFile } });
      w.once('message', m => (m.ok ? resolve(m.counts) : reject(new Error(m.error))));
      w.once('error', reject);
      w.once('exit', code => code && reject(new Error('import stopped, exit code ' + code)));
    });
  }

  // Check for a new export; download and import it if there is one.
  async function update({ force = false, zipFile = null } = {}) {
    if (busy) return status;
    busy = true;
    const zip = zipFile || path.join(dataDir, 'sam-download.zip');
    try {
      let version = status.version, exportDate = status.exportDate;
      if (!zipFile) {
        const r = await fetch(`${SAM_URL}/samv2-full-getLastVersion?xsd=${SAM_XSD}`);
        if (!r.ok) throw new Error(`version check failed: HTTP ${r.status}`);
        version = (await r.text()).trim();
        status.checkedAt = new Date().toISOString();
        if (!force && index && version === status.version) { saveMeta(); return status; }
        exportDate = await fetch(`${SAM_URL}/samv2-full-getLastDateTime?xsd=${SAM_XSD}`).then(x => x.text()).catch(() => null);
        status.state = 'downloading'; log(`[sam] downloading export ${version}`);
        await download(version, zip);
      }
      status.state = 'importing'; log('[sam] importing');
      const counts = await runWorker(zip);
      Object.assign(status, { version, exportDate: exportDate && exportDate.trim(), counts, error: null, importedAt: new Date().toISOString() });
      load();
      log(`[sam] imported export ${version}: ${counts.medicines} medicines, ${counts.nonMedicinal} other products, ${counts.cnk} CNK codes`);
    } catch (e) {
      status.error = e.message;
      log('[sam] update failed: ' + e.message);
    } finally {
      if (!zipFile) fs.rm(zip, { force: true }, () => {});
      status.state = index ? 'ready' : 'not loaded';
      busy = false;
      saveMeta();
    }
    return status;
  }

  function start() {
    load();
    if (process.env.SAM_UPDATE === 'off') return;
    const run = () => update().catch(e => log('[sam] update failed: ' + e.message));
    setTimeout(run, 15000).unref();          // shortly after start
    setInterval(run, CHECK_EVERY_MS).unref();
  }

  return { start, update, describe, search, status: () => ({ ...status, busy }) };
}

module.exports = { createSam, buildIndex };
