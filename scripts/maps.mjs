// Trip Group shared picture maps (GitHub Actions, same run as areas.mjs).
// A member uploads a georeferenced picture into Firestore in parts (top-level `maps/{id}`, parts in `maps/{id}/parts`,
// status "requested"). This script joins the parts, puts the file into ./site/maps/<id>.<ext> (published to gh-pages by
// the workflow) and — after publishing (`--finalize`) — marks the map "ready" and deletes the temporary parts.
// Maps of deleted groups and deleted map documents lose their files.
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync, statSync } from 'node:fs';

const PROJECT = 'tripgroup';
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const PAGES = 'https://yashynvalerii-dev.github.io/trip-group-maps';
export const LIMITS = { perGroup: 10, maxBytes: 20 * 1024 * 1024, maxParts: 30 };
export const EXT = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png', 'application/vnd.google-earth.kmz': 'kmz', 'application/vnd.google-earth.kml+xml': 'kml' };
const UPDATES = '/tmp/maps-updates.json';

// ---------- pure helpers (tested in check-maps.mjs) ----------
/** Join parts sorted by their numeric id; check count and total size. → Buffer or throws. */
export function joinParts(parts, expectParts, expectSize) {
  const sorted = [...parts].sort((a, b) => Number(a.n) - Number(b.n));
  if (sorted.length !== expectParts) throw new Error(`parts ${sorted.length}/${expectParts}`);
  sorted.forEach((p, i) => { if (Number(p.n) !== i) throw new Error(`part ${i} missing`); });
  const buf = Buffer.concat(sorted.map(p => p.bytes));
  if (buf.length !== expectSize) throw new Error(`size ${buf.length} ≠ ${expectSize}`);
  return buf;
}
/** Files of the catalogue (tile sources have no file). Entries visible to everyone count only in the site total. */
export const isFile = m => (m.kind || 'file') === 'file';
const inGroupQuota = m => isFile(m) && m.vis !== 'all';
/** Which requested maps may be published now (limit per group). */
export function triage(maps) {
  const ok = [], reject = [];
  const counted = maps.filter(m => m.status === 'ready' && inGroupQuota(m));
  for (const m of maps.filter(x => x.status === 'requested' && isFile(x)).sort((a, b) => (a.t || 0) - (b.t || 0))) {
    if (!EXT[m.mime]) reject.push({ map: m, reason: 'type' });
    else if (!(m.size > 0 && m.size <= LIMITS.maxBytes) || !(m.parts > 0 && m.parts <= LIMITS.maxParts)) reject.push({ map: m, reason: 'size' });
    else if (inGroupQuota(m) && counted.filter(x => x.gid === m.gid).length >= LIMITS.perGroup) reject.push({ map: m, reason: 'limit-group' });
    else { ok.push(m); if (inGroupQuota(m)) counted.push(m); }
  }
  return { ok, reject };
}

// ---------- Firestore REST ----------
const token = () => process.env.FIRESTORE_TOKEN;
const dec = v => 'arrayValue' in v ? (v.arrayValue.values || []).map(dec) : 'stringValue' in v ? v.stringValue : 'integerValue' in v ? Number(v.integerValue) : 'doubleValue' in v ? v.doubleValue
  : 'booleanValue' in v ? v.booleanValue : 'timestampValue' in v ? Date.parse(v.timestampValue)
  : 'bytesValue' in v ? Buffer.from(v.bytesValue, 'base64') : null;
const enc = v => typeof v === 'string' ? { stringValue: v } : Number.isInteger(v) ? { integerValue: String(v) }
  : typeof v === 'number' ? { doubleValue: v } : typeof v === 'boolean' ? { booleanValue: v } : { nullValue: null };
