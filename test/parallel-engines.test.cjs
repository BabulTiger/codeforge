'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const ROOT = path.join(__dirname, '..');
const PW = require(path.join(ROOT, 'src', 'parwriter.cjs'));
const DG = require(path.join(ROOT, 'src', 'depgraph.cjs'));
const CM = require(path.join(ROOT, 'src', 'codemetrics.cjs'));
const SV = require(path.join(ROOT, 'src', 'semver.cjs'));
const ST = require(path.join(ROOT, 'src', 'state.cjs'));
const REG = require(path.join(ROOT, 'src', 'registry.cjs'));
const U = require(path.join(ROOT, 'src', 'util.cjs'));

function tmp(t, prefix = 'cf-pe-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function synthModule(i, fns = 10) {
  const out = [`// module ${i}`];
  for (let j = 0; j < fns; j++) {
    out.push(`export function m${i}_f${j}(x) {`);
    out.push(`  if (x > ${j}) {`);
    out.push(`    return x + ${i};`);
    out.push(`  }`);
    out.push(`  return ${j};`);
    out.push(`}`);
    out.push('');
  }
  return out.join('\n');
}

/* ================================================================== parwriter */
test('parwriter: writes a file map in parallel, verifies hashes, updates ledger + stats', async (t) => {
  const root = tmp(t);
  const files = {};
  for (let i = 0; i < 12; i++) files[`src/mod${i}.js`] = synthModule(i);
  const r = await PW.writeFilesParallel(root, files, { concurrency: 6 });
  assert.equal(r.ok, true);
  assert.equal(r.count, 12);
  assert.equal(r.total, 12);
  assert.equal(r.failed.length, 0);
  const expectedLines = Object.values(files).reduce((n, c) => n + U.countLines(c), 0);
  assert.equal(r.lines, expectedLines);
  assert.ok(r.workers <= 6 && r.workers >= 1);
  assert.ok(r.ms >= 0);
  assert.ok(r.linesPerSec > 0);
  for (let i = 0; i < 12; i++) {
    assert.equal(fs.readFileSync(path.join(root, 'src', `mod${i}.js`), 'utf8'), files[`src/mod${i}.js`]);
  }
  const state = ST.open(root);
  assert.equal(Object.keys(state.state.files).length, 12);
  assert.equal(state.state.files['src/mod3.js'].hash, U.sha256(files['src/mod3.js']));
  assert.equal(state.state.stats.linesWritten, expectedLines);
  assert.equal(state.state.stats.chunksWritten, 12);
  // no part files left behind
  const tmpDir = path.join(root, '.forge', 'tmp');
  assert.equal(fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir).length : 0, 0);
});

test('parwriter: chunked assembly for big files (3000-line file, 500-line chunks)', async (t) => {
  const root = tmp(t);
  const big = Array.from({ length: 3000 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
  const r = await PW.writeFilesParallel(root, [{ path: 'src/big.js', content: big }], { maxChunkLines: 500 });
  assert.equal(r.ok, true);
  assert.equal(r.lines, 3000);
  assert.ok(r.chunks >= 2, `expected multiple chunks, got ${r.chunks}`);
  assert.equal(fs.readFileSync(path.join(root, 'src', 'big.js'), 'utf8'), big);
  const state = ST.open(root);
  assert.equal(state.state.files['src/big.js'].chunks, r.chunks);
  // a file written in one 3000-line chunk
  const one = await PW.writeFilesParallel(root, { 'src/one-chunk.js': big }, { maxChunkLines: 3000 });
  assert.equal(one.ok, true);
  assert.equal(one.chunks, 1);
  assert.equal(fs.readFileSync(path.join(root, 'src', 'one-chunk.js'), 'utf8'), big);
});

test('parwriter: only-filter, noOverwrite, array input and no temp leftovers', async (t) => {
  const root = tmp(t);
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'const a = "user";\n');
  const r = await PW.writeFilesParallel(root, [
    { path: 'src/a.js', content: 'const a = "new";\n' },
    { path: 'src/b.js', content: 'const b = "new";\n' },
    { path: 'docs/x.md', content: '# x\n' },
  ], { only: ['src/'], noOverwrite: true });
  assert.equal(r.ok, true);
  assert.equal(r.count, 1);
  assert.ok(r.skipped.includes('src/a.js'));
  assert.ok(r.skipped.includes('docs/x.md'));
  assert.equal(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), 'const a = "user";\n');
  assert.equal(fs.readFileSync(path.join(root, 'src', 'b.js'), 'utf8'), 'const b = "new";\n');
  assert.equal(fs.existsSync(path.join(root, 'docs', 'x.md')), false);
});

