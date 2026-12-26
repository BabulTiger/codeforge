'use strict';
/**
 * codeforge/writer.cjs — crash-safe file writes for code generators and agents.
 *
 *  - writeFile():         one atomic write (temp + rename), optional hash guard, ledger entry.
 *  - beginWrite():        start a chunked session for a large file (parts land in .forge/tmp/<sid>.part).
 *  - writeChunk():        append chunk N to the session; on the final chunk, verify + atomic finalize.
 *  - finalizeWrite():     (implicit) validates expected line count / hash, moves part → target, records ledger.
 *  - abortWrite():        discard a session and its partial file.
 *  - resumeInfo():        where an interrupted session stands (chunks done, lines so far).
 *  - writeChunked():      convenience: split content with splitter and write every chunk in order.
 *
 * Guarantees: a failed or interrupted write never leaves a half-written target file; re-running
 * the same session id continues from the last committed chunk.
 */
const path = require('path');
const fs = require('fs');
const U = require('./util.cjs');
const { splitIntoChunks, detectLanguage } = require('./splitter.cjs');

function tmpDir(state) { return path.join(state.dir, 'tmp'); }

/* ------------------------------------------------------------------ single write */
function writeFile(root, rel, content, opts = {}) {
  const state = opts.state || null;
  const abs = U.safeJoin(root, rel);
  const guard = opts.expectedHash;
  if (guard) {
    const cur = U.fileHash(abs);
    if (cur !== guard && !opts.force) return { ok: false, error: 'conflict: file changed since last read', path: rel, expectedHash: guard, currentHash: cur };
  }
  const text = U.normalizeEol(content);
  const lines = U.countLines(text);
  if (opts.maxLines && lines > opts.maxLines && !opts.allowOversize) {
    return { ok: false, error: `content has ${lines} lines (> ${opts.maxLines}); use chunked write`, path: rel, lines };
  }
  if (opts.dryRun) return { ok: true, dryRun: true, path: rel, lines, bytes: U.byteLength(text), hash: U.sha256(text) };
  const bytes = U.atomicWrite(abs, text);
  const hash = U.sha256(text);
  if (state) { state.addStats({ chunksWritten: 1, linesWritten: lines, bytesWritten: bytes }); state.recordFile(rel, { taskId: opts.taskId, chunks: 1, verified: true }); }
  return { ok: true, path: rel, abs, lines, bytes, hash, mode: 'single' };
}

/* ------------------------------------------------------------------ chunked write sessions */
function beginWrite(root, rel, opts = {}) {
  const state = opts.state || require('./state.cjs').open(root);
  const abs = U.safeJoin(root, rel);
  // snapshot the current target so finalize can detect external edits made while chunks were written.
  // (expectedHash is the hash of the FULL content and is verified at finalize; expectedCurrentHash guards the target.)
  const baseHash = U.fileHash(abs) || null;
  if (opts.expectedCurrentHash && !opts.force && baseHash !== opts.expectedCurrentHash) {
    return { ok: false, error: 'conflict: file changed since last read', path: rel, expectedHash: opts.expectedCurrentHash, currentHash: baseHash };
  }
  const sessionId = opts.sessionId || U.uniqueId('wr');
  U.ensureDir(tmpDir(state));
  const partPath = path.join(tmpDir(state), `${sessionId}.part`);
  try { fs.unlinkSync(partPath); } catch { /* fresh */ }
  fs.writeFileSync(partPath, '', 'utf8');
  const session = {
    sessionId, rel: U.toPosix(rel), abs, partPath, baseHash, createdAt: U.nowIso(), status: 'open',
    expectedLines: opts.expectedLines === undefined ? null : Number(opts.expectedLines),
    expectedHash: opts.expectedHash || null, maxChunkLines: Number(opts.maxChunkLines) || 500,
    nextIndex: 0, chunksDone: 0, linesSoFar: 0, bytesSoFar: 0, taskId: opts.taskId || null, language: opts.language || detectLanguage(rel, ''),
  };
  state.setWrite(sessionId, session);
  state.log('write:begin', { sessionId, path: session.rel, expectedLines: session.expectedLines });
  return { ok: true, sessionId, path: session.rel, partPath };
}

