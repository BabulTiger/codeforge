'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const PL = require(path.join(__dirname, '..', 'src', 'planner.cjs'));
const VF = require(path.join(__dirname, '..', 'src', 'verifier.cjs'));
const ST = require(path.join(__dirname, '..', 'src', 'state.cjs'));

function tmp(t, prefix = 'cf-pv-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/* ================================================================== planner */
test('planner: detectStack maps every supported stack and defaults to ts-library', () => {
  const cases = [
    ['build a next.js app router dashboard', 'nextjs'],
    ['react vite spa with jsx', 'react-vite'],
    ['vue single page app', 'vue-vite'],
    ['sveltekit marketing site', 'sveltekit'],
    ['express rest api with node api', 'express-api'],
    ['fastapi python api service', 'fastapi'],
    ['django blog with admin', 'django'],
    ['flask microservice', 'flask'],
    ['go service for billing', 'go-service'],
    ['rust cli parser', 'rust-cli'],
    ['typescript library / npm package sdk', 'ts-library'],
    ['static site landing page html only', 'html-static'],
    ['command-line cli tool', 'cli-tool'],
    ['something totally generic', 'ts-library'],
  ];
  for (const [text, expected] of cases) assert.equal(PL.detectStack(text).id, expected, text);
  assert.equal(PL.STACKS.length, 13);
  assert.equal(PL.detectStack('').id, 'ts-library');
});

test('planner: parseEntityLine parses fields, types and flags', () => {
  const e = PL.parseEntityLine('User: id, name:string, email:string(unique), age:integer(optional), score:number, active:boolean, createdAt:date');
  assert.equal(e.name, 'User');
  assert.equal(e.table, 'users');
  const byName = Object.fromEntries(e.fields.map((f) => [f.name, f]));
  assert.equal(byName.id.type, 'id');
  assert.equal(byName.id.required, true);
  assert.equal(byName.name.type, 'string');
  assert.equal(byName.email.unique, true);
  assert.equal(byName.email.required, true);
  assert.equal(byName.age.type, 'integer');
  assert.equal(byName.age.required, false);
  assert.equal(byName.score.type, 'number');
  assert.equal(byName.active.type, 'boolean');
  assert.equal(byName.createdAt.type, 'date');
  assert.equal(PL.parseEntityLine('Widget').name, 'Widget');
  assert.equal(PL.parseEntityLine('BlogPost: title:text').table, 'blog_posts');
});

test('planner: normalizeFieldType covers all families', () => {
  assert.equal(PL.normalizeFieldType('int'), 'integer');
  assert.equal(PL.normalizeFieldType('bigint'), 'integer');
  assert.equal(PL.normalizeFieldType('integer'), 'integer');
  assert.equal(PL.normalizeFieldType('float'), 'number');
  assert.equal(PL.normalizeFieldType('double'), 'number');
  assert.equal(PL.normalizeFieldType('decimal'), 'number');
  assert.equal(PL.normalizeFieldType('number'), 'number');
  assert.equal(PL.normalizeFieldType('bool'), 'boolean');
  assert.equal(PL.normalizeFieldType('boolean'), 'boolean');
  assert.equal(PL.normalizeFieldType('date'), 'date');
  assert.equal(PL.normalizeFieldType('timestamp'), 'date');
  assert.equal(PL.normalizeFieldType('uuid'), 'id');
  assert.equal(PL.normalizeFieldType('id'), 'id');
  assert.equal(PL.normalizeFieldType('json'), 'json');
  assert.equal(PL.normalizeFieldType('array'), 'json');
  assert.equal(PL.normalizeFieldType('text'), 'text');
  assert.equal(PL.normalizeFieldType('string'), 'string');
  assert.equal(PL.normalizeFieldType('varchar'), 'string');
});

test('planner: parseSpec reads markdown sections, key-values, bullets and entities', () => {
  const md = [
    '# Task API',
    'Manage tasks for small teams.',
    'stack: express rest api',
    '## Features',
    '- create tasks',
    '- mark tasks done',
    '## Entities',
    '- entity: Task: title:string, done:boolean, due:date',
    '- entity: Team: name:string(unique)',
    '## Files',
    '- file: src/lib/extra.js',
    '## Constraints',
    '- no external dependencies',
  ].join('\n');
  const spec = PL.parseSpec(md);
  assert.equal(spec.name, 'task-api');
  assert.equal(spec.stack, 'express rest api');
  assert.deepEqual(spec.features, ['create tasks', 'mark tasks done']);
  assert.equal(spec.entities.length, 2);
  assert.equal(spec.entities[0].name, 'Task');
  assert.equal(spec.entities[0].table, 'tasks');
  assert.deepEqual(spec.files, ['src/lib/extra.js']);
  assert.deepEqual(spec.constraints, ['no external dependencies']);
  const obj = PL.parseSpec({ name: 'x' });
  assert.equal(obj.name, 'x');
  const bare = PL.parseSpec(42);
  assert.equal(bare.name, 'project');
});

test('planner: buildPlan produces a valid deterministic task graph', () => {
  const md = 'name: task-api\nstack: express rest api\n- entity: Task: title:string, done:boolean\n- file: src/lib/util.js';
  const plan = PL.buildPlan(md);
  assert.equal(plan.project.name, 'task-api');
  assert.equal(plan.project.stack, 'express-api');
  assert.equal(plan.project.language, 'javascript');
  assert.equal(plan.project.testCommand, 'node --test');
  const ids = plan.tasks.map((t) => t.id);
  assert.equal(ids[0], 'plan');
  assert.equal(ids[ids.length - 1], 'verify');
  assert.deepEqual(ids, ['plan', 'pkg', 'readme', 'gitignore', 'entity-task-model', 'entity-task-routes', 'entity-task-tests', 'file:src-lib-util-js', 'verify']);
  assert.equal(plan.stats.tasks, 9);
  assert.equal(plan.stats.files, 7);
  const idSet = new Set(ids);
  for (const t of plan.tasks) for (const d of t.dependsOn) assert.ok(idSet.has(d), `task ${t.id} depends on missing ${d}`);
  assert.deepEqual(plan.byId.verify.dependsOn, ['pkg', 'readme', 'gitignore', 'entity-task-model', 'entity-task-routes', 'entity-task-tests', 'file:src-lib-util-js']);
  const plan2 = PL.buildPlan(md);
  assert.deepEqual(plan2.tasks.map((t) => t.id), ids);
  assert.deepEqual(plan2.stats, plan.stats);
  const forced = PL.buildPlan(md, { stack: PL.STACKS.find((s) => s.id === 'fastapi') });
  assert.equal(forced.project.stack, 'fastapi');
  assert.equal(forced.project.testCommand, 'pytest');
});

test('planner: plan tasks topologically sort inside ForgeState', (t) => {
  const root = tmp(t);
  const st = ST.open(root);
  const plan = PL.buildPlan('name: ordering\nstack: cli tool\n- entity: Note: body:text\n- entity: Tag: label:string');
  for (const task of plan.tasks) st.addTask(task);
  const order = st.topoOrder();
  assert.equal(order.length, plan.tasks.length);
  const pos = Object.fromEntries(order.map((id, i) => [id, i]));
  assert.ok(pos.plan < pos.pkg);
  assert.ok(pos['entity-note-model'] < pos['entity-note-routes']);
  assert.ok(pos['entity-note-routes'] < pos['entity-note-tests']);
  assert.ok(pos['entity-tag-tests'] < pos.verify);
});

test('planner: estimateChunks scales with chunk size', () => {
  const plan = PL.buildPlan('name: chunks\nstack: express rest api\n- entity: Task: title:string');
  assert.equal(PL.estimateChunks(plan, 500), 6);
  assert.equal(PL.estimateChunks(plan, 100), 8);
  assert.equal(PL.estimateChunks(PL.buildPlan('name: empty'), 500), 3);
});

test('planner: taskBrief is self-contained and throws on unknown task', () => {
  const plan = PL.buildPlan('name: brief\nstack: express rest api\n- entity: Task: title:string, done:boolean');
  const brief = PL.taskBrief(plan, 'entity-task-routes', { owner: 'coder-1', maxChunkLines: 100 });
  assert.match(brief, /# Task entity-task-routes — Task routes/);
  assert.match(brief, /Owner: coder-1/);
  assert.match(brief, /Depends on: entity-task-model/);
  assert.match(brief, /src\\?\/routes\\?\/task.js/);
  assert.match(brief, /write in 2 chunks of ≤100 lines/);
  assert.match(brief, /## Entity: Task/);
  assert.match(brief, /title:string/);
  assert.match(brief, /## Done means/);
  assert.throws(() => PL.taskBrief(plan, 'nope'), /unknown task: nope/);
});

/* ================================================================== verifier */
test('verifier: syntaxCheck handles JS, JSON, Python availability and skips unknown', (t) => {
  const root = tmp(t);
  fs.writeFileSync(path.join(root, 'ok.js'), 'export function ok() { return 1; }\n');
  fs.writeFileSync(path.join(root, 'bad.js'), 'export function bad( { return 1; }\n');
  fs.writeFileSync(path.join(root, 'ok.json'), '{"a": [1, 2, 3]}\n');
  fs.writeFileSync(path.join(root, 'bad.json'), '{oops}\n');
  fs.writeFileSync(path.join(root, 'note.md'), '# hi\n');
  const goodJs = VF.syntaxCheck(root, 'ok.js');
  assert.equal(goodJs.ok, true);
  assert.equal(goodJs.path, 'ok.js');
  assert.equal(goodJs.kind, 'javascript');
  const badJs = VF.syntaxCheck(root, 'bad.js');
  assert.equal(badJs.ok, false);
  assert.equal(badJs.kind, 'javascript');
  assert.ok(badJs.error.length > 0);
  assert.equal(VF.syntaxCheck(root, 'ok.json').ok, true);
  assert.equal(VF.syntaxCheck(root, 'bad.json').ok, false);
  assert.deepEqual(VF.syntaxCheck(root, 'note.md'), { ok: true, path: 'note.md', kind: 'skipped' });
  const many = VF.syntaxCheckMany(root, ['ok.js', 'bad.js', 'ok.json']);
  assert.equal(many.ok, false);
  assert.equal(many.checked, 3);
  assert.equal(many.failed.length, 1);
  assert.equal(many.failed[0].path, 'bad.js');
  assert.equal(VF.syntaxCheckMany(root, ['ok.js', 'ok.json']).ok, true);
});

test('verifier: syntaxCheck catches CJS and ESM errors without relying on an ancestor package.json', (t) => {
  // Regression: `node --check <file>` can exit 0 on an ESM syntax error when the file has no ancestor
  // package.json (module-detection path in Node 20.19+/22/24.18). syntaxCheck must not depend on that.
  const root = tmp(t);
  fs.writeFileSync(path.join(root, 'esm-ok.js'), 'export const a = 1;\nexport default a;\n');
  fs.writeFileSync(path.join(root, 'esm-bad.js'), 'export const = ;\n');
  fs.writeFileSync(path.join(root, 'esm-bad2.js'), 'export function broken( {\n  return 1;\n}\n');
  fs.writeFileSync(path.join(root, 'cjs-ok.js'), 'const a = 1;\nmodule.exports = a;\n');
  fs.writeFileSync(path.join(root, 'cjs-bad.js'), 'const a = ;\nmodule.exports = a;\n');
  fs.writeFileSync(path.join(root, 'tla-ok.js'), 'const v = await Promise.resolve(1);\nexport default v;\n');
  fs.writeFileSync(path.join(root, 'm-ok.mjs'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(root, 'm-bad.mjs'), 'export const = ;\n');
  fs.writeFileSync(path.join(root, 'c-ok.cjs'), 'const a = 1;\nmodule.exports = a;\n');
  fs.writeFileSync(path.join(root, 'c-bad.cjs'), 'const = ;\n');

  assert.equal(VF.syntaxCheck(root, 'esm-ok.js').ok, true);
  assert.equal(VF.syntaxCheck(root, 'esm-bad.js').ok, false);
  assert.equal(VF.syntaxCheck(root, 'esm-bad2.js').ok, false);
  assert.match(VF.syntaxCheck(root, 'esm-bad.js').error, /SyntaxError|Unexpected/);
  assert.equal(VF.syntaxCheck(root, 'cjs-ok.js').ok, true);
  assert.equal(VF.syntaxCheck(root, 'cjs-bad.js').ok, false);
  assert.equal(VF.syntaxCheck(root, 'tla-ok.js').ok, true);
  assert.equal(VF.syntaxCheck(root, 'm-ok.mjs').ok, true);
  assert.equal(VF.syntaxCheck(root, 'm-bad.mjs').ok, false);
  assert.equal(VF.syntaxCheck(root, 'c-ok.cjs').ok, true);
  assert.equal(VF.syntaxCheck(root, 'c-bad.cjs').ok, false);
  assert.equal(VF.syntaxCheck(root, 'missing.js').ok, false);

  // explicit package.json type controls interpretation
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(root, 'mod-ok.js'), 'export const z = 3;\n');
  fs.writeFileSync(path.join(root, 'mod-bad.js'), 'export const = ;\n');
  assert.equal(VF.syntaxCheck(root, 'mod-ok.js').ok, true);
  assert.equal(VF.syntaxCheck(root, 'mod-bad.js').ok, false);
});

test('verifier: parseTestOutput understands node:test, TAP, pytest and jest output', () => {
  assert.deepEqual(VF.parseTestOutput('ℹ tests 12\nℹ pass 12\nℹ fail 0\n'), { runner: 'node:test', tests: 12, pass: 12, fail: 0 });
  assert.deepEqual(VF.parseTestOutput('# tests 5\n# pass 4\n# fail 1\n'), { runner: 'node:test', tests: 5, pass: 4, fail: 1 });
  assert.deepEqual(VF.parseTestOutput('TAP version 13\n1..3\nok 1 - a\nok 2 - b\nnot ok 3 - c\n'), { runner: 'tap', tests: 3, pass: 2, fail: 1 });
  assert.deepEqual(VF.parseTestOutput('===== 5 passed, 1 failed in 0.42s ====='), { runner: 'pytest', pass: 5, fail: 1 });
  assert.deepEqual(VF.parseTestOutput('Tests:       1 failed, 2 passed, 3 total'), { runner: 'jest', pass: 2, fail: 1, skipped: 0 });
  assert.deepEqual(VF.parseTestOutput('Tests:       3 passed, 3 total'), { runner: 'jest', pass: 3, fail: 0, skipped: 0 });
  assert.deepEqual(VF.parseTestOutput('nothing useful'), { runner: 'unknown', tests: null, pass: null, fail: null });
});

test('verifier: errorHint extracts file/line, error kind and falls back gracefully', () => {
  const hint = VF.errorHint('src/app.js:12\n  const x = ;\nSyntaxError: Unexpected token \';\'\n    at wrapSafe');
  assert.equal(hint.file, 'src/app.js');
  assert.equal(hint.line, 12);
  assert.equal(hint.kind, 'SyntaxError');
  assert.match(hint.message, /Unexpected token/);
  const bare = VF.errorHint('TypeError: cannot read property of undefined');
  assert.equal(bare.kind, 'TypeError');
  assert.equal(bare.file, null);
  const fail = VF.errorHint('some log\nFAIL create Task rejects invalid input\ndone');
  assert.equal(fail.kind, 'TestFailure');
  assert.match(fail.message, /create Task/);
  assert.equal(VF.errorHint('').kind, 'Unknown');
  assert.equal(VF.errorHint('   ').message, 'no output');
});

test('verifier: recordProof builds a hash-chained PASS/FAIL ledger', (t) => {
  const root = tmp(t);
  const st = ST.open(root);
  assert.deepEqual(VF.readProofs(st), []);
  const first = VF.recordProof(st, [{ name: 'unit', ok: true, code: 0, ms: 5 }], { task: 't1', ms: 20 });
  assert.equal(first.verdict, 'PASS');
  assert.equal(first.prevHash, 'genesis');
  assert.equal(first.passed, 1);
  assert.equal(first.total, 1);
  assert.equal(first.hash.length, 64);
  const second = VF.recordProof(st, [{ name: 'unit', ok: true, code: 0, ms: 5 }, { name: 'lint', ok: false, code: 2, ms: 9 }], { task: 't2' });
  assert.equal(second.verdict, 'FAIL');
  assert.equal(second.prevHash, first.hash);
  assert.equal(second.failed, 1);
  assert.match(second.summary, /1\/2 passed, 1 failed: lint/);
  const list = VF.readProofs(st, 10);
  assert.equal(list.length, 2);
  assert.equal(list[0].id, first.id);
  assert.equal(list[1].prevHash, list[0].hash);
  assert.equal(VF.recordProof(st, []).verdict, 'PASS', 'empty check list is vacuously PASS');
});

test('verifier: runChecks runs commands in parallel and aggregates results', async (t) => {
  const root = tmp(t);
  const started = Date.now();
  const res = await VF.runChecks([
    { name: 'a', cmd: 'node -e "setTimeout(()=>{}, 200)"' },
    { name: 'b', cmd: 'node -e "setTimeout(()=>{}, 200)"' },
    { name: 'c', cmd: 'node -e "process.exit(0)"' },
  ], { cwd: root, concurrency: 3 });
  const elapsed = Date.now() - started;
  assert.equal(res.ok, true);
  assert.equal(res.passed, 3);
  assert.equal(res.failed, 0);
  assert.equal(res.total, 3);
  assert.deepEqual(res.results.map((r) => r.name), ['a', 'b', 'c']);
  assert.ok(elapsed < 3500, `parallel run took ${elapsed}ms (should be far under sequential 120s)`);
  const mixed = await VF.runChecks(['node -e "process.exit(0)"', { name: 'boom', cmd: 'node -e "process.exit(4)"' }], { cwd: root });
  assert.equal(mixed.ok, false);
  assert.equal(mixed.failed, 1);
  assert.equal(mixed.results[1].code, 4);
  assert.equal((await VF.runChecks([], {})).ok, true);
});

test('verifier: verifyWorkspace combines syntax gates and commands into a proof', async (t) => {
  const root = tmp(t);
  const st = ST.open(root);
  fs.writeFileSync(path.join(root, 'good.js'), 'export const ok = true;\n');
  st.recordFile('good.js', { taskId: 'w1' });
  const pass = await VF.verifyWorkspace(root, { state: st, commands: [{ name: 'always', cmd: 'node -e "process.exit(0)"' }] });
  assert.equal(pass.verdict, 'PASS');
  assert.equal(pass.syntax.ok, true);
  assert.equal(pass.passed, 2);
  assert.equal(pass.total, 2);
  assert.equal(pass.task, 'verify');

  fs.writeFileSync(path.join(root, 'bad.js'), 'export const = ;\n');
  st.recordFile('bad.js', { taskId: 'w2' });
  const fail = await VF.verifyWorkspace(root, { state: st, task: 'w2' });
  assert.equal(fail.verdict, 'FAIL');
  assert.equal(fail.syntax.ok, false);
  assert.ok(fail.checks.some((c) => c.name === 'syntax:bad.js' && c.ok === false));

  const explicit = await VF.verifyWorkspace(root, { state: st, files: ['good.js'], commands: [{ name: 'nope', cmd: 'node -e "process.exit(1)"' }] });
  assert.equal(explicit.verdict, 'FAIL');
  assert.equal(VF.readProofs(st).length, 3);
});
