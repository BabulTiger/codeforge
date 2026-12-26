#!/usr/bin/env node
'use strict';
/**
 * chunk-demo — shows how codeforge writes a 1,000+ line file safely in ≤maxLines chunks
 * while a provider connection may drop between chunks.
 *
 *   1. synthesize a large JS module (~1,200 lines)
 *   2. ask the splitter for safe chunk boundaries (verified byte-identical reassembly)
 *   3. simulate an interrupted session (write chunk 0, "crash", resume from state)
 *   4. finish the session → hash + line-count verified atomic rename
 *   5. re-open the workspace state to prove the session was cleaned up
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const U = require('../src/util.cjs');
const SP = require('../src/splitter.cjs');
const ST = require('../src/state.cjs');
const WR = require('../src/writer.cjs');

function synth(fnCount) {
  const out = ['// generated module for the chunk demo'];
  for (let i = 0; i < fnCount; i++) {
    out.push(`export function compute_${i}(input) {`);
    out.push(`  const base = Number(input?.base ?? ${i});`);
    out.push(`  const scaled = base * ${(i % 7) + 2} + ${i};`);
    out.push(`  if (scaled > 1000) {`);
    out.push(`    return { ok: false, value: scaled, reason: "too large" };`);
    out.push(`  }`);
    out.push(`  return { ok: true, value: scaled, tag: "fn-${i}" };`);
    out.push(`}`);
    out.push('');
  }
  return out.join('\n');
}

function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-chunk-demo-'));
  const content = synth(150); // ~1200 lines
  const totalLines = U.countLines(content);
  console.log(`source: ${totalLines} lines · ${U.byteLength(content)} bytes · sha256 ${U.sha256(content).slice(0, 16)}…`);

  // 2. split plan
  const split = SP.splitIntoChunks(content, { file: 'src/generated.js', maxLines: 250 });
  console.log(`splitter: ${split.chunkCount} chunks (≤250 lines) · verified=${split.verified} · language=${split.language}`);
  for (const c of split.chunks) console.log(`  chunk ${c.index}: lines ${c.startLine}-${c.endLine} (${c.lines} lines) reason=${c.reason}`);

  // 3. interrupted session
  const state = ST.open(root, { project: { name: 'chunk-demo' } });
  const begin = WR.beginWrite(root, 'src/generated.js', { state, expectedLines: split.totalLines, expectedHash: split.hash, maxChunkLines: 250 });
  const first = WR.writeChunk(root, begin.sessionId, split.chunks[0].content, { state });
  console.log(`\nsession ${begin.sessionId}: chunk 0 written (${first.linesInChunk} lines), simulating crash…`);

  // resume from persisted state
  const reopened = ST.open(root);
  const info = WR.resumeInfo(root, begin.sessionId, { state: reopened });
  console.log(`resume: nextIndex=${info.nextIndex} linesSoFar=${info.linesSoFar}/${info.expectedLines} status=${info.status}`);

  // 4. finish remaining chunks
  let last = first;
  for (const c of split.chunks.slice(info.nextIndex)) {
    last = WR.writeChunk(root, begin.sessionId, c.content, { state: reopened, index: c.index, last: c.index === split.chunks.length - 1 });
  }
  console.log(`finalize: ok=${last.ok} done=${last.done} chunks=${last.chunks} lines=${last.lines} hashMatch=${last.hash === split.hash}`);
  const onDisk = fs.readFileSync(path.join(root, 'src', 'generated.js'), 'utf8');
  console.log(`on disk: byte-identical=${onDisk === content} · ledger chunks=${reopened.state.files['src/generated.js'].chunks}`);

  // 5. cleanup check + syntax proof
  const after = ST.open(root);
  console.log(`state after: pendingWrites=${Object.keys(after.state.writes).length} · tmp files=${fs.existsSync(path.join(root, '.forge', 'tmp')) ? fs.readdirSync(path.join(root, '.forge', 'tmp')).length : 0}`);
  const check = U.runCommand(`node --check "${path.join(root, 'src', 'generated.js')}"`);
  console.log(`node --check: ${check.ok ? 'PASS' : 'FAIL'}`);
  fs.rmSync(root, { recursive: true, force: true });
  process.exitCode = last.ok && onDisk === content && check.ok ? 0 : 1;
}

main();