async function fs(method, path, body) {
  const r = await fetch(`${BASE}/${path}`, { method, headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined });
  if (r.status === 404 && (method === 'GET' || method === 'DELETE')) return null;
  if (!r.ok) throw new Error(`Firestore ${method} ${path}: ${r.status} ${(await r.text()).slice(0, 300)}`);
  return r.status === 204 ? null : r.json();
}
async function list(path) {
  const out = []; let pageToken = '';
  do {
    const j = await fs('GET', `${path}?pageSize=100${pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''}`);
    for (const d of j?.documents || []) out.push({ id: d.name.split('/').pop(), ...Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, dec(v)])) });
    pageToken = j?.nextPageToken || '';
  } while (pageToken);
  return out;
}
async function patchDoc(path, fields) {
  const mask = Object.keys(fields).map(k => `updateMask.fieldPaths=${k}`).join('&');
  await fs('PATCH', `${path}?${mask}`, { fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, enc(v)])) });
}
const patch = (id, fields) => patchDoc(`maps/${id}`, fields);
/** Bytes and files on the maps site (areas + maps) — shown to users as the quota. */
function siteUsage() {
  let bytes = 0, files = 0;
  for (const d of ['site/areas', 'site/maps']) if (existsSync(d)) for (const f of readdirSync(d)) { const st = statSync(`${d}/${f}`); if (st.isFile() && !f.startsWith('.')) { bytes += st.size; files++; } }
  return { bytes, files };
}
async function delParts(id) { for (const p of await list(`maps/${id}/parts`)) await fs('DELETE', `maps/${id}/parts/${p.id}`); }
async function delMap(id) { await delParts(id); await fs('DELETE', `maps/${id}`); }
const groupExists = async gid => !!(await fs('GET', `groups/${encodeURIComponent(gid)}`));

// ---------- main ----------
async function run() {
  if (!token()) throw new Error('FIRESTORE_TOKEN missing');
  mkdirSync('site/maps', { recursive: true });
  let changed = false;
  const updates = [];
  const maps = await list('maps');
  const groups = new Map();
  for (const m of maps) {
    if (m.vis === 'all') continue;   // visible to everyone: kept while the author keeps it
    const ids = [...new Set([m.gid, ...(Array.isArray(m.gids) ? m.gids : [])])].filter(Boolean);
    for (const g of ids) if (!groups.has(g)) groups.set(g, await groupExists(g));
    if (!ids.some(g => groups.get(g))) { await delMap(m.id); m.status = 'gone'; console.log(`map ${m.id}: no group left → deleted`); }
  }
  const live = maps.filter(m => m.status !== 'gone');
  const { ok, reject } = triage(live);
  for (const { map, reason } of reject) { await patch(map.id, { status: 'error', error: reason }); await delParts(map.id); console.log(`map ${map.id}: rejected (${reason})`); }
  for (const m of ok) {
    try {
      const parts = await list(`maps/${m.id}/parts`);
      const buf = joinParts(parts.map(p => ({ n: p.id, bytes: p.b })), m.parts, m.size);
      const file = `${m.id}.${EXT[m.mime]}`;
      writeFileSync(`site/maps/${file}`, buf);
      changed = true;
      updates.push({ id: m.id, fields: { status: 'ready', url: `${PAGES}/maps/${file}`, publishedAt: Date.now() } });
      console.log(`map ${m.id}: ${(buf.length / 1048576).toFixed(1)} MB ready to publish`);
    } catch (e) {
      // Parts may still be arriving (slow phone) — retry next run unless the order is old.
      if (Date.now() - (m.t || 0) > 3600000) { await patch(m.id, { status: 'error', error: String(e.message).slice(0, 200) }); await delParts(m.id); }
      console.error(`map ${m.id}: ${e.message}`);
    }
  }
  const keep = new Set([...live.filter(m => m.status === 'ready').map(m => m.id), ...updates.map(u => u.id)]);
  for (const f of readdirSync('site/maps')) {
    if (!keep.has(f.replace(/\.[^.]+$/, ''))) { rmSync(`site/maps/${f}`); changed = true; console.log(`removed maps/${f}`); }
  }
  if (changed) writeFileSync('site/.changed', '1');
  writeFileSync(UPDATES, JSON.stringify(updates));
  const use = siteUsage();
  await patchDoc('config/mapsUsage', { bytes: use.bytes, files: use.files, limitBytes: 1024 * 1024 * 1024, perGroup: LIMITS.perGroup, maxBytes: LIMITS.maxBytes, at: Date.now() });
  console.log(`OK maps=${maps.length} published=${updates.length} rejected=${reject.length} changed=${changed}`);
}

async function finalize() {
  const updates = existsSync(UPDATES) ? JSON.parse(readFileSync(UPDATES, 'utf8')) : [];
  for (const u of updates) { await patch(u.id, u.fields); await delParts(u.id); }
  console.log(`maps finalized ${updates.length}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  (process.argv.includes('--finalize') ? finalize() : run()).catch(e => { console.error(e.message); process.exit(1); });
}