test('parwriter: a failing file (path traversal) does not block other files', async (t) => {
  const root = tmp(t);
  const r = await PW.writeFilesParallel(root, { 'src/ok.js': 'export const ok = 1;\n', '../escape.js': 'bad\n' }, { concurrency: 2 });
  assert.equal(r.ok, false);
  assert.equal(r.count, 1);
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0].error, /refusing path outside root/);
  assert.equal(fs.readFileSync(path.join(root, 'src', 'ok.js'), 'utf8'), 'export const ok = 1;\n');
});

/* ================================================================== depgraph */
test('depgraph: extract functions parse JS, Python and Go imports', () => {
  const js = "import fs from 'node:fs';\nimport { a as b } from './b.js';\nexport { c } from './c';\nconst x = require('./x.cjs');\n// import fake from './fake.js';\n";
  assert.deepEqual(DG.extractJsImports(js), ['node:fs', './b.js', './c', './x.cjs']);
  const py = 'import os\nimport sys, json\nfrom .util import helper\nfrom pkg.mod import x as y\n"""import nope\n"""\n';
  assert.deepEqual(DG.extractPythonImports(py), ['os', 'sys', 'json', '.util', 'pkg.mod']);
  const go = 'package main\nimport (\n  "fmt"\n  "net/http"\n  _ "github.com/x/y"\n)\nimport "strings"\n';
  assert.deepEqual(DG.extractGoImports(go), ['fmt', 'net/http', 'github.com/x/y', 'strings']);
});

test('depgraph: buildGraph fixture — edges, cycles, topo order, external, orphans', (t) => {
  const root = tmp(t, 'cf-dg-');
  const w = (rel, content) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), content); };
  w('src/a.js', "import { b } from './b.js';\nimport fs from 'node:fs';\nexport const a = () => b + fs.sep;\n");
  w('src/b.js', "import { c } from './c.js';\nexport const b = c + 1;\n");
  w('src/c.js', 'export const c = 1;\n');
  w('src/cycle1.js', "import './cycle2.js';\nexport const one = 1;\n");
  w('src/cycle2.js', "import './cycle1.js';\nexport const two = 2;\n");
  w('src/orphan.js', 'export const lonely = true;\n');
  w('src/a.test.js', "import test from 'node:test';\nimport { a } from './a.js';\n");
  w('py/pkg/__init__.py', '');
  w('py/pkg/util.py', 'VALUE = 1\n');
  w('py/pkg/config.py', 'from .util import VALUE\nSETTING = VALUE + 1\n');
  w('py/pkg/main.py', 'import config\n');
  w('go/cmd/main.go', 'package main\nimport (\n  "fmt"\n  "github.com/acme/lib"\n)\nfunc main() { fmt.Println(lib.X) }\n');
  w('README.md', '# not code\n');

  const g = DG.buildGraph(root);
  assert.equal(g.stats.files, 12);
  const edgeSet = new Set(g.edges.map((e) => `${e.from}>${e.to}`));
  assert.ok(edgeSet.has('src/a.js>src/b.js'));
  assert.ok(edgeSet.has('src/b.js>src/c.js'));
  assert.ok(edgeSet.has('src/cycle1.js>src/cycle2.js'));
  assert.ok(edgeSet.has('src/cycle2.js>src/cycle1.js'));
  assert.ok(edgeSet.has('py/pkg/config.py>py/pkg/util.py'), JSON.stringify(g.edges.filter((e) => e.from.startsWith('py'))));
  assert.equal(g.cycles.length, 1);
  assert.deepEqual(g.cycles[0], ['src/cycle1.js', 'src/cycle2.js']);
  const pos = Object.fromEntries(g.topoOrder.map((n, i) => [n, i]));
  assert.equal(g.topoOrder.length, 12);
  assert.ok(pos['src/c.js'] < pos['src/b.js'], 'dependency c comes before importer b');
  assert.ok(pos['src/b.js'] < pos['src/a.js']);
  const ext = Object.fromEntries(g.external.map((e) => [e.name, e.uses]));
  assert.equal(ext.fs, 1);
  assert.equal(ext.fmt, 1);
  assert.equal(ext['github.com/acme/lib'], 1);
  assert.ok(g.orphans.includes('src/orphan.js'));
  assert.ok(!g.orphans.includes('src/a.test.js'), 'test files are not orphans');
  assert.ok(!g.orphans.includes('src/c.js'), 'imported files are not orphans');
});

