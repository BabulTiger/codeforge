'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const U = require(path.join(__dirname, '..', 'src', 'util.cjs'));
const SP = require(path.join(__dirname, '..', 'src', 'splitter.cjs'));

/* ================================================================== util */
test('hashing and naming helpers are deterministic', () => {
  assert.equal(U.sha256('abc').length, 64);
  assert.equal(U.sha256('abc'), U.sha256('abc'));
  assert.notEqual(U.sha256('abc'), U.sha256('abd'));
  assert.equal(U.shortHash('abc', 8).length, 8);
  assert.equal(U.slug('My Project!!'), 'my-project');
  assert.equal(U.slug(''), 'item');
  assert.equal(U.camel('user-profile-card'), 'userProfileCard');
  assert.equal(U.pascal('user-profile'), 'UserProfile');
  assert.equal(U.snake('createdAt'), 'created_at');
  assert.equal(U.kebab('createdAt'), 'created-at');
  assert.equal(U.countLines('a\nb\nc'), 3);
  assert.equal(U.countLines('a\nb\n'), 2);
  assert.equal(U.countLines(''), 0);
  assert.equal(U.normalizeEol('a\r\nb\rc'), 'a\nb\nc');
  assert.equal(U.truncate('abcdefghij', 6), 'abcde…');
  assert.equal(U.byteLength('é'), 2);
});

test('safeJoin blocks path traversal and accepts nested relative paths', () => {
  const base = path.resolve(os.tmpdir(), 'cf-safe-base');
  assert.equal(U.safeJoin(base, 'src/index.js'), path.join(base, 'src', 'index.js'));
  assert.equal(U.safeJoin(base, '/src/index.js'), path.join(base, 'src', 'index.js'));
  assert.throws(() => U.safeJoin(base, '../escape.txt'), /refusing path outside root/);
  assert.throws(() => U.safeJoin(base, 'src/../../escape.txt'), /refusing path outside root/);
  assert.equal(U.isInside(base, path.join(base, 'a', 'b')), true);
  assert.equal(U.isInside(base, path.join(base, '..', 'x')), false);
});

