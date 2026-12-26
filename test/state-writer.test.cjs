'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const ST = require(path.join(__dirname, '..', 'src', 'state.cjs'));
const WR = require(path.join(__dirname, '..', 'src', 'writer.cjs'));
const U = require(path.join(__dirname, '..', 'src', 'util.cjs'));

function tmp(t, prefix = 'cf-sw-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/* ================================================================== state */
test('state: tasks add/update, duplicate + unknown guards, summary', (t) => {
  const root = tmp(t);
  const st = ST.open(root, { project: { name: 'demo' } });
  const a = st.addTask({ id: 'a', title: 'Task A' });
  assert.equal(a.status, 'pending');
  assert.equal(st.addTask({ id: 'b', dependsOn: ['a'], estimateLines: 30 }).estimateLines, 30);
  assert.throws(() => st.addTask({ id: 'a' }), /task already exists: a/);
  assert.throws(() => st.addTask({ title: 'no id' }), /task needs an id/);
  assert.throws(() => st.updateTask('missing', { status: 'done' }), /unknown task: missing/);
  st.updateTask('a', { status: 'running' });
  assert.ok(st.getTask('a').startedAt);
  st.updateTask('a', { status: 'done', proof: 'PASS' });
  assert.equal(st.getTask('a').proof, 'PASS');
  assert.equal(st.state.stats.tasksDone, 1);
  const sum = st.taskSummary();
  assert.equal(sum.total, 2);
  assert.equal(sum.byStatus.done, 1);
  assert.equal(sum.donePct, 50);
  st.updateTask('b', { status: 'failed' });
  assert.equal(st.state.stats.tasksFailed, 1);
});

test('state: readyTasks respects dependencies and re-offers failed tasks', (t) => {
  const root = tmp(t);
  const st = ST.open(root);
  st.addTask({ id: 'plan' });
  st.addTask({ id: 'pkg', dependsOn: ['plan'] });
  st.addTask({ id: 'routes', dependsOn: ['pkg'] });
  assert.deepEqual(st.readyTasks().map((x) => x.id), ['plan']);
  st.updateTask('plan', { status: 'done' });
  assert.deepEqual(st.readyTasks().map((x) => x.id), ['pkg']);
  st.updateTask('pkg', { status: 'failed' });
  assert.deepEqual(st.readyTasks().map((x) => x.id), ['pkg'], 'failed task with done deps is runnable again');
  st.updateTask('pkg', { status: 'done' });
  assert.deepEqual(st.readyTasks().map((x) => x.id), ['routes']);
});

test('state: topoOrder is valid and detects cycles and missing deps', (t) => {
  const root = tmp(t);
  const st = ST.open(root);
  st.addTask({ id: 'c', dependsOn: ['b'] });
  st.addTask({ id: 'b', dependsOn: ['a'] });
  st.addTask({ id: 'a' });
  const order = st.topoOrder();
  assert.deepEqual(order, ['a', 'b', 'c']);

  const cyc = ST.open(tmp(t));
  cyc.addTask({ id: 'x', dependsOn: ['y'] });
  cyc.addTask({ id: 'y', dependsOn: ['x'] });
  assert.throws(() => cyc.topoOrder(), /dependency cycle/);

  const miss = ST.open(tmp(t));
  miss.addTask({ id: 'x', dependsOn: ['ghost'] });
  assert.throws(() => miss.topoOrder(), /unknown dependency: ghost/);
});

test('state: file ledger records hash/lines and persists across reopen', (t) => {
  const root = tmp(t);
  const st = ST.open(root, { project: { name: 'persist' } });
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'const a = 1;\nconst b = 2;\n', 'utf8');
  const entry = st.recordFile('src/a.js', { taskId: 't1', chunks: 2 });
  assert.equal(entry.lines, 2);
  assert.equal(entry.chunks, 2);
  assert.equal(entry.hash, U.sha256('const a = 1;\nconst b = 2;\n'));
  st.recordFile('src/missing.js');
  assert.equal(st.state.files['src/missing.js'].hash, null);

  const reopened = ST.open(root);
  assert.equal(reopened.state.project.name, 'persist');
  assert.equal(reopened.state.files['src/a.js'].lines, 2);
  assert.equal(st.fileChangedExternally('src/a.js', entry.hash), false);
  assert.equal(st.fileChangedExternally('src/a.js', 'deadbeef'), true);
  assert.equal(st.fileChangedExternally('src/a.js', undefined), false);
});