function resumeInfo(root, sessionId, opts = {}) {
  const state = opts.state || require('./state.cjs').open(root);
  const s = state.getWrite(sessionId);
  if (!s) return { ok: false, error: `unknown write session: ${sessionId}` };
  const sizeOnDisk = U.statSafe(s.partPath) ? U.statSafe(s.partPath).size : 0;
  const partial = U.readText(s.partPath, '');
  return { ok: true, sessionId, path: s.rel, status: s.status, nextIndex: s.nextIndex, chunksDone: s.chunksDone, linesSoFar: U.countLines(partial), bytesSoFar: sizeOnDisk, expectedLines: s.expectedLines, maxChunkLines: s.maxChunkLines };
}

/** Append chunk `index` (must equal session.nextIndex) and finalize when `last` is true. */
function writeChunk(root, sessionId, content, opts = {}) {
  const state = opts.state || require('./state.cjs').open(root);
  const s = state.getWrite(sessionId);
  if (!s) return { ok: false, error: `unknown write session: ${sessionId}` };
  if (s.status !== 'open') return { ok: false, error: `session ${sessionId} is ${s.status}` };
  const index = opts.index === undefined ? s.nextIndex : Number(opts.index);
  if (index !== s.nextIndex) return { ok: false, error: `out-of-order chunk: expected index ${s.nextIndex}, got ${index}`, expectedIndex: s.nextIndex };
  const text = U.normalizeEol(content);
  const lines = U.countLines(text);
  if (lines > s.maxChunkLines && !opts.allowOversize) return { ok: false, error: `chunk has ${lines} lines (limit ${s.maxChunkLines}) — split further`, lines, limit: s.maxChunkLines };
  fs.appendFileSync(s.partPath, text, 'utf8');
  s.nextIndex = index + 1;
  s.chunksDone = s.nextIndex;
  s.linesSoFar = U.countLines(U.readText(s.partPath, ''));
  s.bytesSoFar = U.statSafe(s.partPath) ? U.statSafe(s.partPath).size : 0;
  const last = opts.last === true || (s.expectedLines !== null && s.linesSoFar >= s.expectedLines && opts.autoFinalize !== false);
  state.setWrite(sessionId, s);
  state.addStats({ chunksWritten: 1, linesWritten: lines, bytesWritten: U.byteLength(text) });
  if (!last) return { ok: true, done: false, sessionId, chunkIndex: index, linesInChunk: lines, chunksDone: s.chunksDone, linesSoFar: s.linesSoFar };
  return finalizeWrite(root, sessionId, { state });
}

function finalizeWrite(root, sessionId, opts = {}) {
  const state = opts.state || require('./state.cjs').open(root);
  const s = state.getWrite(sessionId);
  if (!s) return { ok: false, error: `unknown write session: ${sessionId}` };
  const content = U.readText(s.partPath, '');
  const lines = U.countLines(content);
  const hash = U.sha256(content);
  if (s.expectedLines !== null && lines !== s.expectedLines && !opts.allowMismatch) {
    return { ok: false, error: `line mismatch: expected ${s.expectedLines}, wrote ${lines}`, sessionId, lines, expectedLines: s.expectedLines };
  }
  if (s.expectedHash && hash !== s.expectedHash && !opts.allowMismatch) {
    return { ok: false, error: 'hash mismatch: assembled content differs from expected', sessionId, hash, expectedHash: s.expectedHash };
  }
  if (opts.dryRun) return { ok: true, dryRun: true, sessionId, path: s.rel, lines, bytes: U.byteLength(content), hash, chunks: s.chunksDone };
  // verify the target has not been modified by someone else while we were writing
  const currentTargetHash = U.fileHash(s.abs) || null;
  if (s.baseHash !== undefined && (currentTargetHash || null) !== (s.baseHash || null) && !opts.force) {
    return { ok: false, error: 'conflict: target changed while chunks were being written', sessionId, path: s.rel };
  }
  U.atomicWrite(s.abs, content);
  state.recordFile(s.rel, { taskId: s.taskId, chunks: s.chunksDone, verified: true });
  s.status = 'done';
  state.setWrite(sessionId, s);
  state.clearWrite(sessionId);
  try { fs.unlinkSync(s.partPath); } catch { /* ignore */ }
  state.log('write:done', { sessionId, path: s.rel, lines, chunks: s.chunksDone });
  return { ok: true, done: true, sessionId, path: s.rel, abs: s.abs, lines, bytes: U.byteLength(content), hash, chunks: s.chunksDone, mode: 'chunked' };
}

