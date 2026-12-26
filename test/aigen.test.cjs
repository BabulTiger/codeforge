'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const AIGEN = require(path.join(ROOT, 'src', 'aigen.cjs'));
const LLM = require(path.join(ROOT, 'src', 'llm.cjs'));
const VF = require(path.join(ROOT, 'src', 'verifier.cjs'));
const U = require(path.join(ROOT, 'src', 'util.cjs'));
const { createMockServer, synthJsModule } = require('./helpers/mock-llm.cjs');

function tmp(t, prefix = 'cf-aigen-') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
function fileFromPrompt(text) { const m = /^FILE: (.+)$/m.exec(String(text || '')); return m ? m[1].trim() : null; }
function clientFor(srv, extra = {}) { return LLM.createClient({ provider: 'custom', baseUrl: srv.url, apiKey: 'k', model: 'mock-fast', retries: 0, backoffMs: 20, timeoutMs: 5000, ...extra }); }
function codeModule(name, lines = 12) { return '```js\n' + synthJsModule(lines, name) + '```'; }

/** Mock "model": answers per FILE path from a callback. */
function modelServer(responder) {
  return createMockServer((ctx) => {
    if (/REPAIR ROUND/.test(ctx.userText)) return responder.repair ? responder.repair(ctx) : { content: codeModule('fixed', 12), completionTokens: 60 };
    const file = fileFromPrompt(ctx.userText);
    if (file) return responder.file ? responder.file(ctx, file) : { content: codeModule('m', 12), completionTokens: 60 };
    return { content: 'pong', completionTokens: 2 }; // probe / other
  });
}

test('aigen: generates several files in parallel, verifies them and records metrics + state', async (t) => {
  const srv = await modelServer({
    file: (ctx, file) => ({ content: codeModule(path.basename(file, '.js').replace(/\W/g, '_'), 14), completionTokens: 80 }),
  });
  t.after(() => srv.close());
  const root = tmp(t);
  const client = clientFor(srv);
  const tasks = [
    { path: 'src/alpha.js', prompt: 'alpha module' },
    { path: 'src/beta.js', prompt: 'beta module' },
    { path: 'src/gamma.js', prompt: 'gamma module' },
  ];
  const r = await AIGEN.generateFiles(root, tasks, { client, concurrency: 3, resume: false });
  assert.equal(r.ok, true);
  assert.equal(r.done, 3);
  assert.equal(r.failed, 0);
  assert.equal(r.workers, 3);
  assert.ok(r.lines >= 30, `lines ${r.lines}`);
  assert.equal(r.calls, 3);
  assert.equal(r.tune, null, 'explicit concurrency skips the probe');
  for (const p of ['src/alpha.js', 'src/beta.js', 'src/gamma.js']) {
    assert.equal(VF.syntaxCheck(root, p).ok, true, p);
  }
  assert.ok(r.effectiveParallelism >= 1);
  assert.ok(r.linesPerSec > 0);
  const state = U.readJson(path.join(root, '.forge', 'aigen-state.json'));
  assert.equal(state.version, 1);
  assert.equal(Object.keys(state.tasks).length, 3);
  for (const k of Object.keys(state.tasks)) {
    assert.equal(state.tasks[k].status, 'done');
    assert.equal(state.tasks[k].hash, U.sha256(fs.readFileSync(path.join(root, k), 'utf8')));
    assert.ok(state.tasks[k].lines > 0);
  }
  assert.equal(state.runs.length, 1);
});

test('aigen: self-repair loop feeds the verification error back and fixes the file', async (t) => {
  let firstSeen = 0;
  const srv = await modelServer({
    file: (ctx, file) => {
      if (file === 'src/flaky.js' && firstSeen++ === 0) return { content: '```js\nexport function flaky( {\n  return 1;\n```', completionTokens: 40 };
      return { content: codeModule('flaky', 10), completionTokens: 60 };
    },
    repair: () => ({ content: codeModule('flaky', 10), completionTokens: 60 }),
  });
  t.after(() => srv.close());
  const root = tmp(t);
  const r = await AIGEN.generateFiles(root, [{ path: 'src/flaky.js', prompt: 'flaky module' }], { client: clientFor(srv), concurrency: 1, resume: false, maxRepair: 2 });
  assert.equal(r.ok, true);
  assert.equal(r.done, 1);
  assert.equal(r.repaired, 1);
  const task = r.tasks[0];
  assert.equal(task.repairs, 1);
  assert.equal(task.calls, 2);
  assert.equal(VF.syntaxCheck(root, 'src/flaky.js').ok, true);
  const repairCall = srv.calls.find((c) => /REPAIR ROUND/.test(c.userText));
  assert.ok(repairCall, 'a repair request was sent');
  assert.match(repairCall.userText, /FAILED verification/);
  assert.match(repairCall.userText, /Previous code:/);
});