test('state: locks are exclusive per owner and unlockAllFor clears ownership', (t) => {
  const root = tmp(t);
  const st = ST.open(root);
  assert.deepEqual(st.lock('file:src/a.js', 'w1'), { ok: true });
  assert.deepEqual(st.lock('file:src/a.js', 'w1'), { ok: true }, 'same owner can re-lock');
  const blocked = st.lock('file:src/a.js', 'w2');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.heldBy, 'w1');
  assert.equal(st.unlock('file:src/a.js', 'w2'), false);
  assert.equal(st.lock('file:src/b.js', 'w1').ok, true);
  assert.equal(st.unlockAllFor('w1'), 2);
  assert.equal(st.lock('file:src/a.js', 'w2').ok, true);
});

test('state: config patch, stats, writes registry and snapshot shape', (t) => {
  const root = tmp(t);
  const st = ST.open(root);
  assert.equal(st.config({ concurrency: 8 }).concurrency, 8);
  assert.equal(st.config().maxChunkLines, 500);
  st.addTask({ id: 'a' });
  st.addStats({ chunksWritten: 3, linesWritten: 150 });
  st.addStats({ linesWritten: 50 });
  assert.equal(st.state.stats.linesWritten, 200);
  st.setWrite('s1', { rel: 'x.js', nextIndex: 0 });
  assert.equal(st.getWrite('s1').rel, 'x.js');
  st.clearWrite('s1');
  assert.equal(st.getWrite('s1'), null);
  const snap = st.snapshot();
  assert.equal(snap.project.name, path.basename(root));
  assert.equal(snap.tasks.total, 1);
  assert.equal(snap.pendingWrites, 0);
  assert.ok(Array.isArray(st.state.journal));
  assert.ok(st.state.journal.length >= 1);
  assert.equal(st.state.journal[0].type, 'task:add');
  st.log('custom:event', { note: 'x' });
  assert.equal(st.state.journal[st.state.journal.length - 1].note, 'x');
  st.save();
  assert.ok(fs.existsSync(path.join(root, '.forge', 'state.json')));
});

test('state: findRoot walks up to .forge or project manifests', (t) => {
  const root = tmp(t);
  fs.mkdirSync(path.join(root, '.forge'), { recursive: true });
  fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
  assert.equal(ST.findRoot(path.join(root, 'a', 'b')), path.resolve(root));
  const proj = tmp(t);
  fs.writeFileSync(path.join(proj, 'package.json'), '{}');
  fs.mkdirSync(path.join(proj, 'src', 'deep'), { recursive: true });
  assert.equal(ST.findRoot(path.join(proj, 'src', 'deep')), path.resolve(proj));
});

