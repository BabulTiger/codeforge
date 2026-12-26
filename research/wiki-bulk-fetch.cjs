'use strict';
/**
 * wiki-bulk-fetch — pulls full wikitext for every Wikipedia URL in the corpus through the official
 * MediaWiki API (50 titles per request, redirects resolved), honoring 429 retry-after and pacing politely.
 *
 * Why not WebHarvest HTML: ~10k anonymous HTML fetches from one IP hit HTTP 429 within seconds
 * (tested: 946/1012 failed). The API is the supported bulk route and returns the same page content.
 *
 *   node wiki-bulk-fetch.cjs
 * Output:
 *   wiki-raw/pages.ndjson     one {t, id, ts, bytes, words, links, cats, text} per page (deleted after stats)
 *   wiki-bulk-status.json     resume log (completed batches, missing titles, totals)
 */
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const UA = 'CodeforgeResearch/1.0 (https://github.com/BabulTiger/codeforge; research-bot) Node-fetch';
const API = 'https://en.wikipedia.org/w/api.php';
const BATCH = 50;
const CONCURRENCY = 2;
const RAW_DIR = path.join(ROOT, 'wiki-raw');
const RAW_FILE = path.join(RAW_DIR, 'pages.ndjson');
const STATUS_FILE = path.join(ROOT, 'wiki-bulk-status.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadTitles() {
  const urls = fs.readFileSync(path.join(ROOT, 'urls-all.txt'), 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const seen = new Set(); const titles = [];
  for (const u of urls) {
    const m = /^https?:\/\/en\.wikipedia\.org\/wiki\/([^#?]+)/.exec(u);
    if (!m) continue;
    let t;
    try { t = decodeURIComponent(m[1]).replace(/_/g, ' '); } catch { t = m[1].replace(/_/g, ' '); }
    if (!t || seen.has(t)) continue;
    seen.add(t); titles.push(t);
  }
  return titles;
}

async function apiGet(params, attempt = 0) {
  const qs = new URLSearchParams({ format: 'json', formatversion: '2', ...params }).toString();
  const res = await fetch(`${API}?${qs}`, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (res.status === 429 || res.status >= 500) {
    const ra = Number(res.headers.get('retry-after')) || 0;
    const wait = Math.max(ra * 1000, Math.min(60000, 1500 * Math.pow(2, attempt)));
    if (attempt >= 9) throw new Error(`HTTP ${res.status} after ${attempt + 1} attempts`);
    await sleep(wait + Math.floor(Math.random() * 400));
    return apiGet(params, attempt + 1);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
  return res.json();
}

function metrics(text) {
  const words = (text.match(/[A-Za-z0-9_]+/g) || []).length;
  const links = (text.match(/\[\[/g) || []).length;
  const cats = (text.match(/\[\[Category:/g) || []).length;
  return { bytes: Buffer.byteLength(text), words, links, cats };
}

async function fetchBatch(titles) {
  const data = await apiGet({ action: 'query', prop: 'revisions', rvprop: 'content|ids|timestamp', rvslots: 'main', redirects: '1', titles: titles.join('|') });
  const pages = (data.query && data.query.pages) || [];
  const out = []; const missing = [];
  for (const p of pages) {
    if (p.missing || !p.revisions || !p.revisions[0]) { missing.push(p.title || '?'); continue; }
    const text = (p.revisions[0].slots && p.revisions[0].slots.main && p.revisions[0].slots.main.content) || '';
    const m = metrics(text);
    out.push({ t: p.title, id: p.pageid, ts: p.revisions[0].timestamp, ...m, text });
  }
  return { pages: out, missing };
}

async function main() {
  const titles = loadTitles();
  fs.mkdirSync(RAW_DIR, { recursive: true });
  let status = { startedAt: new Date().toISOString(), totalTitles: titles.length, batchSize: BATCH, doneBatches: [], pages: 0, missing: [], batches: Math.ceil(titles.length / BATCH) };
  if (fs.existsSync(STATUS_FILE)) { try { status = { ...status, ...JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8')) }; } catch { /* fresh */ } }
  const done = new Set(status.doneBatches || []);
  const batches = [];
  for (let i = 0; i < titles.length; i += BATCH) batches.push({ idx: batches.length, titles: titles.slice(i, i + BATCH) });
  const todo = batches.filter((b) => !done.has(b.idx));
  console.log(`titles=${titles.length} batches=${batches.length} todo=${todo.length} concurrency=${CONCURRENCY}`);
  const out = fs.createWriteStream(RAW_FILE, { flags: 'a' });
  let next = 0; let completed = 0; let pagesWritten = 0; let missingCount = (status.missing || []).length;
  const t0 = Date.now();
  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= todo.length) return;
      const b = todo[i];
      let result = null; let lastErr = null;
      for (let attempt = 0; attempt < 3 && !result; attempt++) {
        try { result = await fetchBatch(b.titles); } catch (e) { lastErr = e; await sleep(2000 * (attempt + 1)); }
      }
      if (!result) { console.log(`batch ${b.idx} FAILED: ${lastErr && lastErr.message}`); continue; }
      for (const p of result.pages) { out.write(JSON.stringify(p) + '\n'); pagesWritten++; }
      status.missing = (status.missing || []).concat(result.missing);
      status.doneBatches.push(b.idx);
      missingCount += result.missing.length;
      completed++;
      if (completed % 10 === 0 || completed === todo.length) {
        const s = Math.round((Date.now() - t0) / 1000);
        const rate = completed / Math.max(1, s);
        console.log(`batches ${completed}/${todo.length} · pages ${pagesWritten} · missing ${missingCount} · ${s}s (${rate.toFixed(2)} batch/s)`);
        fs.writeFileSync(STATUS_FILE, JSON.stringify({ ...status, pages: (status.pages || 0) + pagesWritten, updatedAt: new Date().toISOString() }, null, 1));
      }
      await sleep(180);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  out.end();
  status.pages = (status.pages || 0) + pagesWritten;
  status.updatedAt = new Date().toISOString();
  status.finishedAt = new Date().toISOString();
  fs.writeFileSync(STATUS_FILE, JSON.stringify(status, null, 1));
  console.log(`DONE pagesWritten=${pagesWritten} totalPages=${status.pages} missing=${status.missing.length} batchesDone=${status.doneBatches.length}/${batches.length} in ${Math.round((Date.now() - t0) / 1000)}s`);
}

main().catch((e) => { console.error('wiki-bulk-fetch failed:', e && e.stack ? e.stack : e); process.exit(1); });
