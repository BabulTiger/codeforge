#!/usr/bin/env node
'use strict';
/**
 * codeforge selftest — assertion sweep across every engine module (no external deps).
 *   node scripts/selftest.cjs [--json]
 * Exits 0 only when every assertion passes.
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
const VF = require(path.join(ROOT, 'src', 'verifier.cjs'));
const SC = require(path.join(ROOT, 'src', 'scheduler.cjs'));
const MT = require(path.join(ROOT, 'src', 'metrics.cjs'));
const BP = require(path.join(ROOT, 'src', 'blueprints', 'index.cjs'));
const PW = require(path.join(ROOT, 'src', 'parwriter.cjs'));
const DG = require(path.join(ROOT, 'src', 'depgraph.cjs'));
const CM = require(path.join(ROOT, 'src', 'codemetrics.cjs'));
const SV = require(path.join(ROOT, 'src', 'semver.cjs'));
const LLM = require(path.join(ROOT, 'src', 'llm.cjs'));
const TA = require(path.join(ROOT, 'src', 'autotune.cjs'));
const EX = require(path.join(ROOT, 'src', 'extract.cjs'));
const MB = require(path.join(ROOT, 'src', 'megabuild.cjs'));
const REG = require(path.join(ROOT, 'src', 'registry.cjs'));
const SERVER = require(path.join(ROOT, 'src', 'server.cjs'));

const results = [];
const tests = [];
let section = 'general';
function group(name) { section = name; }
// registers an assertion block; executed sequentially (awaited) in the report phase
function record(name, fn) { tests.push({ section, name, fn }); }
function ok(v, msg) { if (!v) throw new Error(msg || `expected truthy, got ${JSON.stringify(v)}`); }
function eq(a, b, msg) { if (a !== b) throw new Error(`${msg || 'not equal'}: got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`); }
function eqLazy(a, b, msgFn) { if (a !== b) throw new Error(`${msgFn()}: got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`); }
function deep(a, b, msg) { const x = JSON.stringify(a); const y = JSON.stringify(b); if (x !== y) throw new Error(`${msg || 'not deep equal'}: got ${x}, expected ${y}`); }
function throws(fn, re) { let threw = null; try { fn(); } catch (e) { threw = e; } if (!threw) throw new Error('expected throw'); if (re && !re.test(threw.message)) throw new Error(`error "${threw.message}" does not match ${re}`); }
const tmpRoots = [];
function tmp(prefix = 'cf-selftest-') { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpRoots.push(d); return d; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!process.argv.includes('--json')) console.log(`codeforge selftest · node ${process.version} · ${process.platform} · ${process.cwd()}`);
  /* ------------------------------------------------------------ util */
  group('util');
  record('sha256 is stable 64-hex', () => { eq(U.sha256('abc').length, 64); eq(U.sha256('abc'), U.sha256('abc')); });
  record('slug / camel / pascal / snake / kebab', () => { eq(U.slug('My Project!!'), 'my-project'); eq(U.camel('user-profile-card'), 'userProfileCard'); eq(U.pascal('user-profile'), 'UserProfile'); eq(U.snake('createdAt'), 'created_at'); eq(U.kebab('createdAt'), 'created-at'); });
  record('countLines / normalizeEol', () => { eq(U.countLines('a\nb\nc'), 3); eq(U.countLines(''), 0); eq(U.normalizeEol('a\r\nb\rc'), 'a\nb\nc'); });
  record('safeJoin blocks traversal', () => { const base = path.resolve(os.tmpdir(), 'cf-base'); ok(U.safeJoin(base, 'src/a.js').endsWith(path.join('src', 'a.js'))); throws(() => U.safeJoin(base, '../x'), /refusing path outside root/); });
  record('chunkArray / clampInt / median / truncate', () => { deep(U.chunkArray([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]); eq(U.clampInt('99', 1, 5, 3), 5); eq(U.median([3, 1, 2]), 2); eq(U.truncate('abcdefghij', 6), 'abcde…'); });
  record('atomicWrite + readJson round-trip', () => { const d = tmp(); const f = path.join(d, 'x', 'y.json'); U.writeJson(f, { a: 1 }); deep(U.readJson(f), { a: 1 }); eq(U.readJson(path.join(d, 'missing.json'), 'fb'), 'fb'); });
  record('runCommand success / failure / timeout', () => { const r = U.runCommand('node -e "console.log(7)"', { timeoutMs: 10000 }); ok(r.ok); eq(r.stdout.trim(), '7'); const bad = U.runCommand('node -e "process.exit(2)"'); eq(bad.ok, false); eq(bad.code, 2); const slow = U.runCommand('node -e "setTimeout(()=>{}, 3000)"', { timeoutMs: 200 }); eq(slow.timedOut, true); });

  /* ------------------------------------------------------------ splitter */
  group('splitter');
  record('language detection by extension and content', () => { eq(SP.detectLanguage('a.ts'), 'typescript'); eq(SP.detectLanguage('a.py'), 'python'); eq(SP.detectLanguage('noext', '#!/usr/bin/env python3\nprint(1)'), 'python'); eq(SP.detectLanguage('noext', 'package main\nfunc main() {}'), 'go'); eq(SP.detectLanguage('x.json'), 'json'); });
  record('small file stays single chunk and reassembles', () => { const c = 'export const a = 1;\nexport const b = 2;\n'; const r = SP.splitIntoChunks(c, { file: 'a.js', maxLines: 500 }); eq(r.chunkCount, 1); eq(r.verified, true); eq(SP.mergeChunks(r.chunks), c); eq(r.totalLines, 2); });
  record('JS splits at top-level declarations, byte-identical reassembly', () => {
    const parts = []; for (let i = 0; i < 8; i++) parts.push(`export function fn${i}(x) {\n  if (x) {\n    return x + ${i};\n  }\n  return ${i};\n}\n`);
    const c = parts.join('\n'); const r = SP.splitIntoChunks(c, { file: 'big.js', maxLines: 20, minLines: 8 });
    ok(r.chunkCount >= 2); eq(r.verified, true); eq(SP.mergeChunks(r.chunks), c); ok(r.chunks.every((x) => x.lines <= 20));
  });
  record('Python splits at def boundaries', () => {
    const parts = []; for (let i = 0; i < 6; i++) parts.push(`def f${i}(x):\n    if x:\n        return {"v": ${i}}\n    return None\n\n`);
    const c = parts.join(''); const r = SP.splitIntoChunks(c, { file: 'a.py', maxLines: 12, minLines: 4 });
    ok(r.chunkCount >= 2); eq(r.verified, true); for (const ch of r.chunks.slice(1)) ok(ch.content.startsWith('def f'), `chunk starts with def: ${JSON.stringify(ch.content.slice(0, 12))}`);
  });
  record('JSON splits at top-level keys and stays parseable', () => {
    const o = {}; for (let i = 0; i < 24; i++) o['k' + i] = { n: i, list: [1, 2, 3] };
    const c = JSON.stringify(o, null, 2) + '\n'; const r = SP.splitIntoChunks(c, { file: 'd.json', maxLines: 30, minLines: 10 });
    ok(r.chunkCount >= 2); eq(r.verified, true); deep(JSON.parse(SP.mergeChunks(r.chunks)), o);
  });
  record('markdown splits at headings', () => {
    const c = ['# T', '', '## A', '', 'x '.repeat(40), '', '## B', '', 'y '.repeat(40), '', '## C', '', 'end'].join('\n');
    const r = SP.splitIntoChunks(c, { file: 'doc.md', maxLines: 6, minLines: 2 });
    ok(r.chunkCount >= 2); eq(r.verified, true);
  });
  record('unbroken content falls back to hard cut, still verified', () => {
    const c = Array.from({ length: 12 }, (_, i) => `v${i}=${i};`).join('\n') + '\n';
    const r = SP.splitIntoChunks(c, { file: 'min.js', maxLines: 5, minLines: 2 });
    eq(r.chunkCount, 3); eq(r.verified, true); ok(r.chunks.some((x) => x.reason === 'hard-cut')); eq(SP.mergeChunks(r.chunks), c);
  });
  record('planChunkedWrite advice without echoing content', () => {
    const c = Array.from({ length: 40 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
    const p = SP.planChunkedWrite('src/v.js', c, { maxLines: 15 });
    ok(p.chunkCount >= 3); eq(p.verified, true); ok(p.advice.includes('15 lines')); eq(p.chunks[0].content, undefined); eq(p.totalLines, 40);
  });

  /* ------------------------------------------------------------ state */
  group('state');
  record('tasks add / duplicate guard / update / summary', () => {
    const st = ST.open(tmp());
    st.addTask({ id: 'a' }); throws(() => st.addTask({ id: 'a' }), /already exists/); throws(() => st.addTask({ title: 'x' }), /needs an id/);
    st.addTask({ id: 'b', dependsOn: ['a'] }); st.updateTask('a', { status: 'done' });
    eq(st.taskSummary().byStatus.done, 1); eq(st.taskSummary().donePct, 50); throws(() => st.updateTask('zz', {}), /unknown task/);
  });
  record('readyTasks + topoOrder + cycle detection', () => {
    const st = ST.open(tmp()); st.addTask({ id: 'c', dependsOn: ['b'] }); st.addTask({ id: 'b', dependsOn: ['a'] }); st.addTask({ id: 'a' });
    deep(st.readyTasks().map((x) => x.id), ['a']); deep(st.topoOrder(), ['a', 'b', 'c']);
    const cyc = ST.open(tmp()); cyc.addTask({ id: 'x', dependsOn: ['y'] }); cyc.addTask({ id: 'y', dependsOn: ['x'] }); throws(() => cyc.topoOrder(), /cycle/);
  });
  record('locks exclusive per owner, unlockAllFor', () => {
    const st = ST.open(tmp()); eq(st.lock('file:a', 'w1').ok, true); eq(st.lock('file:a', 'w2').ok, false); eq(st.lock('file:a', 'w2').heldBy, 'w1');
    eq(st.lock('file:b', 'w1').ok, true); eq(st.unlockAllFor('w1'), 2); eq(st.lock('file:a', 'w2').ok, true);
  });
  record('state persists across reopen and ledger records hashes', () => {
    const root = tmp(); fs.mkdirSync(path.join(root, 'src')); fs.writeFileSync(path.join(root, 'src', 'a.js'), 'x\ny\n');
    const st = ST.open(root, { project: { name: 'persist' } }); st.addTask({ id: 't1' }); st.recordFile('src/a.js', { taskId: 't1' });
    const re = ST.open(root); eq(re.state.project.name, 'persist'); eq(re.state.files['src/a.js'].lines, 2); eq(re.getTask('t1').id, 't1');
    eq(st.fileChangedExternally('src/a.js', re.state.files['src/a.js'].hash), false); eq(st.fileChangedExternally('src/a.js', 'bad'), true);
  });

  /* ------------------------------------------------------------ writer */
  group('writer');
  record('writeFile single write + ledger + dryRun', () => {
    const root = tmp(); const st = ST.open(root);
    const r = WR.writeFile(root, 'src/a.js', 'export const a = 1;\n', { state: st, taskId: 't' });
    eq(r.ok, true); eq(r.lines, 1); eq(st.state.files['src/a.js'].lines, 1);
    const d = WR.writeFile(root, 'src/b.js', 'x\n', { state: st, dryRun: true }); eq(d.dryRun, true); eq(fs.existsSync(path.join(root, 'src', 'b.js')), false);
  });
  record('writeFile conflict guard, force, maxLines, traversal', () => {
    const root = tmp(); const st = ST.open(root);
    WR.writeFile(root, 'a.txt', 'one\n', { state: st });
    eq(WR.writeFile(root, 'a.txt', 'two\n', { state: st, expectedHash: 'nope' }).ok, false);
    eq(WR.writeFile(root, 'a.txt', 'two\n', { state: st, expectedHash: 'nope', force: true }).ok, true);
    eq(WR.writeFile(root, 'big.txt', 'l\n'.repeat(9), { state: st, maxLines: 5 }).ok, false);
    throws(() => WR.writeFile(root, '../x.txt', 'x'), /refusing path outside root/);
  });
  record('chunked session: begin → chunk → out-of-order guard → oversize guard → finalize', () => {
    const root = tmp(); const st = ST.open(root);
    const full = 'export const a = 1;\nexport const b = 2;\n';
    const b = WR.beginWrite(root, 'src/s.js', { state: st, expectedLines: 2, expectedHash: U.sha256(full), maxChunkLines: 5 });
    eq(b.ok, true);
    eq(WR.writeChunk(root, b.sessionId, 'export const a = 1;\n', { state: st }).done, false);
    eq(WR.writeChunk(root, b.sessionId, 'x\n', { state: st, index: 7 }).ok, false);
    eq(WR.writeChunk(root, b.sessionId, 'q\n'.repeat(20), { state: st, index: 1 }).ok, false);
    const fin = WR.writeChunk(root, b.sessionId, 'export const b = 2;\n', { state: st, index: 1, last: true });
    eq(fin.ok, true); eq(fin.done, true); eq(fin.chunks, 2); eq(fin.hash, U.sha256(full));
    eq(fs.readFileSync(path.join(root, 'src', 's.js'), 'utf8'), full); eq(st.state.files['src/s.js'].chunks, 2); eq(WR.listWrites(root, { state: st }).length, 0);
  });
  record('finalize mismatch guards + abort cleanup + target conflict', () => {
    const root = tmp(); const st = ST.open(root);
    const b1 = WR.beginWrite(root, 'a.js', { state: st, expectedLines: 9, maxChunkLines: 20 });
    const r1 = WR.writeChunk(root, b1.sessionId, 'const a = 1;\n', { state: st, last: true }); eq(r1.ok, false); ok(/line mismatch/.test(r1.error)); eq(fs.existsSync(path.join(root, 'a.js')), false);
    eq(WR.abortWrite(root, b1.sessionId, { state: st }).ok, true); eq(st.getWrite(b1.sessionId), null);
    const b2 = WR.beginWrite(root, 'b.js', { state: st, expectedLines: 1, expectedHash: 'f'.repeat(64) });
    const r2 = WR.writeChunk(root, b2.sessionId, 'const b = 2;\n', { state: st, last: true }); eq(r2.ok, false); ok(/hash mismatch/.test(r2.error)); WR.abortWrite(root, b2.sessionId, { state: st });
    const b3 = WR.beginWrite(root, 'c.js', { state: st, expectedLines: 2, maxChunkLines: 20 });
    WR.writeChunk(root, b3.sessionId, 'line 1\n', { state: st });
    fs.writeFileSync(path.join(root, 'c.js'), 'external edit\n');
    const r3 = WR.writeChunk(root, b3.sessionId, 'line 2\n', { state: st, last: true });
    eq(r3.ok, false); ok(/target changed/.test(r3.error)); eq(fs.readFileSync(path.join(root, 'c.js'), 'utf8'), 'external edit\n');
  });
  record('writeChunked auto-split reassembles exactly', () => {
    const root = tmp(); const st = ST.open(root);
    const parts = []; for (let i = 0; i < 8; i++) parts.push(`export function f${i}() {\n  return ${i};\n}\n`);
    const c = parts.join('\n'); const r = WR.writeChunked(root, 'src/big.js', c, { state: st, maxChunkLines: 12 });
    eq(r.ok, true); eq(r.chunked, true); ok(r.chunks >= 2); eq(fs.readFileSync(path.join(root, 'src', 'big.js'), 'utf8'), c); eq(r.totalLines, U.countLines(c));
  });
  record('writeMany only-filter + noOverwrite', () => {
    const root = tmp(); const st = ST.open(root);
    const r = WR.writeMany(root, { 'src/a.js': 'a\n', 'test/a.test.js': 't\n', 'docs/x.md': 'd\n' }, { state: st, only: ['src/', 'test/'] });
    eq(r.count, 2); deep(r.skipped, ['docs/x.md']);
    const r2 = WR.writeMany(root, [{ path: 'src/a.js', content: 'new\n' }, { path: 'src/b.js', content: 'b\n' }], { state: st, noOverwrite: true });
    eq(r2.count, 1); eq(r2.written[0].path, 'src/b.js');
  });

  /* ------------------------------------------------------------ planner */
  group('planner');
  record('detectStack across all 13 stacks', () => {
    eq(PL.STACKS.length, 13);
    const cases = [['next.js app router', 'nextjs'], ['react vite', 'react-vite'], ['vue', 'vue-vite'], ['sveltekit', 'sveltekit'], ['express rest api', 'express-api'], ['fastapi', 'fastapi'], ['django', 'django'], ['flask', 'flask'], ['go service', 'go-service'], ['rust cli', 'rust-cli'], ['typescript library', 'ts-library'], ['static site', 'html-static'], ['cli tool', 'cli-tool']];
    for (const [text, id] of cases) eq(PL.detectStack(text).id, id, text);
  });
  record('parseEntityLine + normalizeFieldType', () => {
    const e = PL.parseEntityLine('User: id, name:string, email:string(unique), age:int(optional), active:bool, joined:date');
    eq(e.name, 'User'); eq(e.table, 'users'); eq(e.fields[0].type, 'id'); eq(e.fields[0].required, true); eq(e.fields[2].unique, true); eq(e.fields[3].type, 'integer'); eq(e.fields[3].required, false);
    eq(PL.parseEntityLine('Widget').name, 'Widget'); eq(PL.normalizeFieldType('double'), 'number'); eq(PL.normalizeFieldType('uuid'), 'id'); eq(PL.normalizeFieldType('varchar'), 'string');
  });
  record('parseSpec markdown: title, stack, features, entities, files, constraints', () => {
    const md = '# Task API\nManage tasks.\nstack: express rest api\n## Features\n- create\n- done\n## Entities\n- entity: Task: title:string, done:boolean\n## Files\n- file: src/extra.js\n## Constraints\n- zero deps';
    const s = PL.parseSpec(md);
    eq(s.name, 'task-api'); eq(s.stack, 'express rest api'); deep(s.features, ['create', 'done']); eq(s.entities.length, 1); eq(s.entities[0].name, 'Task'); deep(s.files, ['src/extra.js']); deep(s.constraints, ['zero deps']);
  });
  record('parseSpec object tolerance (missing arrays, string entities)', () => {
    const s = PL.parseSpec({ name: 'x', entities: ['Note: body:text'] });
    deep(s.features, []); eq(s.entities[0].name, 'Note'); eq(s.entities[0].fields[0].name, 'body');
    const plan = PL.buildPlan({ name: 'obj-spec' }, {});
    ok(plan.tasks.length >= 5);
  });
  record('buildPlan deterministic graph with valid dependencies', () => {
    const md = 'name: task-api\nstack: express rest api\n- entity: Task: title:string, done:boolean\n- file: src/lib/x.js';
    const p1 = PL.buildPlan(md); const p2 = PL.buildPlan(md);
    deep(p1.tasks.map((t) => t.id), p2.tasks.map((t) => t.id));
    eq(p1.tasks[0].id, 'plan'); eq(p1.tasks[p1.tasks.length - 1].id, 'verify');
    const ids = new Set(p1.tasks.map((t) => t.id));
    for (const t of p1.tasks) for (const d of t.dependsOn) ok(ids.has(d), `${t.id} → ${d}`);
    eq(p1.stats.tasks, 9); eq(p1.stats.files, 7);
  });
  record('estimateChunks + taskBrief', () => {
    const p = PL.buildPlan('name: c\nstack: express rest api\n- entity: Task: title:string');
    eq(PL.estimateChunks(p, 500), 6); eq(PL.estimateChunks(p, 100), 8);
    const b = PL.taskBrief(p, 'entity-task-routes', { owner: 'w1', maxChunkLines: 100 });
    ok(b.includes('Owner: w1')); ok(b.includes('Depends on: entity-task-model')); ok(b.includes('## Entity: Task')); throws(() => PL.taskBrief(p, 'nope'), /unknown task/);
  });

  /* ------------------------------------------------------------ verifier */
  group('verifier');
  record('syntaxCheck JS / JSON / skip', () => {
    const root = tmp(); fs.writeFileSync(path.join(root, 'ok.js'), 'export const a = 1;\n'); fs.writeFileSync(path.join(root, 'bad.js'), 'export const = ;\n'); fs.writeFileSync(path.join(root, 'ok.json'), '{"a":1}'); fs.writeFileSync(path.join(root, 'bad.json'), '{oops'); fs.writeFileSync(path.join(root, 'readme.md'), '# x');
    const okJs = VF.syntaxCheck(root, 'ok.js');
    const badJs = VF.syntaxCheck(root, 'bad.js');
    const okJson = VF.syntaxCheck(root, 'ok.json');
    const badJson = VF.syntaxCheck(root, 'bad.json');
    const detail = (r) => JSON.stringify(r);
    eqLazy(okJs.ok, true, () => `ok.js → ${detail(okJs)}`);
    eqLazy(badJs.ok, false, () => `bad.js → ${detail(badJs)} (node ${process.version}, ${process.platform})`);
    eqLazy(okJson.ok, true, () => `ok.json → ${detail(okJson)}`);
    eqLazy(badJson.ok, false, () => `bad.json → ${detail(badJson)}`);
    eq(VF.syntaxCheck(root, 'readme.md').kind, 'skipped', 'readme.md should be skipped');
    eq(VF.syntaxCheckMany(root, ['ok.js', 'bad.js']).failed.length, 1, 'syntaxCheckMany failed count');
    // regression: a bare directory (no ancestor package.json) must still catch ESM + CJS syntax errors
    fs.writeFileSync(path.join(root, 'esm-ok.js'), 'export const x = 1;\nexport default x;\n');
    fs.writeFileSync(path.join(root, 'esm-bad.js'), 'export function broken( {\n');
    fs.writeFileSync(path.join(root, 'cjs-ok.cjs'), 'const x = 1;\nmodule.exports = x;\n');
    fs.writeFileSync(path.join(root, 'cjs-bad.cjs'), 'const = 1;\n');
    eq(VF.syntaxCheck(root, 'esm-ok.js').ok, true, 'esm-ok.js');
    eq(VF.syntaxCheck(root, 'esm-bad.js').ok, false, 'esm-bad.js');
    eq(VF.syntaxCheck(root, 'cjs-ok.cjs').ok, true, 'cjs-ok.cjs');
    eq(VF.syntaxCheck(root, 'cjs-bad.cjs').ok, false, 'cjs-bad.cjs');
  });
  record('parseTestOutput across runners', () => {
    deep(VF.parseTestOutput('ℹ tests 9\nℹ pass 9\nℹ fail 0\n'), { runner: 'node:test', tests: 9, pass: 9, fail: 0 });
    deep(VF.parseTestOutput('1..2\nok 1 - a\nnot ok 2 - b\n'), { runner: 'tap', tests: 2, pass: 1, fail: 1 });
    deep(VF.parseTestOutput('3 passed, 1 failed in 1.2s'), { runner: 'pytest', pass: 3, fail: 1 });
    deep(VF.parseTestOutput('Tests:       1 failed, 4 passed, 5 total'), { runner: 'jest', pass: 4, fail: 1, skipped: 0 });
    deep(VF.parseTestOutput('garbage'), { runner: 'unknown', tests: null, pass: null, fail: null });
  });
  record('errorHint extracts file, line, kind', () => {
    const h = VF.errorHint('src/a.js:7\n  const x = ;\nSyntaxError: Unexpected token\n  at x');
    eq(h.file, 'src/a.js'); eq(h.line, 7); eq(h.kind, 'SyntaxError');
    eq(VF.errorHint('TypeError: nope').kind, 'TypeError'); eq(VF.errorHint('').kind, 'Unknown');
  });
  record('recordProof hash chain + readProofs', () => {
    const st = ST.open(tmp());
    const p1 = VF.recordProof(st, [{ name: 'a', ok: true, code: 0 }]); eq(p1.verdict, 'PASS'); eq(p1.prevHash, 'genesis'); eq(p1.hash.length, 64);
    const p2 = VF.recordProof(st, [{ name: 'a', ok: false, code: 1 }]); eq(p2.verdict, 'FAIL'); eq(p2.prevHash, p1.hash);
    const list = VF.readProofs(st, 5); eq(list.length, 2); eq(list[1].prevHash, list[0].hash);
  });
  record('verifyWorkspace PASS and FAIL proofs', async () => {
    const root = tmp(); const st = ST.open(root);
    fs.writeFileSync(path.join(root, 'ok.js'), 'export const ok = 1;\n'); st.recordFile('ok.js');
    const pass = await VF.verifyWorkspace(root, { state: st, commands: [{ name: 'true', cmd: 'node -e "process.exit(0)"' }] });
    eq(pass.verdict, 'PASS');
    const fail = await VF.verifyWorkspace(root, { state: st, commands: [{ name: 'false', cmd: 'node -e "process.exit(1)"' }] });
    eq(fail.verdict, 'FAIL');
  });
  record('runChecks parallel aggregation', async () => {
    const res = await VF.runChecks([{ name: 'a', cmd: 'node -e "process.exit(0)"' }, { name: 'b', cmd: 'node -e "process.exit(3)"' }], { cwd: tmp() });
    eq(res.ok, false); eq(res.failed, 1); eq(res.results[1].name, 'b'); eq(res.results[1].code, 3);
  });

  /* ------------------------------------------------------------ scheduler */
  group('scheduler');
  record('runQueue parallel + dependency order', async () => {
    let running = 0; let max = 0; const order = [];
    const jobs = [{ id: 'b', deps: ['a'] }, { id: 'a' }, { id: 'c', deps: ['a'] }];
    const res = await SC.runQueue(jobs, async (j) => { running++; max = Math.max(max, running); await sleep(30); running--; order.push(j.id); return j.id; }, { concurrency: 3 });
    eq(res.ok, true); eq(order[0], 'a'); ok(max >= 2);
  });
  record('runQueue retry with attempt number', async () => {
    const seen = [];
    const res = await SC.runQueue([{ id: 'flaky' }], async (j, ctx) => { seen.push(ctx.attempt); if (ctx.attempt < 2) throw new Error('again'); return 'ok'; }, { retries: 1 });
    eq(res.ok, true); deep(seen, [1, 2]);
  });
  record('runQueue failure blocks dependents', async () => {
    const res = await SC.runQueue([{ id: 'root' }, { id: 'bad', deps: ['root'] }, { id: 'child', deps: ['bad'] }], async (j) => { if (j.id === 'bad') throw new Error('x'); return j.id; }, { retries: 0, concurrency: 2 });
    eq(res.ok, false); eq(res.status.bad, 'failed'); eq(res.status.child, 'blocked');
  });
  record('runQueue file locks prevent overlapping writers', async () => {
    const st = ST.open(tmp()); let active = 0; let max = 0;
    await SC.runQueue([{ id: 'w1', files: ['a.js'] }, { id: 'w2', files: ['a.js'] }], async () => { active++; max = Math.max(max, active); await sleep(40); active--; }, { state: st, concurrency: 2 });
    eq(max, 1); deep(st.state.locks, {});
  });
  record('spawnPool + withTimeout', async () => {
    const r = await SC.spawnPool([{ name: 'a', cmd: 'node -e "console.log(1)"' }, { name: 'b', cmd: 'node -e "process.exit(2)"' }], { cwd: tmp() });
    eq(r.passed, 1); eq(r.failed, 1); eq(r.results[0].stdout.trim(), '1');
    eq(await SC.withTimeout(Promise.resolve('x'), 200), 'x');
    let rejected = false; try { await SC.withTimeout(sleep(200), 20); } catch { rejected = true; } eq(rejected, true);
  });

  /* ------------------------------------------------------------ metrics */
  group('metrics');
  record('formatDuration + estimateTokens + bar', () => {
    eq(MT.formatDuration(500), '500 ms'); eq(MT.formatDuration(1500), '1.5 s'); eq(MT.formatDuration(1375000), '22m 55s'); eq(MT.formatDuration(7200000), '2.00 h');
    eq(MT.estimateTokens('abcdefgh'), 2); eq(MT.bar(5, 10, 10), '█████░░░░░');
  });
  record('projectBulkWrite 100k math', () => {
    const p = MT.projectBulkWrite({ totalLines: 100000, maxLines: 500, concurrency: 8, secondsPerChunk: 45 });
    eq(p.chunks, 200); eq(p.waves, 25); eq(p.wallSeconds, 1375); eq(p.wallHuman, '22m 55s'); eq(p.speedup, 8); eq(p.effectiveLinesPerSec, 72.7); eq(p.sequentialSeconds, 11000);
  });
  record('throughput rates', () => {
    const t = MT.throughput({ lines: 1000, chunks: 2, ms: 2000, workers: 2 });
    eq(t.linesPerSec, 500); eq(t.chunksPerMin, 60); eq(t.perWorkerLinesPerSec, 250);
  });

  /* ------------------------------------------------------------ blueprints */
  group('blueprints');
  record('registry has 13 blueprints with unique ids', () => {
    const ids = BP.listBlueprints().map((b) => b.id); eq(ids.length, 13); eq(new Set(ids).size, 13); throws(() => BP.getBlueprint('nope'), /unknown blueprint/);
  });
  record('every blueprint generates placeholder-free deterministic output', () => {
    for (const b of BP.listBlueprints()) {
      const g = BP.generateBlueprint(b.id, { name: 'demo' });
      ok(g.stats.files >= 5, `${b.id} files`); ok(g.stats.lines >= 150, `${b.id} lines`); deep(g.placeholders, [], `${b.id} placeholders`);
      const g2 = BP.generateBlueprint(b.id, { name: 'demo' });
      eq(U.sha256(g.files.map((f) => f.content).join('')), U.sha256(g2.files.map((f) => f.content).join('')));
    }
  });
  record('express blueprint with entity passes its own tests', () => {
    const dir = tmp('cf-selftest-express-');
    const r = BP.writeBlueprint('node-express-rest', { name: 'task-api', entities: [{ name: 'Task', fields: [{ name: 'title', type: 'string', required: true }, { name: 'done', type: 'boolean', required: false }] }] }, dir, { noOverwrite: true });
    eq(r.ok, true); ok(r.written.some((f) => f.path === 'src/models/task.js'));
    const t = VF.runCommand('node --test', { cwd: dir, timeoutMs: 60000 });
    eq(t.ok, true, t.stdoutTail || t.stderrTail); ok(t.stdoutTail.includes('fail 0'));
  });
  record('cli-tool blueprint runs and its CLI executes', () => {
    const dir = tmp('cf-selftest-cli-');
    const r = BP.writeBlueprint('cli-tool', { name: 'demo' }, dir, { noOverwrite: true }); eq(r.ok, true);
    const t = VF.runCommand('node --test', { cwd: dir, timeoutMs: 60000 }); eq(t.ok, true); ok(t.stdoutTail.includes('pass 6'));
    const h = VF.runCommand('node bin/demo.js hello --name Asha', { cwd: dir, timeoutMs: 15000 }); eq(h.ok, true); ok(h.stdoutTail.includes('Asha'));
    const bad = VF.runCommand('node bin/demo.js nope', { cwd: dir, timeoutMs: 15000 }); eq(bad.code, 1);
  });
  record('pickBlueprint stack mapping', () => {
    eq(BP.pickBlueprint('express-api'), 'node-express-rest'); eq(BP.pickBlueprint('fastapi'), 'python-fastapi'); eq(BP.pickBlueprint('react-vite'), 'react-vite'); eq(BP.pickBlueprint('html-static'), 'static-html'); eq(BP.pickBlueprint(undefined, 'cli tool'), 'cli-tool');
  });

  /* ------------------------------------------------------------ parallel engines */
  group('parallel engines');
  record('parwriter: parallel write of 8 files verifies content and ledger', async () => {
    const root = tmp('cf-selftest-pw-');
    const files = {}; for (let i = 0; i < 8; i++) files[`src/p${i}.js`] = `export function p${i}(x) {\n  return x + ${i};\n}\n`;
    const r = await PW.writeFilesParallel(root, files, { concurrency: 4, maxChunkLines: 500 });
    eq(r.ok, true); eq(r.count, 8); eq(r.lines, 24); eq(r.failed.length, 0);
    eq(U.sha256(fs.readFileSync(path.join(root, 'src', 'p5.js'), 'utf8')), U.sha256(files['src/p5.js']));
    const st = ST.open(root); eq(Object.keys(st.state.files).length, 8); eq(st.state.stats.linesWritten, 24);
  });
  record('depgraph: chain + cycle + orphan detection', () => {
    const root = tmp('cf-selftest-dg-');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.js'), "import './b.js';\nexport const a = 1;\n");
    fs.writeFileSync(path.join(root, 'src', 'b.js'), "import './c.js';\nexport const b = 2;\n");
    fs.writeFileSync(path.join(root, 'src', 'c.js'), 'export const c = 3;\n');
    fs.writeFileSync(path.join(root, 'src', 'x.js'), "import './y.js';\nexport const x = 1;\n");
    fs.writeFileSync(path.join(root, 'src', 'y.js'), "import './x.js';\nexport const y = 2;\n");
    fs.writeFileSync(path.join(root, 'src', 'lonely.js'), 'export const l = 0;\n');
    const g = DG.buildGraph(root);
    eq(g.stats.files, 6); eq(g.stats.edges, 4); eq(g.stats.cycles, 1); eq(g.cycles[0].length, 2);
    const pos = Object.fromEntries(g.topoOrder.map((n, i) => [n, i]));
    ok(pos['src/c.js'] < pos['src/b.js'] && pos['src/b.js'] < pos['src/a.js']);
    ok(g.orphans.includes('src/lonely.js'));
  });
  record('codemetrics: totals + complexity + TODOs', () => {
    const m = CM.analyzeText('export function f(x) {\n  if (x) {\n    return 1;\n  }\n  return 0; // TODO\n}\n', { path: 'f.js' });
    eq(m.language, 'javascript'); eq(m.functions, 1); eq(m.code, 6); eq(m.comment, 0); eq(m.todos, 1); eq(m.decisions, 1);
  });
  record('semver: compare, bump, satisfies, maxSatisfying', () => {
    eq(SV.compare('1.2.3', '1.10.0'), -1); eq(SV.bump('1.2.3', 'minor'), '1.3.0'); eq(SV.bump('1.2.3', 'major'), '2.0.0');
    eq(SV.satisfies('1.5.0', '^1.2.0'), true); eq(SV.satisfies('2.0.0', '^1.2.0'), false); eq(SV.satisfies('1.2.9', '~1.2.3'), true);
    eq(SV.maxSatisfying(['1.0.0', '1.4.0', '2.0.0'], '^1.0.0'), '1.4.0');
  });

  /* ------------------------------------------------------------ AI engine (pure parts, no network) */
  group('ai engine');
  record('llm: config resolution + secret masking + loose JSON parsing', () => {
    const c = LLM.resolveConfig({}, { NVIDIA_API_KEY: 'nv-test-key-000011112222' });
    eq(c.provider, 'nvidia'); eq(c.disableThinking, true); eq(c.model, 'nvidia/nemotron-3.5-super-vl-120b-a12b');
    ok(c.fallbackModels.length >= 2); eq(LLM.maskSecret('nv-test-key-000011112222'), '••••2222');
    deep(LLM.parseJsonLoose('x {"a":1,"b":[2]} y').value, { a: 1, b: [2] });
    eq(LLM.parseJsonLoose('nope').ok, false);
    throws(() => LLM.resolveConfig({}, {}), /no AI provider configured/);
  });
  record('autotune: evaluate decides workers for healthy, saturated and rate-limited probes', () => {
    const single = { concurrency: 1, ok: 1, failed: 0, tokPerSec: 50 };
    const extrap = TA.evaluate([single, { concurrency: 4, ok: 4, failed: 0, tokPerSec: 190 }, { concurrency: 8, ok: 8, failed: 0, tokPerSec: 340 }], { minWorkers: 1, maxWorkers: 16 });
    eq(extrap.recommendedWorkers, 16); eq(extrap.saturated, false); ok(extrap.estParallelSpeedup > 5);
    const sat = TA.evaluate([single, { concurrency: 4, ok: 4, failed: 0, tokPerSec: 180 }, { concurrency: 8, ok: 8, failed: 0, tokPerSec: 185 }], { minWorkers: 1, maxWorkers: 16 });
    eq(sat.recommendedWorkers, 4); eq(sat.saturated, true);
    const rl = TA.evaluate([single, { concurrency: 4, ok: 2, failed: 2, tokPerSec: 80, rateLimited: true }], { minWorkers: 1, maxWorkers: 16 });
    eq(rl.recommendedWorkers, 2); eq(rl.rateLimited, true);
  });
  record('extract: fences, labelled multifile blocks, JSON file maps, cut-off detection', () => {
    const s = EX.extractSingle('intro\n```js\nexport const a = 1;\n```\nbye', { language: 'javascript' });
    eq(s.content, 'export const a = 1;\n');
    const m = EX.extractFiles('### FILE: src/a.js\n```js\nexport const a = 1;\n```\n### FILE: src/b.js\n```js\nexport const b = 2;\n```');
    eq(m.kind, 'multifile'); eq(m.files.length, 2); eq(m.files[1].path, 'src/b.js');
    const j = EX.extractFiles('{"files":{"src/c.js":"export const c = 3;"}}');
    eq(j.kind, 'json'); eq(j.files[0].path, 'src/c.js');
    eq(EX.looksIncomplete('```js\nexport function f() {\n  return 1;\n', 'length'), true);
    eq(EX.looksIncomplete('```js\nexport function f() {\n  return 1;\n}\n```\n', 'stop'), false);
  });
  record('megabuild: manifest normalization + wave sorting + cycle detection', () => {
    const m = MB.normalizeManifest([{ path: 'a.js', prompt: 'a' }, { path: 'b.js', prompt: 'b', deps: ['a.js'] }, { path: 'c.js', prompt: 'c', deps: ['a.js'] }]);
    eq(m.tasks.length, 3);
    const w = MB.waveSort(m.tasks);
    deep(w.map((x) => x.map((t) => t.path)), [['a.js'], ['b.js', 'c.js']]);
    throws(() => MB.waveSort([{ path: 'x.js', deps: ['y.js'] }, { path: 'y.js', deps: ['x.js'] }]), /cycle|unknown dependency/i);
  });

  /* ------------------------------------------------------------ registry */
  group('registry');
  record('all tools listed with cf_ prefix and object schemas', () => {
    const tools = REG.listTools(); eq(tools.length, 32); ok(tools.every((t) => t.name.startsWith('cf_') && t.inputSchema.type === 'object'));
  });
  record('cf_info / cf_doctor / cf_blueprints', async () => {
    const info = await REG.callTool('cf_info', {}); eq(info.name, 'codeforge'); eq(info.tools, 32);
    const doc = await REG.callTool('cf_doctor', { root: process.cwd() }); eq(doc.ok, true);
    const bps = await REG.callTool('cf_blueprints', {}); eq(bps.count, 13);
  });
  record('cf_plan → cf_tasks → cf_task_next → cf_task_update', async () => {
    const root = tmp();
    const plan = await REG.callTool('cf_plan', { root, text: 'name: reg-demo\nstack: cli tool\n- entity: Note: body:text' });
    ok(plan.tasks.length >= 5); const next = await REG.callTool('cf_task_next', { root });
    eq(next.ready[0].id, 'plan');
    const upd = await REG.callTool('cf_task_update', { root, id: 'plan', status: 'done', proof: 'x' }); eq(upd.task.status, 'done');
    const next2 = await REG.callTool('cf_task_next', { root }); ok(next2.ready.every((t) => t.id !== 'plan'));
    const tasks = await REG.callTool('cf_tasks', { root, status: 'done' }); eq(tasks.summary.byStatus.done, 1);
  });
  record('cf_split / cf_write / cf_write_begin+chunk / cf_write_resume / cf_write_abort', async () => {
    const root = tmp();
    const sp = await REG.callTool('cf_split', { content: 'export const a = 1;\n', path: 'a.js' }); eq(sp.verified, true);
    const w = await REG.callTool('cf_write', { root, path: 'x.js', content: 'export const x = 1;\n' }); eq(w.ok, true);
    const b = await REG.callTool('cf_write_begin', { root, path: 'y.js', expectedLines: 1 });
    const c = await REG.callTool('cf_write_chunk', { root, session: b.sessionId, content: 'export const y = 2;\n', last: true }); eq(c.done, true);
    const b2 = await REG.callTool('cf_write_begin', { root, path: 'z.js' });
    const a = await REG.callTool('cf_write_abort', { root, session: b2.sessionId }); eq(a.aborted, b2.sessionId);
    const res = await REG.callTool('cf_write_resume', { root }); deep(res.open, []);
  });
  record('cf_write_many + cf_syntax + cf_verify + cf_proofs + cf_state + cf_resume', async () => {
    const root = tmp();
    const many = await REG.callTool('cf_write_many', { root, files: { 'src/a.js': 'export const a = 1;\n', 'src/b.js': 'export const b = 2;\n' } }); eq(many.count, 2);
    const syn = await REG.callTool('cf_syntax', { root, files: ['src/a.js', 'src/b.js'] }); eq(syn.ok, true);
    const ver = await REG.callTool('cf_verify', { root, commands: ['node --check src/a.js'] }); eq(ver.verdict, 'PASS');
    const proofs = await REG.callTool('cf_proofs', { root }); eq(proofs.proofs.length, 1);
    const st = await REG.callTool('cf_state', { root }); eq(st.files, 2);
    const re = await REG.callTool('cf_resume', { root }); eq(re.openWrites.length, 0);
  });
  record('cf_blueprint write + cf_schedule + cf_metrics + cf_jobs_plan', async () => {
    const root = tmp();
    const bp = await REG.callTool('cf_blueprint', { blueprint: 'static-html', spec: { name: 'site' }, write: true, root }); eq(bp.ok, true);
    ok(fs.existsSync(path.join(root, 'index.html')));
    await REG.callTool('cf_plan', { root, text: 'name: sch\nstack: cli tool\n- entity: Note: body:text' });
    const sch = await REG.callTool('cf_schedule', { root, concurrency: 4 }); ok(sch.waves.length >= 2);
    const jobs = await REG.callTool('cf_jobs_plan', { root }); eq(jobs.jobCount, jobs.jobs.length); ok(jobs.jobCount >= 7);
    const met = await REG.callTool('cf_metrics', { totalLines: 50000, concurrency: 4 }); eq(met.projection.chunks, 100);
  });
  record('unknown tool throws with available list', async () => {
    let err = null; try { await REG.callTool('cf_nope', {}); } catch (e) { err = e; }
    ok(err && /unknown tool: cf_nope/.test(err.message));
  });

  /* ------------------------------------------------------------ server protocol */
  group('server');
  record('handleMessage initialize / tools/list / tools/call / errors', async () => {
    const init = await SERVER.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    eq(init.result.serverInfo.name, 'codeforge'); eq(init.result.protocolVersion, '2025-06-18');
    const list = await SERVER.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    eq(list.result.tools.length, 32);
    eq(await SERVER.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
    const ping = await SERVER.handleMessage({ jsonrpc: '2.0', id: 3, method: 'ping' }); deep(ping.result, {});
    const badMethod = await SERVER.handleMessage({ jsonrpc: '2.0', id: 4, method: 'x/y' }); eq(badMethod.error.code, -32601);
    const invalid = await SERVER.handleMessage({ id: 5 }); eq(invalid.error.code, -32600);
    const call = await SERVER.handleMessage({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'cf_info', arguments: {} } });
    eq(call.result.isError, false); eq(JSON.parse(call.result.content[0].text).name, 'codeforge');
    const badTool = await SERVER.handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'cf_nope', arguments: {} } });
    eq(badTool.result.isError, true);
  });

  /* ------------------------------------------------------------ run + report */
  for (const t of tests) {
    try { await t.fn(); results.push({ section: t.section, name: t.name, ok: true }); }
    catch (e) { results.push({ section: t.section, name: t.name, ok: false, error: e && e.message ? e.message : String(e) }); }
  }
  for (const d of tmpRoots) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  if (process.argv.includes('--json')) {
    process.stdout.write(JSON.stringify({ total: results.length, passed, failed, results }, null, 2) + '\n');
  } else {
    let lastSection = '';
    for (const r of results) {
      if (r.section !== lastSection) { console.log(`\n[${r.section}]`); lastSection = r.section; }
      console.log(`  ${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.ok ? '' : ' — ' + r.error}`);
    }
    console.log(`\nRESULT: ${failed === 0 ? 'PASS' : 'FAIL'} ${passed}/${results.length} assertions`);
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('selftest crashed:', e && e.stack ? e.stack : e); process.exit(1); });
