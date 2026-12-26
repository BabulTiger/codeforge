const test = require('node:test');
const assert = require('node:assert/strict');
const MT = require('../src/metrics.cjs');

test('formatDuration', () => {
  assert.strictEqual(MT.formatDuration(0), '0 ms');
  assert.strictEqual(MT.formatDuration(500), '500 ms');
  assert.strictEqual(MT.formatDuration(1500), '1.5 s');
  assert.strictEqual(MT.formatDuration(60000), '1m 0s');
  assert.strictEqual(MT.formatDuration(1375000), '22m 55s');
  assert.strictEqual(MT.formatDuration(7200000), '2.00 h');
});

test('estimateTokens', () => {
  assert.strictEqual(MT.estimateTokens('abcdefgh'), 2);
  assert.strictEqual(MT.estimateTokens(''), 0);
});

test('throughput', () => {
  const t = MT.throughput({ lines: 1000, chunks: 2, ms: 2000, workers: 2 });
  assert.strictEqual(t.linesPerSec, 500);
  assert.strictEqual(t.linesPerMin, 30000);
  assert.strictEqual(t.chunksPerMin, 60);
  assert.strictEqual(t.perWorkerLinesPerSec, 250);
});

test('projectBulkWrite', () => {
  const p = MT.projectBulkWrite({
    totalLines: 100000,
    maxLines: 500,
    concurrency: 8,
    secondsPerChunk: 45,
  });
  assert.strictEqual(p.chunks, 200);
  assert.strictEqual(p.workers, 8);
  assert.strictEqual(p.waves, 25);
  assert.strictEqual(p.wallSeconds, 1375);
  assert.strictEqual(p.wallHuman, '22m 55s');
  assert.strictEqual(p.sequentialSeconds, 11000);
  assert.strictEqual(p.speedup, 8);
  assert.strictEqual(p.effectiveLinesPerSec, 72.7);
});

test('bar', () => {
  assert.strictEqual(MT.bar(5, 10, 10), '█████░░░░░');
  assert.strictEqual(MT.bar(20, 10, 4), '████');
  assert.strictEqual(MT.bar(5, 0, 4), '░░░░');
});
