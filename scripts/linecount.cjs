#!/usr/bin/env node
'use strict';
/**
 * codeforge line count — counts lines across src/, bin/, scripts/, test/, examples/, bench/.
 *   node scripts/linecount.cjs            summary + per-directory table
 *   node scripts/linecount.cjs --json     machine-readable
 *   node scripts/linecount.cjs --min N    exit 1 when total lines < N
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIRS = ['src', 'bin', 'scripts', 'test', 'examples', 'bench'];
const EXT = new Set(['.cjs', '.js', '.mjs', '.ts', '.tsx', '.jsx']);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === 'out') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out); else if (EXT.has(path.extname(e.name))) out.push(full);
  }
  return out;
}

function countFile(file) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  let code = 0; let comment = 0; let blank = 0; let inBlock = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { blank++; continue; }
    if (inBlock) { comment++; if (line.includes('*/')) inBlock = false; continue; }
    if (line.startsWith('/*')) { comment++; if (!line.includes('*/')) inBlock = true; continue; }
    if (line.startsWith('//')) { comment++; continue; }
    code++;
  }
  return { file, relative: path.relative(ROOT, file).replace(/\\/g, '/'), lines: lines.length, code, comment, blank, bytes: Buffer.byteLength(text) };
}

function tally() {
  const all = []; const byDir = {};
  for (const d of DIRS) {
    const files = walk(path.join(ROOT, d)).map(countFile);
    if (!files.length) continue;
    byDir[d] = { files: files.length, lines: files.reduce((n, f) => n + f.lines, 0), code: files.reduce((n, f) => n + f.code, 0), comment: files.reduce((n, f) => n + f.comment, 0), blank: files.reduce((n, f) => n + f.blank, 0), bytes: files.reduce((n, f) => n + f.bytes, 0) };
    all.push(...files);
  }
  const total = { files: all.length, lines: all.reduce((n, f) => n + f.lines, 0), code: all.reduce((n, f) => n + f.code, 0), comment: all.reduce((n, f) => n + f.comment, 0), blank: all.reduce((n, f) => n + f.blank, 0), bytes: all.reduce((n, f) => n + f.bytes, 0) };
  const largest = all.slice().sort((a, b) => b.lines - a.lines).slice(0, 12).map((f) => ({ file: f.relative, lines: f.lines }));
  return { dirs: byDir, total, largest };
}

function main() {
  const argv = process.argv.slice(2); const t = tally();
  if (argv.includes('--json')) { process.stdout.write(JSON.stringify(t, null, 2) + '\n'); }
  else {
    const pad = (s, n) => String(s).padEnd(n); const num = (s, n) => String(s).padStart(n);
    console.log(pad('directory', 12) + num('files', 7) + num('lines', 9) + num('code', 9) + num('comment', 9) + num('blank', 8) + num('KB', 9));
    for (const [d, v] of Object.entries(t.dirs)) console.log(pad(d, 12) + num(v.files, 7) + num(v.lines, 9) + num(v.code, 9) + num(v.comment, 9) + num(v.blank, 8) + num((v.bytes / 1024).toFixed(1), 9));
    console.log('-'.repeat(64));
    console.log(`${t.total.files} files · ${t.total.lines} total lines · ${t.total.code} code lines · ${t.total.comment} comments · ${t.total.blank} blank · ${(t.total.bytes / 1024).toFixed(1)} KB`);
    console.log('\nLargest files:'); for (const f of t.largest) console.log(`  ${String(f.lines).padStart(5)}  ${f.file}`);
  }
  const minIdx = argv.indexOf('--min');
  if (minIdx >= 0) { const min = Number(argv[minIdx + 1]) || 0; const ok = t.total.lines >= min; console.log(`\nGATE: total lines ${t.total.lines} ${ok ? '>=' : '<'} ${min} → ${ok ? 'PASS' : 'FAIL'} (code lines: ${t.total.code})`); process.exit(ok ? 0 : 1); }
}
main();