test('aigen: a task that still fails after maxRepair is marked failed without blocking others', async (t) => {
  const srv = await modelServer({
    file: (ctx, file) => (file === 'src/bad.js' ? { content: '```js\nexport function bad( {\n```', completionTokens: 20 } : { content: codeModule('good', 10), completionTokens: 60 }),
    repair: () => ({ content: '```js\nexport function bad( {\n```', completionTokens: 20 }),
  });
  t.after(() => srv.close());
  const root = tmp(t);
  const r = await AIGEN.generateFiles(root, [{ path: 'src/bad.js', prompt: 'bad module' }, { path: 'src/good.js', prompt: 'good module' }], { client: clientFor(srv), concurrency: 2, resume: false, maxRepair: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.done, 1);
  assert.equal(r.failed, 1);
  assert.equal(r.failedTasks[0].path, 'src/bad.js');
  assert.match(r.tasks.find((x) => x.path === 'src/bad.js').error, /verification failed after repairs/);
  assert.equal(VF.syntaxCheck(root, 'src/good.js').ok, true);
  const state = U.readJson(path.join(root, '.forge', 'aigen-state.json'));
  assert.equal(state.tasks['src/bad.js'].status, 'failed');
  assert.equal(state.tasks['src/good.js'].status, 'done');
});

test('aigen: continuation loop assembles a large file from a cut-off answer', async (t) => {
  const part1 = ['// big module, first half', 'export function head(x) {', '  return x * 2;', '}', 'export function tail(x) {', '  if (x > 0) {', '    return x;'].join('\n');
  const part2 = ['  }', '  return -x;', '}', ''].join('\n');
  const srv = await createMockServer((ctx) => {
    if (/Continue the file/i.test(ctx.userText)) return { content: part2, finishReason: 'stop', completionTokens: 40 };
    const file = fileFromPrompt(ctx.userText);
    if (file === 'src/big.js') return { content: '```js\n' + part1, finishReason: 'length', completionTokens: 120 };
    return { content: codeModule('other', 10), completionTokens: 60 };
  });
  t.after(() => srv.close());
  const root = tmp(t);
  const r = await AIGEN.generateFiles(root, [{ path: 'src/big.js', prompt: 'big module', targetLines: 220 }], { client: clientFor(srv), concurrency: 1, resume: false, maxContinuations: 4 });
  assert.equal(r.ok, true);
  assert.equal(r.done, 1);
  assert.equal(r.continued, 1);
  assert.equal(r.tasks[0].continuations, 1);
  const written = fs.readFileSync(path.join(root, 'src/big.js'), 'utf8');
  assert.match(written, /export function head/);
  assert.match(written, /export function tail/);
  assert.match(written, /return -x;/);
  assert.equal(VF.syntaxCheck(root, 'src/big.js').ok, true, 'merged file must be valid JS');
  const contCall = srv.calls.find((c) => /cut off|Continue the file/i.test(c.userText));
  assert.ok(contCall, 'a continuation request was sent');
});

test('aigen: resume skips completed tasks, regenerates missing ones and retries crashed running tasks', async (t) => {
  const srv = await modelServer({ file: (ctx, file) => ({ content: codeModule(path.basename(file, '.js').replace(/\W/g, '_'), 10), completionTokens: 60 }) });
  t.after(() => srv.close());
  const root = tmp(t);
  const client = clientFor(srv);
  const tasks = [{ path: 'src/a.js', prompt: 'a' }, { path: 'src/b.js', prompt: 'b' }];
  const first = await AIGEN.generateFiles(root, tasks, { client, concurrency: 2, resume: false });
  assert.equal(first.done, 2);
  // second run: everything skipped, no provider calls
  const callsBefore = srv.calls.length;
  const second = await AIGEN.generateFiles(root, tasks, { client, concurrency: 2 });
  assert.equal(second.skipped, 2);
  assert.equal(second.done, 0);
  assert.equal(second.calls, 0);
  assert.equal(srv.calls.length, callsBefore, 'skipped tasks make no model calls');
  // delete b.js → b is regenerated, a stays skipped
  fs.rmSync(path.join(root, 'src', 'b.js'));
  const third = await AIGEN.generateFiles(root, tasks, { client, concurrency: 2 });
  assert.equal(third.skipped, 1);
  assert.equal(third.done, 1);
  assert.equal(third.tasks.find((x) => x.path === 'src/b.js').status, 'done');
  assert.equal(VF.syntaxCheck(root, 'src/b.js').ok, true);
  // simulate a crash mid-task: mark a new task "running" in state with no file on disk
  const st = U.readJson(path.join(root, '.forge', 'aigen-state.json'));
  st.tasks['src/c.js'] = { path: 'src/c.js', status: 'running', attempts: 1 };
  U.writeJson(path.join(root, '.forge', 'aigen-state.json'), st);
  const fourth = await AIGEN.generateFiles(root, [...tasks, { path: 'src/c.js', prompt: 'c' }], { client, concurrency: 2 });
  assert.equal(fourth.done, 1, 'crashed running task is retried and completed');
  assert.equal(fourth.tasks.find((x) => x.path === 'src/c.js').status, 'done');
  assert.equal(fourth.skipped, 2);
});

test('aigen: workers auto-tune — probe runs once, chooses workers, is cached for the next call', async (t) => {
  let probeCalls = 0;
  const srv = await createMockServer((ctx) => {
    if (!/^FILE: /m.test(ctx.userText)) { probeCalls++; return { delayMs: 25, content: 'x'.repeat(256), completionTokens: 64 }; }
    return { delayMs: 25, content: codeModule('m', 8), completionTokens: 60 };
  });
  t.after(() => srv.close());
  const root = tmp(t);
  const client = clientFor(srv);
  const tasks = [{ path: 'src/p1.js', prompt: 'p1' }, { path: 'src/p2.js', prompt: 'p2' }, { path: 'src/p3.js', prompt: 'p3' }, { path: 'src/p4.js', prompt: 'p4' }];
  const r = await AIGEN.generateFiles(root, tasks, { client, resume: false });
  assert.equal(r.ok, true);
  assert.ok(r.tune, 'tune summary present');
  assert.equal(r.tune.ok, true);
  assert.equal(r.tune.cached, false);
  assert.ok(r.tune.recommendedWorkers > 1, `recommended ${r.tune.recommendedWorkers}`);
  assert.equal(r.workers, Math.min(r.tune.recommendedWorkers, 4), 'worker pool size follows the probe recommendation, capped by task count');
  assert.ok(probeCalls >= 1 + 4, `probe should have made single + burst requests (got ${probeCalls})`);
  assert.ok(r.tune.probeMs >= 30);
  // second call on the same client: cached probe → no probe requests
  const probeCallsBefore = probeCalls;
  const r2 = await AIGEN.generateFiles(root, [{ path: 'src/p5.js', prompt: 'p5' }], { client, resume: false });
  assert.equal(r2.tune.cached, true);
  assert.equal(probeCalls, probeCallsBefore, 'cached probe makes no provider calls');
  // explicit concurrency: no probe at all
  const r3 = await AIGEN.generateFiles(root, [{ path: 'src/p6.js', prompt: 'p6' }], { client, concurrency: 2, resume: false });
  assert.equal(r3.tune, null);
  assert.equal(r3.workers, 1, 'workers = min(concurrency, taskCount)');
});

test('aigen: prompt carries path, language, target length, contract, deps and context; system prompt is codeforge', async (t) => {
  const srv = await modelServer({ file: () => ({ content: codeModule('x', 10), completionTokens: 60 }) });
  t.after(() => srv.close());
  const root = tmp(t);
  const r = await AIGEN.generateFiles(root, [{ path: 'src/thing.js', prompt: 'Does a thing.', contract: 'exports thing(x: number): number', targetLines: 50, deps: ['src/other.js'] }], { client: clientFor(srv), concurrency: 1, resume: false, baseContext: 'PROJECT CTX: calc app' });
  assert.equal(r.ok, true);
  const call = srv.calls.find((c) => /^FILE: /m.test(c.userText));
  const user = call.userText;
  assert.match(user, /^FILE: src\/thing\.js$/m);
  assert.match(user, /LANGUAGE: javascript/);
  assert.match(user, /TARGET LENGTH: about 50 lines/);
  assert.match(user, /IMPORTS AVAILABLE .*src\/other\.js/);
  assert.match(user, /PROJECT CTX: calc app/);
  assert.match(user, /exports thing\(x: number\): number/);
  const sys = call.messages.find((m) => m.role === 'system').content;
  assert.match(sys, /codeforge/);
  const body = call.body;
  assert.ok(body.max_tokens >= 50 * 18, `max_tokens sized for target lines (${body.max_tokens})`);
});
