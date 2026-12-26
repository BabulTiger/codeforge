#!/usr/bin/env node
'use strict';
/**
 * codeforge bench-parallel — proves the parallel writer at scale (real disk writes, real hashing, real verification).
 *
 *   1. 100,000 lines across 200 files (500 lines each) with 8 workers
 *   2. the same 100,000 lines with 1 worker (sequential baseline → speedup)
 *   3. one 3,000-line file in a single chunk
 *   4. one 10,000-line file split into safe chunks with maxChunkLines 2500
 *
 * Every file is assembled in .forge/tmp, sha256 + line-count verified, atomically renamed and recorded.
 *   node bench/bench-parallel.cjs [--json]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PW = require(path.join(ROOT, 'src', 'parwriter.cjs'));
const ST = require(path.join(ROOT, 'src', 'state.cjs'));
const U = require(path.join(ROOT, 'src', 'util.cjs'));

function synthFile(fileIndex, lines) {
  const out = [];
  for (let j = 0; j < lines; j++) out.push(`export const v_${fileIndex}_${j} = ${j};`);
  return out.join('\n') + '\n';
}
function bigFile(lines) {
  const out = [];
  for (let j = 0; j < lines; j++) out.push(`export function fn${j}(x) {\n  if (x > ${j}) {\n    return x + ${j};\n  }\n  return ${j};\n}\n`);
  return out.join('\n');
}

async function runCase(label, root, files, opts) {
  const t0 = Date.now();
  const r = await PW.writeFilesParallel(root, files, opts);
  const wall = Date.now() - t0;
  if (!r.ok) throw new Error(`${label} failed: ${JSON.stringify(r.failed.slice(0, 2))}`);
  return { label, files: r.count, lines: r.lines, chunks: r.chunks, workers: r.workers, wallMs: wall, linesPerSec: Math.round(r.lines / Math.max(0.001, wall / 1000)), bytes: r.bytes };
}

async function main() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-bench-parallel-'));
  const rows = [];
  try {
    // 1. 100k lines, 200 files x 500 lines, 8 workers
    {
      const root = path.join(base, 'p100k-8'); fs.mkdirSync(root, { recursive: true });
      const files = {};
      for (let i = 0; i < 200; i++) files[`src/mod-${String(i).padStart(3, '0')}.js`] = synthFile(i, 500);
      rows.push(await runCase('100k lines · 200 files × 500 · 8 workers', root, files, { concurrency: 8, maxChunkLines: 500 }));
      // sanity: a sample file on disk has exactly 500 lines
      const sample = fs.readFileSync(path.join(root, 'src', 'mod-100.js'), 'utf8');
      if (U.countLines(sample) !== 500) throw new Error('sample line count mismatch');
    }
    // 2. same 100k lines, 1 worker (sequential baseline)
    {
      const root = path.join(base, 'p100k-1'); fs.mkdirSync(root, { recursive: true });
      const files = {};
      for (let i = 0; i < 200; i++) files[`src/mod-${String(i).padStart(3, '0')}.js`] = synthFile(i, 500);
      rows.push(await runCase('100k lines · 200 files × 500 · 1 worker', root, files, { concurrency: 1, maxChunkLines: 500 }));
    }
    // 3. single 3,000-line file in one chunk
    {
      const root = path.join(base, 'one3k'); fs.mkdirSync(root, { recursive: true });
      rows.push(await runCase('single file · 3,000 lines · 1 chunk', root, { 'src/big3000.js': synthFile(0, 3000) }, { concurrency: 1, maxChunkLines: 3000 }));
    }
    // 4. single 10,000-line file split into chunks of 2,500
    {
      const root = path.join(base, 'one10k'); fs.mkdirSync(root, { recursive: true });
      rows.push(await runCase('single file · 10,000 lines · 2,500-line chunks', root, { 'src/big10000.js': synthFile(0, 10000) }, { concurrency: 1, maxChunkLines: 2500 }));
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }

  const par = rows[0]; const seq = rows[1];
  const speedup = Number((seq.wallMs / Math.max(1, par.wallMs)).toFixed(2));
  if (process.argv.includes('--json')) {
    process.stdout.write(JSON.stringify({ node: process.version, platform: process.platform, rows, speedup, ts: new Date().toISOString() }, null, 2) + '\n');
    return;
  }
  console.log(`codeforge bench-parallel · node ${process.version} · ${process.platform}`);
  for (const r of rows) {
    console.log(`  ${r.label.padEnd(46)} ${String(r.files).padStart(4)} files  ${String(r.lines).padStart(7)} lines  ${String(r.chunks).padStart(4)} chunks  ${String(r.wallMs).padStart(6)} ms  ${String(r.linesPerSec).padStart(9)} lines/s`);
  }
  console.log(`\nparallel speedup (8 workers vs 1) on 100,000 lines: ${speedup}x  (seq ${seq.wallMs} ms → par ${par.wallMs} ms)`);
  console.log(`engine-side: 100,000 lines written, hashed, verified and renamed in ${par.wallMs} ms → ${par.linesPerSec.toLocaleString('en-US')} lines/s`);
}

main().catch((e) => { console.error('bench-parallel failed:', e && e.stack ? e.stack : e); process.exit(1); });
