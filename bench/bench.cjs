#!/usr/bin/env node
'use strict';
/**
 * codeforge bench — real throughput measurements (not simulations) for every stage:
 * splitter, single writes, chunked writes, blueprint generation, planner, scheduler parallelism.
 *   node bench/bench.cjs [--json]
 * Uses temp directories and cleans them up. Numbers in the output are measured on this machine.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const U = require(path.join(ROOT, 'src', 'util.cjs'));
const SP = require(path.join(ROOT, 'src', 'splitter.cjs'));
const ST = require(path.join(ROOT, 'src', 'state.cjs'));
const WR = require(path.join(ROOT, 'src', 'writer.cjs'));
const PL = require(path.join(ROOT, 'src', 'planner.cjs'));
const SC = require(path.join(ROOT, 'src', 'scheduler.cjs'));
const MT = require(path.join(ROOT, 'src', 'metrics.cjs'));
const BP = require(path.join(ROOT, 'src', 'blueprints', 'index.cjs'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (s, n) => String(s).padEnd(n);
const num = (s, n) => String(s).padStart(n);
const results = [];

function synthJs(fnCount) {
  const out = [];
  for (let i = 0; i < fnCount; i++) {
    out.push(`export function handler_${i}(request, context) {`);
    out.push(`  const id = request?.params?.id ?? "item-${i}";`);
    out.push(`  if (!id) {`);
    out.push(`    return { ok: false, error: "missing id", code: ${400 + (i % 10)} };`);
    out.push(`  }`);
    out.push(`  const digits = id.replace(/[^0-9]/g, "");`);
    out.push(`  const score = Number(digits || ${i}) * 2 + context?.weight % 7;`);
    out.push(`  return { ok: true, id, score, at: new Date(0).toISOString() };`);
    out.push(`}`);
    out.push('');
  }
  return out.join('\n');
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-bench-'));

  // 1. splitter throughput
  {
    const content = synthJs(800); // ~7200 lines
    const lines = U.countLines(content);
    const rounds = 5; const t0 = process.hrtime.bigint();
    let chunks = 0;
    for (let i = 0; i < rounds; i++) { const r = SP.splitIntoChunks(content, { file: 'src/big.js', maxLines: 500 }); if (!r.verified) throw new Error('split verification failed'); chunks = r.chunkCount; }
    const ms = Number(process.hrtime.bigint() - t0) / 1e6 / rounds;
    results.push({ name: 'splitter (7200-line JS, 500-line chunks)', lines, ms: Number(ms.toFixed(2)), chunks, linesPerSec: Math.round(lines / (ms / 1000)) });
  }

  // 2. blueprint generation throughput
  {
    const ids = BP.listBlueprints().map((b) => b.id);
    const rounds = 30; let lines = 0; let files = 0;
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < rounds; i++) for (const id of ids) { const g = BP.generateBlueprint(id, { name: 'bench' }); lines += g.stats.lines; files += g.stats.files; }
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    results.push({ name: `blueprints x${rounds} (${ids.length} each)`, lines, ms: Number(ms.toFixed(2)), files, linesPerSec: Math.round(lines / (ms / 1000)) });
  }

  // 3. single file writes (100 files, writeMany)
  {
    const root = path.join(tmp, 'single'); fs.mkdirSync(root, { recursive: true });
    const st = ST.open(root);
    const files = {}; let lines = 0; const body = synthJs(10).split('\n'); lines += body.length * 100;
    for (let i = 0; i < 100; i++) files[`src/mod-${i}.js`] = synthJs(10);
    const t0 = process.hrtime.bigint();
    const r = WR.writeMany(root, files, { state: st });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (!r.ok || r.count !== 100) throw new Error('writeMany bench failed: ' + JSON.stringify(r.errors.slice(0, 2)));
    results.push({ name: 'writeMany (100 files)', lines: r.lines, ms: Number(ms.toFixed(2)), files: r.count, linesPerSec: Math.round(r.lines / (ms / 1000)) });
  }

  // 4. chunked write (one big file through the session writer)
  {
    const root = path.join(tmp, 'chunked'); fs.mkdirSync(root, { recursive: true });
    const st = ST.open(root);
    const content = synthJs(500); const lines = U.countLines(content);
    const t0 = process.hrtime.bigint();
    const r = WR.writeChunked(root, 'src/huge.js', content, { state: st, maxChunkLines: 500 });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (!r.ok) throw new Error('chunked write failed: ' + r.error);
    const readBack = fs.readFileSync(path.join(root, 'src', 'huge.js'), 'utf8');
    if (readBack !== content) throw new Error('chunked write content mismatch');
    results.push({ name: 'writeChunked (1 big file, 500-line chunks)', lines, ms: Number(ms.toFixed(2)), chunks: r.chunks, linesPerSec: Math.round(lines / (ms / 1000)) });
  }

  // 5. planner throughput
  {
    const md = 'name: bench-api\nstack: express rest api\n- entity: Task: title:string, done:boolean\n- entity: Project: name:string(unique)\n- entity: Member: role:string\n';
    const rounds = 200; const t0 = process.hrtime.bigint();
    for (let i = 0; i < rounds; i++) PL.buildPlan(md);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    results.push({ name: `buildPlan x${rounds}`, lines: 0, ms: Number(ms.toFixed(2)), opsPerSec: Math.round(rounds / (ms / 1000)) });
  }

  // 6. scheduler parallelism (simulated jobs, async sleep)
  {
    const jobs = Array.from({ length: 24 }, (_, i) => ({ id: `j${i}` }));
    const work = async () => { await sleep(20); return 1; };
    const t0 = process.hrtime.bigint();
    await SC.runQueue(jobs, work, { concurrency: 1 });
    const seqMs = Number(process.hrtime.bigint() - t0) / 1e6;
    const t1 = process.hrtime.bigint();
    const par = await SC.runQueue(jobs, work, { concurrency: 8 });
    const parMs = Number(process.hrtime.bigint() - t1) / 1e6;
    if (!par.ok) throw new Error('parallel queue failed');
    results.push({ name: 'scheduler (24 jobs x 20ms)', lines: 0, ms: Number(parMs.toFixed(2)), sequentialMs: Number(seqMs.toFixed(2)), speedup: Number((seqMs / parMs).toFixed(2)) });
  }

  fs.rmSync(tmp, { recursive: true, force: true });

  // measured projection
  const chunkBench = results.find((r) => r.name.startsWith('writeChunked'));
  const secondsPerChunk = chunkBench && chunkBench.chunks ? (chunkBench.ms / 1000) / chunkBench.chunks : 0.02;
  const projection = MT.projectBulkWrite({ totalLines: 100000, maxLines: 500, concurrency: 8, secondsPerChunk: Number(secondsPerChunk.toFixed(3)) });

  if (process.argv.includes('--json')) {
    process.stdout.write(JSON.stringify({ node: process.version, platform: process.platform, results, projection }, null, 2) + '\n');
    return;
  }
  console.log(`codeforge bench · node ${process.version} · ${process.platform}`);
  for (const r of results) {
    const extras = [r.chunks ? `${r.chunks} chunks` : '', r.files ? `${r.files} files` : '', r.opsPerSec ? `${r.opsPerSec} ops/s` : '', r.speedup ? `speedup ${r.speedup}x (seq ${r.sequentialMs} ms)` : ''].filter(Boolean).join(' · ');
    console.log(`  ${pad(r.name, 44)} ${num(r.lines || '-', 7)} lines  ${num(r.ms, 8)} ms  ${num(r.linesPerSec ? r.linesPerSec + ' lines/s' : '', 14)}  ${extras}`);
  }
  console.log(`\nmeasured chunker: ${secondsPerChunk.toFixed(4)} s per 500-line chunk → 100k-line projection at concurrency 8: ${projection.wallHuman} (${projection.waves} waves, ${projection.effectiveLinesPerSec} lines/s)`);
}

main().catch((e) => { console.error('bench failed:', e && e.stack ? e.stack : e); process.exit(1); });
