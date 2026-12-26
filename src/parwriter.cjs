'use strict';
/**
 * codeforge/parwriter.cjs — parallel multi-file writer (the "write 3,000+ lines per file, many files at once" engine).
 *
 *   const { writeFilesParallel } = require('./parwriter.cjs');
 *   const r = await writeFilesParallel(root, { 'src/a.js': contentA, 'src/b.js': contentB }, { concurrency: 8, maxChunkLines: 3000 });
 *
 * Design:
 *   - one async worker per active file (worker pool of `concurrency`); a file is owned by exactly one worker
 *   - each file is split at safe language boundaries into chunks <= maxChunkLines (default 500, up to 5000)
 *   - chunks are written sequentially into `.forge/tmp/<sid>.part` through a file handle (no per-chunk state saves)
 *   - finalize = reassembly hash + line count verify -> atomic rename -> batch ledger update (one state.save at the end)
 *   - a failing file never blocks other files: errors are collected per file, part files are cleaned up
 *   - honours `only` (substring allow-list), `noOverwrite`, `force` (overwrite tampered hash guard off)
 *   - every target path goes through safeJoin (traversal guard)
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const U = require('./util.cjs');
const SP = require('./splitter.cjs');

const RENAME_RETRIES = 4;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

function normalizeList(files) {
  if (Array.isArray(files)) return files.map((f) => ({ path: U.toPosix(f.path || f.rel || f.file || ''), content: f.content === undefined ? '' : String(f.content) }));
  return Object.entries(files || {}).map(([p, content]) => ({ path: U.toPosix(p), content: content === undefined ? '' : String(content) }));
}

/** Atomic rename with transient-failure retries (Windows AV / indexers can hold a handle briefly). */
async function renameWithRetry(from, to) {
  let lastErr = null;
  for (let attempt = 0; attempt < RENAME_RETRIES; attempt++) {
    try { await fsp.rename(from, to); return; }
    catch (e) {
      lastErr = e;
      if (e && (e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES')) { await sleepMs(15 * (attempt + 1)); continue; }
      throw e;
    }
  }
  throw lastErr;
}

async function writeOne(root, state, item, opts, tmpDir) {
  const t0 = Date.now();
  const rel = item.path;
  if (!rel) throw new Error('missing path');
  const abs = U.safeJoin(root, rel);
  if (opts.noOverwrite && U.exists(abs)) return { skipped: true, path: rel };
  if (opts.only && !opts.only.some((o) => rel.includes(o))) return { skipped: true, path: rel };

  const content = U.normalizeEol(item.content);
  const lines = U.countLines(content);
  const bytes = U.byteLength(content);
  const hash = U.sha256(content);
  const maxLines = opts.maxChunkLines;
  const split = SP.splitIntoChunks(content, { file: rel, maxLines });
  if (!split.verified) throw new Error('splitter reassembly verification failed');
  const chunks = split.chunkCount;

  const sid = `pw_${process.pid.toString(36)}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const part = path.join(tmpDir, `${sid}.part`);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.mkdir(tmpDir, { recursive: true });

  if (chunks === 1) {
    await fsp.writeFile(part, content, 'utf8');
  } else {
    const fh = await fsp.open(part, 'w');
    try {
      for (const ch of split.chunks) await fh.appendFile(ch.content, 'utf8');
    } finally { await fh.close(); }
  }

  // verify the assembled part before it can replace the target
  const written = await fsp.readFile(part, 'utf8');
  const writtenHash = U.sha256(written);
  if (writtenHash !== hash) { try { await fsp.unlink(part); } catch { /* ignore */ } throw new Error(`hash mismatch after assembly (${rel})`); }
  if (U.countLines(written) !== lines) { try { await fsp.unlink(part); } catch { /* ignore */ } throw new Error(`line count mismatch after assembly (${rel})`); }

  await renameWithRetry(part, abs);
  return { skipped: false, entry: { path: rel, hash, lines, bytes, chunks, ms: Date.now() - t0 } };
}

/**
 * Write many files in parallel through the crash-safe pipeline.
 * @param {string} root workspace directory
 * @param {object|Array} files map {rel: content} or [{path, content}]
 * @param {object} [opts] { state?, concurrency?, maxChunkLines?, only?, noOverwrite?, force?, taskId?, onFile? }
 */
async function writeFilesParallel(root, files, opts = {}) {
  const t0 = Date.now();
  const state = opts.state || require('./state.cjs').open(root);
  const concurrency = U.clampInt(opts.concurrency, 1, 64, 8);
  const maxChunkLines = U.clampInt(opts.maxChunkLines, 50, 5000, state.state.config.maxChunkLines || 500);
  const tmpDir = path.join(state.dir, 'tmp');
  const list = normalizeList(files);
  const results = new Array(list.length);
  const done = [];
  const skipped = [];
  const failed = [];
  let next = 0;

  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= list.length) break;
      const item = list[i];
      try {
        const r = await writeOne(root, state, item, { ...opts, maxChunkLines }, tmpDir);
        results[i] = r;
        if (r.skipped) skipped.push(item.path);
        else { done.push(r.entry); if (opts.onFile) { try { opts.onFile(r.entry); } catch { /* listener errors must not fail the write */ } } }
      } catch (e) {
        const err = { path: item.path, error: e && e.message ? e.message : String(e) };
        results[i] = { failed: true, ...err };
        failed.push(err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, list.length)) }, worker));

  // batch ledger + stats update: a single atomic state.save() for the whole batch
  if (done.length) {
    const now = U.nowIso();
    for (const e of done) {
      state.state.files[e.path] = { path: e.path, hash: e.hash, lines: e.lines, bytes: e.bytes, taskId: opts.taskId || null, chunks: e.chunks, writtenAt: now, verified: true };
    }
    const totalChunks = done.reduce((n, e) => n + e.chunks, 0);
    const totalLines = done.reduce((n, e) => n + e.lines, 0);
    const totalBytes = done.reduce((n, e) => n + e.bytes, 0);
    const st = state.state.stats;
    st.chunksWritten = (st.chunksWritten || 0) + totalChunks;
    st.linesWritten = (st.linesWritten || 0) + totalLines;
    st.bytesWritten = (st.bytesWritten || 0) + totalBytes;
    state.log('write:parallel', { files: done.length, lines: totalLines, chunks: totalChunks, failed: failed.length });
    state.save();
  }

  const ms = Date.now() - t0;
  const lines = done.reduce((n, e) => n + e.lines, 0);
  const bytes = done.reduce((n, e) => n + e.bytes, 0);
  const chunks = done.reduce((n, e) => n + e.chunks, 0);
  const slowest = done.reduce((m, e) => Math.max(m, e.ms), 0);
  return {
    ok: failed.length === 0,
    total: list.length,
    count: done.length,
    skipped,
    failed,
    files: done,
    lines,
    bytes,
    chunks,
    workers: Math.min(concurrency, Math.max(1, list.length)),
    maxChunkLines,
    ms,
    slowestFileMs: slowest,
    linesPerSec: Number((lines / Math.max(0.001, ms / 1000)).toFixed(1)),
    filesPerSec: Number((done.length / Math.max(0.001, ms / 1000)).toFixed(1)),
  };
}

module.exports = { writeFilesParallel, renameWithRetry, normalizeList };