test('depgraph: self-import is a cycle and unresolved relative imports are reported', (t) => {
  const root = tmp(t, 'cf-dg2-');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'self.js'), "import './self.js';\nexport const x = 1;\n");
  fs.writeFileSync(path.join(root, 'src', 'missing.js'), "import './nope.js';\nexport const y = 2;\n");
  const g = DG.buildGraph(root);
  assert.deepEqual(g.cycles, [['src/self.js']]);
  assert.equal(g.unresolved.length, 1);
  assert.equal(g.unresolved[0].from, 'src/missing.js');
  assert.equal(g.unresolved[0].spec, './nope.js');
});

/* ================================================================== codemetrics */
test('codemetrics: analyzeText counts lines/code/comment/blank/functions/decisions/todos', () => {
  const js = [
    '// header comment',
    'export function add(a, b) {',
    '  if (a && b) {',
    '    return a + b;',
    '  }',
    '  return a || b;',
    '}',
    '',
    '/* block',
    '   comment */',
    'const done = true; // TODO: remove flag',
    '',
  ].join('\n');
  const m = CM.analyzeText(js, { path: 'src/sample.js' });
  assert.equal(m.language, 'javascript');
  assert.equal(m.lines, 11);
  assert.equal(m.blank, 2);
  assert.equal(m.comment, 3);
  assert.equal(m.code, 7);
  assert.equal(m.functions, 1);
  assert.equal(m.todos, 1);
  assert.equal(m.decisions, 3, 'if + && + || in return');
  assert.equal(m.complexity, 4);
  assert.ok(m.maxFunctionComplexity >= 3);
  assert.equal(m.topComplexFunctions[0].name, 'add');
  const py = 'class Foo:\n    """doc"""\n    def bar(self, x):\n        if x:\n            for i in range(3):\n                print(i)\n        return x\n\n# note\n';
  const pm = CM.analyzeText(py, { path: 'app.py' });
  assert.equal(pm.language, 'python');
  assert.equal(pm.classes, 1);
  assert.equal(pm.functions, 1);
  assert.ok(pm.decisions >= 2, `python decisions ${pm.decisions} should count if + for`);
  assert.equal(CM.languageFromExt('x.tsx'), 'typescript');
  assert.equal(CM.languageFromExt('x.unknown'), 'text');
});

test('codemetrics: analyzeWorkspace aggregates totals, byLanguage, largest and todos', (t) => {
  const root = tmp(t, 'cf-cm-');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'export function a(x) {\n  if (x) return 1;\n  return 2;\n}\n');
  fs.writeFileSync(path.join(root, 'src', 'b.py'), 'def b(x):\n    if x:\n        return 1\n    return 2\n');
  fs.writeFileSync(path.join(root, 'src', 'todo.js'), '// TODO fix\nexport const t = 1;\n');
  const m = CM.analyzeWorkspace(root, { top: 5, includeFiles: true });
  assert.equal(m.totals.files, 3);
  assert.equal(m.totals.lines, 4 + 4 + 2);
  assert.equal(m.totals.code, 4 + 4 + 1);
  assert.equal(m.totals.comment, 0 + 0 + 1);
  assert.equal(m.totals.todos, 1);
  assert.equal(m.totals.functions, 2);
  assert.equal(m.byLanguage.javascript.files, 2);
  assert.equal(m.byLanguage.python.files, 1);
  assert.equal(m.largest[0].lines, 4);
  assert.equal(m.withTodos.length, 1);
  assert.equal(m.withTodos[0].path, 'src/todo.js');
  assert.equal(m.averages.linesPerFile, Math.round(10 / 3));
  assert.equal(m.files.length, 3);
  assert.throws(() => CM.analyzeFile(root, 'src/missing.js'), /cannot read file/);
});