function abortWrite(root, sessionId, opts = {}) {
  const state = opts.state || require('./state.cjs').open(root);
  const s = state.getWrite(sessionId);
  if (!s) return { ok: false, error: `unknown write session: ${sessionId}` };
  try { fs.unlinkSync(s.partPath); } catch { /* ignore */ }
  state.clearWrite(sessionId);
  state.log('write:abort', { sessionId, path: s.rel });
  return { ok: true, aborted: sessionId };
}

function listWrites(root, opts = {}) {
  const state = opts.state || require('./state.cjs').open(root);
  return Object.values(state.state.writes).map((s) => ({ sessionId: s.sessionId, path: s.rel, chunksDone: s.chunksDone, linesSoFar: s.linesSoFar, expectedLines: s.expectedLines, status: s.status, createdAt: s.createdAt }));
}

/** Split `content` and write it through a chunked session in one call (used by blueprints + tests). */
function writeChunked(root, rel, content, opts = {}) {
  const state = opts.state || require('./state.cjs').open(root);
  const split = splitIntoChunks(content, { maxLines: opts.maxChunkLines || 500, language: opts.language, file: rel });
  if (split.chunkCount === 1) {
    const r = writeFile(root, rel, content, { ...opts, state });
    return { ...r, chunks: 1, chunked: false };
  }
  const begin = beginWrite(root, rel, { state, taskId: opts.taskId, expectedLines: split.totalLines, maxChunkLines: opts.maxChunkLines || 500, language: split.language, sessionId: opts.sessionId, force: opts.force });
  if (!begin.ok) return begin;
  let last = null;
  for (const c of split.chunks) {
    last = writeChunk(root, begin.sessionId, c.content, { state, last: c.index === split.chunkCount - 1, allowOversize: true });
    if (!last.ok) return last;
  }
  return { ...last, chunked: true, totalLines: split.totalLines };
}

/** Write a file map (array or {path: content}) atomically, honouring an optional allow-list and size limits. */
function writeMany(root, files, opts = {}) {
  const state = opts.state || null;
  const list = Array.isArray(files) ? files : Object.entries(files).map(([p, content]) => ({ path: p, content }));
  const written = []; const skipped = []; const errors = [];
  for (const f of list) {
    const rel = f.path || f.rel || f.file;
    if (!rel) { errors.push({ error: 'missing path' }); continue; }
    try {
      if (opts.only && !opts.only.some((o) => U.toPosix(rel).includes(o))) { skipped.push(rel); continue; }
      const target = U.safeJoin(root, rel);
      if (opts.noOverwrite && U.exists(target)) { skipped.push(rel); continue; }
      const r = writeFile(root, rel, f.content, { state, taskId: opts.taskId, expectedHash: opts.expectedHashes ? opts.expectedHashes[rel] : undefined, force: opts.force });
      if (r.ok) { written.push({ path: rel, lines: r.lines, bytes: r.bytes }); if (opts.onFile) opts.onFile(r); } else { skipped.push(rel); errors.push(r); }
    } catch (e) { errors.push({ path: rel, error: e.message }); }
  }
  return { ok: errors.length === 0, written, skipped, errors, count: written.length, lines: written.reduce((n, w) => n + w.lines, 0) };
}

module.exports = { writeFile, beginWrite, writeChunk, finalizeWrite, abortWrite, resumeInfo, listWrites, writeChunked, writeMany };