/* ================================================================== writer */
test('writer: writeFile atomic write, ledger entry, EOL normalisation, dryRun', (t) => {
  const root = tmp(t);
  const st = ST.open(root);
  const r = WR.writeFile(root, 'src/hello.js', 'export const a = 1;\r\nexport const b = 2;\r\n', { state: st, taskId: 't1' });
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'single');
  assert.equal(r.lines, 2);
  assert.equal(fs.readFileSync(path.join(root, 'src', 'hello.js'), 'utf8'), 'export const a = 1;\nexport const b = 2;\n');
  assert.equal(st.state.files['src/hello.js'].lines, 2);
  assert.equal(st.state.files['src/hello.js'].taskId, 't1');

  const dry = WR.writeFile(root, 'src/other.js', 'x\n', { state: st, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(fs.existsSync(path.join(root, 'src', 'other.js')), false);
});

test('writer: writeFile blocks path traversal, conflict without force, oversize without allowOversize', (t) => {
  const root = tmp(t);
  const st = ST.open(root);
  assert.throws(() => WR.writeFile(root, '../escape.txt', 'x'), /refusing path outside root/);
  const first = WR.writeFile(root, 'a.txt', 'one\n', { state: st });
  assert.equal(first.ok, true);
  const conflict = WR.writeFile(root, 'a.txt', 'two\n', { state: st, expectedHash: 'not-the-hash' });
  assert.equal(conflict.ok, false);
  assert.match(conflict.error, /conflict: file changed/);
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'one\n');
  const forced = WR.writeFile(root, 'a.txt', 'two\n', { state: st, expectedHash: 'not-the-hash', force: true });
  assert.equal(forced.ok, true);
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'two\n');
  const big = Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n') + '\n';
  const refused = WR.writeFile(root, 'big.txt', big, { state: st, maxLines: 5 });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /use chunked write/);
  const allowed = WR.writeFile(root, 'big.txt', big, { state: st, maxLines: 5, allowOversize: true });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.lines, 12);
});

test('writer: chunked session begin → ordered chunks → verified finalize', (t) => {
  const root = tmp(t);
  const st = ST.open(root);
  const chunk1 = 'export const a = 1;\n';
  const chunk2 = 'export const b = 2;\n';
  const full = chunk1 + chunk2;
  const begin = WR.beginWrite(root, 'src/session.js', { state: st, expectedLines: 2, expectedHash: U.sha256(full), maxChunkLines: 10, taskId: 't7' });
  assert.equal(begin.ok, true);
  assert.match(begin.sessionId, /^wr_/);
  assert.equal(WR.listWrites(root, { state: st }).length, 1);

  const c1 = WR.writeChunk(root, begin.sessionId, chunk1, { state: st });
  assert.equal(c1.ok, true);
  assert.equal(c1.done, false);
  assert.equal(c1.linesSoFar, 1);

  const wrongIndex = WR.writeChunk(root, begin.sessionId, 'x\n', { state: st, index: 5 });
  assert.equal(wrongIndex.ok, false);
  assert.match(wrongIndex.error, /out-of-order chunk: expected index 1, got 5/);

  const oversize = WR.writeChunk(root, begin.sessionId, 'a\n'.repeat(50), { state: st, index: 1 });
  assert.equal(oversize.ok, false);
  assert.match(oversize.error, /chunk has 50 lines \(limit 10\)/);

  const info = WR.resumeInfo(root, begin.sessionId, { state: st });
  assert.equal(info.ok, true);
  assert.equal(info.nextIndex, 1);
  assert.equal(info.linesSoFar, 1);
  assert.equal(info.expectedLines, 2);

  const fin = WR.writeChunk(root, begin.sessionId, chunk2, { state: st, index: 1, last: true });
  assert.equal(fin.ok, true);
  assert.equal(fin.done, true);
  assert.equal(fin.chunks, 2);
  assert.equal(fin.hash, U.sha256(full));
  assert.equal(fs.readFileSync(path.join(root, 'src', 'session.js'), 'utf8'), full);
  assert.equal(st.state.files['src/session.js'].chunks, 2);
  assert.equal(WR.listWrites(root, { state: st }).length, 0);
  const again = WR.writeChunk(root, begin.sessionId, 'x\n', { state: st });
  assert.equal(again.ok, false);
  assert.match(again.error, /unknown write session/);
});