/* ================================================================== semver */
test('semver: parse, valid, compare with prerelease rules', () => {
  const p = SV.parse('1.2.3-beta.1+build.5');
  assert.equal(p.major, 1); assert.equal(p.minor, 2); assert.equal(p.patch, 3);
  assert.deepEqual(p.prerelease, ['beta', 1]);
  assert.deepEqual(p.build, ['build', '5']);
  assert.equal(SV.parse('nope'), null);
  assert.equal(SV.valid('v1.2.3'), '1.2.3');
  assert.equal(SV.valid('1.2'), null);
  assert.equal(SV.compare('1.2.3', '1.10.0'), -1);
  assert.equal(SV.compare('2.0.0', '1.9.9'), 1);
  assert.equal(SV.compare('1.0.0', '1.0.0'), 0);
  assert.equal(SV.compare('1.0.0-alpha', '1.0.0'), -1);
  assert.equal(SV.compare('1.0.0-alpha', '1.0.0-alpha.1'), -1);
  assert.equal(SV.compare('1.0.0-alpha.1', '1.0.0-beta'), -1);
  assert.equal(SV.compare('1.0.0-1', '1.0.0-alpha'), -1, 'numeric < alphanumeric');
  assert.throws(() => SV.compare('x', '1.0.0'), /invalid version/);
});

test('semver: bump for all types', () => {
  assert.equal(SV.bump('1.2.3', 'major'), '2.0.0');
  assert.equal(SV.bump('1.2.3', 'minor'), '1.3.0');
  assert.equal(SV.bump('1.2.3', 'patch'), '1.2.4');
  assert.equal(SV.bump('1.2.3', 'premajor'), '2.0.0-beta.1');
  assert.equal(SV.bump('1.2.3', 'preminor'), '1.3.0-beta.1');
  assert.equal(SV.bump('1.2.3', 'prepatch'), '1.2.4-beta.1');
  assert.equal(SV.bump('1.2.3-beta.1', 'prerelease'), '1.2.3-beta.2');
  assert.equal(SV.bump('1.2.3', 'prerelease'), '1.2.3-beta.1');
  assert.equal(SV.bump('1.2.3', 'premajor', 'rc'), '2.0.0-rc.1');
  assert.throws(() => SV.bump('1.2.3', 'weird'), /unknown bump type/);
});

