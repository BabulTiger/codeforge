'use strict';
/**
 * codeforge/util.cjs — shared primitives: hashing, atomic file writes, safe path join,
 * timing, deterministic ids, line counting, process helpers.
 * Zero dependencies. No network. No secrets.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

/* ------------------------------------------------------------------ text + ids */
function sha256(text) { return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'); }
function shortHash(text, len = 10) { return sha256(text).slice(0, len); }
function normalizeEol(text) { return String(text === undefined || text === null ? '' : text).replace(/\r\n?/g, '\n'); }
function toPosix(p) { return String(p || '').replace(/\\/g, '/'); }
function countLines(text) { const s = String(text === undefined || text === null ? '' : text); if (!s) return 0; return s.split('\n').length - (s.endsWith('\n') ? 1 : 0); }
function byteLength(text) { return Buffer.byteLength(String(text === undefined || text === null ? '' : text), 'utf8'); }
function slug(text) { return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'item'; }
function camel(text) { return String(text || '').replace(/[-_\s]+(.)?/g, (_, c) => (c ? c.toUpperCase() : '')).replace(/^(.)/, (m) => m.toLowerCase()); }
function pascal(text) { const c = camel(text); return c.charAt(0).toUpperCase() + c.slice(1); }
function snake(text) { return String(text || '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[-\s]+/g, '_').toLowerCase(); }
function kebab(text) { return String(text || '').replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[\s_]+/g, '-').toLowerCase(); }
function indent(text, spaces = 2) { const pad = ' '.repeat(spaces); return String(text || '').split('\n').map((l) => (l ? pad + l : l)).join('\n'); }

/* ------------------------------------------------------------------ path safety */
/** Resolve `rel` inside `root`; throws if it escapes. */
function safeJoin(root, rel) {
  const base = path.resolve(root);
  const cleaned = String(rel || '').replace(/^([/\\])+/, '');
  const target = path.resolve(base, cleaned);
  if (target !== base && !target.startsWith(base + path.sep)) throw new Error(`refusing path outside root: ${rel}`);
  return target;
}
function isInside(root, target) {
  const base = path.resolve(root); const t = path.resolve(target);
  return t === base || t.startsWith(base + path.sep);
}

/* ------------------------------------------------------------------ atomic fs */
function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); return dir; }

/** Atomic write: temp file in the same directory + rename. Returns bytes written. */
function atomicWrite(file, content) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const data = normalizeEol(content);
  fs.writeFileSync(tmp, data, 'utf8');
  try { fs.renameSync(tmp, file); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } throw e; }
  return byteLength(data);
}

function readText(file, fallback = null) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return fallback; }
}
function readJson(file, fallback = null) {
  const t = readText(file, null);
  if (t === null) return fallback;
  try { return JSON.parse(t); } catch { return fallback; }
}
function writeJson(file, obj) { return atomicWrite(file, JSON.stringify(obj, null, 2) + '\n'); }
function exists(p) { try { fs.accessSync(p); return true; } catch { return false; } }
function fileHash(file) { try { return sha256(fs.readFileSync(file)); } catch { return null; } }
function statSafe(p) { try { return fs.statSync(p); } catch { return null; } }

/* ------------------------------------------------------------------ timing */
function nowIso() { return new Date().toISOString(); }
function msSince(t0) { return Number((process.hrtime.bigint() - t0) / 1000000n); }
function hrStart() { return process.hrtime.bigint(); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/* ------------------------------------------------------------------ misc */
function uniqueId(prefix = 'id') { return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`; }
function median(arr) { const a = arr.slice().sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : 0; }
function chunkArray(arr, size) { const out = []; for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size)); return out; }
function clampInt(v, lo, hi, dflt) { const n = Number(v); if (!Number.isFinite(n)) return dflt; return Math.max(lo, Math.min(hi, Math.round(n))); }
function escapeRegex(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function truncate(s, n) { s = String(s === undefined || s === null ? '' : s); return s.length <= n ? s : s.slice(0, n - 1) + '…'; }
function tempDir(prefix = 'codeforge-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ } }
function listFiles(dir, opts = {}) {
  const out = [];
  if (!exists(dir)) return out;
  const skip = new Set(opts.skip || ['node_modules', '.git', '.forge']);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, opts));
    else if (!opts.ext || opts.ext.some((e) => entry.name.endsWith(e))) out.push(full);
  }
  return out;
}

/** Run a shell command with timeout + output capture. Never throws; returns { ok, code, stdout, stderr, ms, timedOut }. */
function runCommand(command, opts = {}) {
  const { spawnSync } = require('child_process');
  const t0 = hrStart();
  const res = spawnSync(command, { cwd: opts.cwd || process.cwd(), shell: true, encoding: 'utf8', timeout: opts.timeoutMs || 60000, maxBuffer: opts.maxBuffer || 16 * 1024 * 1024, env: { ...process.env, ...(opts.env || {}) } });
  const ms = msSince(t0);
  const timedOut = !!(res.error && res.error.code === 'ETIMEDOUT');
  return { ok: res.status === 0 && !timedOut, code: res.status === null ? -1 : res.status, stdout: String(res.stdout || ''), stderr: String(res.stderr || '') + (res.error && !timedOut ? String(res.error.message || '') : ''), ms, timedOut };
}

module.exports = {
  sha256, shortHash, normalizeEol, toPosix, countLines, byteLength, slug, camel, pascal, snake, kebab, indent,
  safeJoin, isInside, ensureDir, atomicWrite, readText, readJson, writeJson, exists, fileHash, statSafe,
  nowIso, msSince, hrStart, sleep, uniqueId, median, chunkArray, clampInt, escapeRegex, truncate, tempDir, rmrf, listFiles, runCommand,
};