test('writer: finalize rejects line-count and hash mismatches, abort removes the partial file', (t) => {
  const root = tmp(t);
  const st = ST.open(root);
  const b1 = WR.beginWrite(root, 'a.js', { state: st, expectedLines: 99, maxChunkLines: 50 });
  const badLines = WR.writeChunk(root, b1.sessionId, 'const a = 1;\n', { state: st, last: true });
  assert.equal(badLines.ok, false);
  assert.match(badLines.error, /line mismatch: expected 99, wrote 1/);
  assert.equal(fs.existsSync(path.join(root, 'a.js')), false, 'no partial target on failure');
  WR.abortWrite(root, b1.sessionId, { state: st });
  assert.equal(st.getWrite(b1.sessionId), null);

  const b2 = WR.beginWrite(root, 'b.js', { state: st, expectedLines: 1, expectedHash: 'f'.repeat(64) });
  const badHash = WR.writeChunk(root, b2.sessionId, 'const b = 2;\n', { state: st, last: true });
  assert.equal(badHash.ok, false);
  assert.match(badHash.error, /hash mismatch/);
  assert.equal(fs.existsSync(path.join(root, 'b.js')), false);
  const aborted = WR.abortWrite(root, b2.sessionId, { state: st });
  assert.equal(aborted.ok, true);
  assert.equal(fs.existsSync(path.join(root, '.forge', 'tmp', `${b2.sessionId}.part`)), false);
  assert.equal(WR.abortWrite(root, 'wr_nope', { state: st }).ok, false);
  assert.equal(WR.resumeInfo(root, 'wr_nope', { state: st }).ok, false);
});

test('writer: writeChunked auto-splits large content and reassembles byte-identically', (t) => {
  const root = tmp(t);
  const st = ST.open(root);
  const parts = [];
  for (let i = 0; i < 10; i++) parts.push(`export function fn${i}(x) {\n  if (x) {\n    return x + ${i};\n  }\n  return ${i};\n}\n`);
  const content = parts.join('\n');
  const r = WR.writeChunked(root, 'src/big.js', content, { state: st, maxChunkLines: 20, taskId: 'tb' });
  assert.equal(r.ok, true);
  assert.equal(r.chunked, true);
  assert.ok(r.chunks >= 2, `expected multiple chunks, got ${r.chunks}`);
  assert.equal(r.totalLines, U.countLines(content));
  assert.equal(fs.readFileSync(path.join(root, 'src', 'big.js'), 'utf8'), content);
  assert.equal(st.state.files['src/big.js'].chunks, r.chunks);
  assert.equal(st.state.stats.chunksWritten, r.chunks);
  const small = WR.writeChunked(root, 'src/small.js', 'export const s = 1;\n', { state: st });
  assert.equal(small.ok, true);
  assert.equal(small.chunked, false);
  assert.equal(small.chunks, 1);
});

test('writer: writeMany supports maps, lists, only-filter, noOverwrite and reports errors', (t) => {
  const root = tmp(t);
  const st = ST.open(root);
  const r = WR.writeMany(root, { 'src/a.js': 'export const a = 1;\n', 'test/a.test.js': 'test\n', 'docs/readme.md': '# hi\n' }, { state: st, only: ['src/', 'test/'] });
  assert.equal(r.ok, true);
  assert.equal(r.count, 2);
  assert.deepEqual(r.skipped, ['docs/readme.md']);
  assert.equal(fs.existsSync(path.join(root, 'docs', 'readme.md')), false);

  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'changed externally\n');
  const noOver = WR.writeMany(root, [{ path: 'src/a.js', content: 'new\n' }, { path: 'src/b.js', content: 'fresh\n' }], { state: st, noOverwrite: true });
  assert.equal(noOver.ok, true);
  assert.deepEqual(noOver.written.map((w) => w.path), ['src/b.js']);
  assert.ok(noOver.skipped.includes('src/a.js'));
  assert.equal(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), 'changed externally\n');

  const bad = WR.writeMany(root, [{ content: 'no path\n' }], { state: st });
  assert.equal(bad.ok, false);
  assert.equal(bad.errors.length, 1);
  assert.equal(st.state.files['src/b.js'].lines, 1);
});