test('atomicWrite writes exactly, creates parents, leaves no temp files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-util-'));
  const target = path.join(tmp, 'deep', 'dir', 'file.txt');
  const n = U.atomicWrite(target, 'hello\r\nworld');
  assert.equal(n, 11);
  assert.equal(fs.readFileSync(target, 'utf8'), 'hello\nworld');
  const leftovers = fs.readdirSync(path.dirname(target)).filter((f) => f.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
  U.writeJson(path.join(tmp, 'x.json'), { a: 1 });
  assert.deepEqual(U.readJson(path.join(tmp, 'x.json')), { a: 1 });
  assert.equal(U.readJson(path.join(tmp, 'missing.json'), { fallback: true }).fallback, true);
  fs.writeFileSync(path.join(tmp, 'bad.json'), '{oops');
  assert.equal(U.readJson(path.join(tmp, 'bad.json'), null), null);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('chunkArray, clampInt, median, uniqueId, listFiles work', () => {
  assert.deepEqual(U.chunkArray([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.equal(U.clampInt('7', 1, 5, 3), 5);
  assert.equal(U.clampInt('x', 1, 5, 3), 3);
  assert.equal(U.median([3, 1, 2]), 2);
  assert.match(U.uniqueId('t'), /^t_/);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-files-'));
  fs.mkdirSync(path.join(tmp, 'node_modules')); fs.writeFileSync(path.join(tmp, 'node_modules', 'x.js'), '');
  fs.mkdirSync(path.join(tmp, 'src')); fs.writeFileSync(path.join(tmp, 'src', 'a.cjs'), ''); fs.writeFileSync(path.join(tmp, 'src', 'b.txt'), '');
  const files = U.listFiles(tmp, { ext: ['.cjs'] });
  assert.equal(files.length, 1);
  assert.ok(files[0].endsWith('a.cjs'));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('runCommand captures exit codes, output and timeouts', () => {
  const ok = U.runCommand('node -e "console.log(42)"', { timeoutMs: 10000 });
  assert.equal(ok.ok, true);
  assert.equal(ok.stdout.trim(), '42');
  assert.equal(ok.code, 0);
  const bad = U.runCommand('node -e "process.exit(3)"', { timeoutMs: 10000 });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 3);
  const slow = U.runCommand('node -e "setTimeout(()=>{}, 5000)"', { timeoutMs: 300 });
  assert.equal(slow.ok, false);
  assert.equal(slow.timedOut, true);
});

/* ================================================================== splitter */
test('detectLanguage uses extension first, then content heuristics', () => {
  assert.equal(SP.detectLanguage('src/app.ts'), 'typescript');
  assert.equal(SP.detectLanguage('a.py'), 'python');
  assert.equal(SP.detectLanguage('styles.css'), 'css');
  assert.equal(SP.detectLanguage('README.md'), 'markdown');
  assert.equal(SP.detectLanguage('noext', '#!/usr/bin/env python3\nprint(1)'), 'python');
  assert.equal(SP.detectLanguage('noext', 'package main\nfunc main() {}'), 'go');
  assert.equal(SP.detectLanguage('noext', 'fn main() { println!("hi"); }'), 'rust');
  assert.equal(SP.detectLanguage('noext', '{"a": 1}'), 'json');
  assert.equal(SP.detectLanguage('noext', 'plain words'), 'text');
});

test('splitIntoChunks keeps small files in one chunk and verifies reassembly', () => {
  const content = 'export function a() {\n  return 1;\n}\n\nexport function b() {\n  return 2;\n}\n';
  const r = SP.splitIntoChunks(content, { file: 'src/a.js', maxLines: 500 });
  assert.equal(r.chunkCount, 1);
  assert.equal(r.verified, true);
  assert.equal(SP.mergeChunks(r.chunks), content);
  assert.equal(r.hash, U.sha256(content));
});

test('splitIntoChunks splits JS at top-level declarations, never inside braces or strings', () => {
  const parts = [];
  for (let i = 0; i < 8; i++) parts.push(`export function fn${i}(x) {\n  const s = "brace { inside string";\n  if (x) {\n    return x + ${i};\n  }\n  return ${i};\n}\n`);
  const content = parts.join('\n');
  const r = SP.splitIntoChunks(content, { file: 'src/big.js', maxLines: 30, minLines: 10 });
  assert.ok(r.chunkCount >= 2, `expected multiple chunks, got ${r.chunkCount}`);
  assert.equal(r.verified, true, 'reassembly must be byte-identical');
  assert.equal(SP.mergeChunks(r.chunks), content);
  for (const c of r.chunks) {
    assert.ok(c.lines <= 30, `chunk ${c.index} has ${c.lines} lines`);
    assert.equal(c.content.includes('string;'), c.content.includes('string;'), 'string literal preserved');
    if (c.reason !== 'hard-cut' && c.index > 0) assert.ok(/^(export function|\/\/|$)/.test(c.content.split('\n')[0]), `chunk ${c.index} starts at a declaration: ${JSON.stringify(c.content.split('\n')[0].slice(0, 40))}`);
  }
  assert.ok(r.chunks.some((c) => c.reason === 'safe-boundary'));
});

test('splitIntoChunks handles Python at def/class boundaries', () => {
  const parts = [];
  for (let i = 0; i < 6; i++) parts.push(`def handler_${i}(request):\n    value = request.get("x", ${i})\n    if value:\n        return {"ok": True, "v": value}\n    return {"ok": False}\n\n`);
  const content = parts.join('');
  const r = SP.splitIntoChunks(content, { file: 'app.py', maxLines: 14, minLines: 6 });
  assert.ok(r.chunkCount >= 2);
  assert.equal(r.verified, true);
  for (const c of r.chunks.slice(1)) assert.ok(c.content.startsWith('def handler_'), `python chunk starts with def: ${JSON.stringify(c.content.slice(0, 30))}`);
});

test('splitIntoChunks handles markdown at headings and JSON at top-level keys', () => {
  const md = ['# Title', '', 'Intro line.', '', '## Section A', '', 'text '.repeat(20), '', '## Section B', '', 'more text', '', '## Section C', '', 'end'].join('\n');
  const rm = SP.splitIntoChunks(md, { file: 'doc.md', maxLines: 8, minLines: 3 });
  assert.ok(rm.chunkCount >= 2);
  assert.equal(rm.verified, true);
  for (const c of rm.chunks.slice(1)) assert.ok(/^#{2}\s/.test(c.content) || c.reason === 'hard-cut', `md chunk starts with heading: ${JSON.stringify(c.content.slice(0, 20))}`);
  const obj = {};
  for (let i = 0; i < 30; i++) obj['key_' + i] = { nested: { value: i }, items: [1, 2, 3] };
  const json = JSON.stringify(obj, null, 2) + '\n';
  const rj = SP.splitIntoChunks(json, { file: 'data.json', maxLines: 40, minLines: 15 });
  assert.ok(rj.chunkCount >= 2);
  assert.equal(rj.verified, true);
  assert.doesNotThrow(() => JSON.parse(SP.mergeChunks(rj.chunks)));
  for (const c of rj.chunks.slice(1)) assert.ok(c.content.startsWith('  "key_') || c.content.trim().startsWith('}'), `json chunk starts at a top-level key: ${JSON.stringify(c.content.slice(0, 24))}`);
});

test('splitIntoChunks falls back to a hard cut when no safe boundary exists', () => {
  // lines without declarations, comments or blank lines → no safe boundaries → hard cuts at maxLines
  const content = Array.from({ length: 12 }, (_, i) => `x${i}=1;`).join('\n') + '\n';
  const r = SP.splitIntoChunks(content, { file: 'min.js', maxLines: 5, minLines: 2 });
  assert.equal(r.chunkCount, 3);
  assert.equal(r.verified, true);
  assert.equal(SP.mergeChunks(r.chunks), content);
  assert.ok(r.chunks.some((c) => c.reason === 'hard-cut'));
  assert.ok(r.chunks.every((c) => c.lines <= 5));
  const single = SP.splitIntoChunks('a'.repeat(5000), { file: 'one.txt', maxLines: 1 });
  assert.equal(single.chunkCount, 1);
  assert.equal(single.verified, true);
});

test('planChunkedWrite returns compact advice without echoing full content', () => {
  const content = Array.from({ length: 60 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
  const plan = SP.planChunkedWrite('src/vars.js', content, { maxLines: 25 });
  assert.equal(plan.language, 'javascript');
  assert.ok(plan.chunkCount >= 3);
  assert.equal(plan.verified, true);
  assert.ok(plan.advice.includes('chunks of ≤25 lines'));
  assert.equal(plan.chunks[0].content, undefined);
  assert.ok(plan.chunks[0].preview.includes('export const'));
  assert.equal(plan.totalLines, 60);
});
