'use strict';
/**
 * codeforge/metrics.cjs — throughput accounting: lines/sec, chunks/min, time projections
 * for the parallel planner (so "how fast can this spec be written" is a number, not a guess).
 */
const U = require('./util.cjs');

function formatDuration(ms) {
  const n = Number(ms) || 0;
  if (n < 1000) return `${Math.round(n)} ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)} s`;
  if (n < 3600000) return `${Math.floor(n / 60000)}m ${Math.round((n % 60000) / 1000)}s`;
  return `${(n / 3600000).toFixed(2)} h`;
}

function estimateTokens(text) {
  const s = String(text || '');
  return Math.ceil(s.length / 4);
}

function throughput({ lines = 0, chunks = 0, ms = 1, workers = 1 }) {
  const sec = Math.max(0.001, ms / 1000);
  return {
    lines, chunks, ms, workers,
    linesPerSec: Number((lines / sec).toFixed(1)),
    linesPerMin: Math.round((lines / sec) * 60),
    chunksPerMin: Number(((chunks / sec) * 60).toFixed(3)),
    perWorkerLinesPerSec: Number((lines / sec / Math.max(1, workers)).toFixed(1)),
  };
}

/**
 * Project wall time for writing `totalLines` at `maxLines` per chunk with `concurrency` workers,
 * given an average seconds-per-chunk figure (measured from bench or historical runs).
 */
function projectBulkWrite({ totalLines, maxLines = 500, concurrency = 4, secondsPerChunk = 45, overheadSeconds = 10, workers = null }) {
  const chunks = Math.ceil(totalLines / maxLines);
  const w = workers || concurrency;
  const waves = Math.ceil(chunks / w);
  const wallSeconds = waves * (secondsPerChunk + overheadSeconds);
  return {
    chunks, workers: w, waves, secondsPerChunk, overheadSeconds,
    wallSeconds, wallHuman: formatDuration(wallSeconds * 1000),
    effectiveLinesPerSec: Number((totalLines / Math.max(1, wallSeconds)).toFixed(1)),
    sequentialSeconds: chunks * (secondsPerChunk + overheadSeconds),
    speedup: Number((chunks / Math.max(1, waves)).toFixed(2)),
    tokenEstimate: estimateTokens('x'.repeat(totalLines * 32)),
  };
}

function fromState(state) {
  const s = state.state.stats;
  const created = Date.parse(state.state.createdAt) || Date.now();
  const elapsed = Math.max(1, Date.now() - created);
  return { ...throughput({ lines: s.linesWritten, chunks: s.chunksWritten, ms: elapsed, workers: state.state.config.concurrency || 1 }), tasks: state.taskSummary(), files: Object.keys(state.state.files).length, elapsedMs: elapsed, elapsedHuman: formatDuration(elapsed) };
}

/** Simple text bar for CLI output. */
function bar(value, max, width = 20) {
  const ratio = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
  const filled = Math.round(ratio * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

module.exports = { formatDuration, estimateTokens, throughput, projectBulkWrite, fromState, bar };