test('semver: satisfies covers caret, tilde, comparators, wildcards, hyphen, OR and prereleases', () => {
  assert.equal(SV.satisfies('1.2.3', '^1.2.3'), true);
  assert.equal(SV.satisfies('1.9.9', '^1.2.3'), true);
  assert.equal(SV.satisfies('2.0.0', '^1.2.3'), false);
  assert.equal(SV.satisfies('1.2.2', '^1.2.3'), false);
  assert.equal(SV.satisfies('0.2.5', '^0.2.3'), true);
  assert.equal(SV.satisfies('0.3.0', '^0.2.3'), false);
  assert.equal(SV.satisfies('0.0.3', '^0.0.3'), true);
  assert.equal(SV.satisfies('0.0.4', '^0.0.3'), false);
  assert.equal(SV.satisfies('1.2.9', '~1.2.3'), true);
  assert.equal(SV.satisfies('1.3.0', '~1.2.3'), false);
  assert.equal(SV.satisfies('1.9.0', '~1'), true);
  assert.equal(SV.satisfies('2.0.0', '~1'), false);
  assert.equal(SV.satisfies('1.5.0', '>=1.2.0 <2.0.0'), true);
  assert.equal(SV.satisfies('2.0.0', '>=1.2.0 <2.0.0'), false);
  assert.equal(SV.satisfies('1.2.3', '=1.2.3'), true);
  assert.equal(SV.satisfies('1.2.4', '=1.2.3'), false);
  assert.equal(SV.satisfies('1.9.9', '1.x'), true);
  assert.equal(SV.satisfies('2.0.0', '1.x'), false);
  assert.equal(SV.satisfies('1.2.9', '1.2.x'), true);
  assert.equal(SV.satisfies('3.1.0', '*'), true);
  assert.equal(SV.satisfies('1.5.0', '1.2.3 - 2.0.0'), true);
  assert.equal(SV.satisfies('2.0.0', '1.2.3 - 2.0.0'), true);
  assert.equal(SV.satisfies('2.0.1', '1.2.3 - 2.0.0'), false);
  assert.equal(SV.satisfies('2.5.0', '^1.0.0 || ^2.0.0'), true);
  assert.equal(SV.satisfies('3.0.0', '^1.0.0 || ^2.0.0'), false);
  assert.equal(SV.satisfies('2.0.0-rc.1', '^1.0.0'), false);
  assert.equal(SV.satisfies('1.2.3-beta.2', '>=1.2.3-beta.1'), true);
  assert.equal(SV.satisfies('not-a-version', '^1.0.0'), false);
});

test('semver: sortVersions and maxSatisfying', () => {
  const list = ['1.10.0', '1.2.0', '2.0.0-beta.1', '1.2.3', '0.9.9'];
  assert.deepEqual(SV.sortVersions(list), ['0.9.9', '1.2.0', '1.2.3', '1.10.0', '2.0.0-beta.1']);
  assert.deepEqual(SV.sortVersions(list, true)[0], '2.0.0-beta.1');
  assert.equal(SV.maxSatisfying(list, '^1.0.0'), '1.10.0');
  assert.equal(SV.maxSatisfying(list, '~1.2.0'), '1.2.3');
  assert.equal(SV.maxSatisfying(list, '>=2.0.0'), null);
  assert.equal(SV.maxSatisfying(['1.0.0', 'bad'], '^1.0.0'), '1.0.0');
});

/* ================================================================== registry tools */
test('registry: cf_write_parallel, cf_depgraph, cf_codemetrics, cf_semver work through callTool', async (t) => {
  const root = tmp(t, 'cf-rt-');
  const par = await REG.callTool('cf_write_parallel', { root, files: { 'src/a.js': "import { b } from './b.js';\nexport function a() { return b + 1; }\n", 'src/b.js': 'export const b = 1;\n' }, concurrency: 2 });
  assert.equal(par.ok, true);
  assert.equal(par.count, 2);
  assert.equal(par.lines, 3);
  const graph = await REG.callTool('cf_depgraph', { root });
  assert.equal(graph.stats.files, 2);
  assert.equal(graph.stats.edges, 1);
  assert.deepEqual(graph.cycles, []);
  assert.deepEqual(graph.topoOrder, ['src/b.js', 'src/a.js'], 'dependencies come before importers');
  const metrics = await REG.callTool('cf_codemetrics', { root });
  assert.equal(metrics.totals.files, 2);
  assert.equal(metrics.totals.lines, 3);
  assert.equal(metrics.totals.functions, 1);
  const sv1 = await REG.callTool('cf_semver', { op: 'bump', version: '1.2.3', type: 'minor' });
  assert.equal(sv1.next, '1.3.0');
  const sv2 = await REG.callTool('cf_semver', { op: 'satisfies', version: '1.5.0', range: '^1.2.0' });
  assert.equal(sv2.satisfies, true);
  const sv3 = await REG.callTool('cf_semver', { op: 'maxSatisfying', versions: ['1.0.0', '1.4.0', '2.0.0'], range: '^1.0.0' });
  assert.equal(sv3.max, '1.4.0');
  assert.equal(REG.TOOLS.length, 32);
  await assert.rejects(() => REG.callTool('cf_semver', { op: 'nope' }), /unknown semver op/);
});
