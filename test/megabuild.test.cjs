'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const MB = require(path.join(ROOT, 'src', 'megabuild.cjs'));
const LLM = require(path.join(ROOT, 'src', 'llm.cjs'));
const REG = require(path.join(ROOT, 'src', 'registry.cjs'));
const VF = require(path.join(ROOT, 'src', 'verifier.cjs'));
const U = require(path.join(ROOT, 'src', 'util.cjs'));
const { createMockServer, synthJsModule } = require('./helpers/mock-llm.cjs');

function tmp(t, prefix = 'cf-mega-') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
function fileFromPrompt(text) { const m = /^FILE: (.+)$/m.exec(String(text || '')); return m ? m[1].trim() : null; }
function clientFor(srv, extra = {}) { return LLM.createClient({ provider: 'custom', baseUrl: srv.url, apiKey: 'k', model: 'mock', retries: 0, backoffMs: 20, timeoutMs: 5000, ...extra }); }

test('megabuild: normalizeManifest accepts arrays, {tasks}, {path: prompt} maps and validates errors', () => {
  const a = MB.normalizeManifest([{ path: 'src/a.js', prompt: 'do a' }]);
  assert.equal(a.tasks.length, 1);
  assert.equal(a.tasks[0].path, 'src/a.js');
  const b = MB.normalizeManifest({ name: 'My App!', context: 'ctx', tasks: [{ path: 'b.js', prompt: 'b', deps: [] }], verify: { commands: ['node --test'] } });
  assert.equal(b.name, 'my-app');
  assert.equal(b.context, 'ctx');
  assert.deepEqual(b.verify.commands, [{ name: 'node --test', cmd: 'node --test' }]);
  const c = MB.normalizeManifest({ 'src/x.js': 'write x', 'src/y.js': { prompt: 'write y', targetLines: 50 } });
  assert.equal(c.tasks.length, 2);
  assert.equal(c.tasks[1].prompt, 'write y');
  assert.equal(c.tasks[1].targetLines, 50);
  assert.throws(() => MB.normalizeManifest([{ prompt: 'no path' }]), /missing a path/);
  assert.throws(() => MB.normalizeManifest([{ path: 'a.js' }]), /missing a prompt/);
  assert.throws(() => MB.normalizeManifest([{ path: 'a.js', prompt: 'x' }, { path: 'a.js', prompt: 'y' }]), /duplicate task path/);
  assert.throws(() => MB.normalizeManifest([{ path: 'a.js', prompt: 'x', deps: ['ghost.js'] }]), /unknown task ghost.js/);
  assert.throws(() => MB.waveSort([{ path: 'a.js', deps: ['b.js'] }, { path: 'b.js', deps: ['a.js'] }]), /cycle|unknown dependency/i);
  const waves = MB.waveSort(MB.normalizeManifest([{ path: 'a.js', prompt: 'a' }, { path: 'b.js', prompt: 'b', deps: ['a.js'] }, { path: 'c.js', prompt: 'c', deps: ['a.js'] }, { path: 'd.js', prompt: 'd', deps: ['b.js', 'c.js'] }]).tasks);
  assert.deepEqual(waves.map((w) => w.map((t) => t.path)), [['a.js'], ['b.js', 'c.js'], ['d.js']]);
});

test('megabuild: runs tasks in dependency waves, verifies, records a proof and a report with speedup metrics', async (t) => {
  const srv = await createMockServer((ctx) => {
    const file = fileFromPrompt(ctx.userText);
    if (file) return { content: '```js\n' + synthJsModule(12, path.basename(file, '.js').replace(/\W/g, '_')) + '```', completionTokens: 90 };
    return { content: 'x'.repeat(200), completionTokens: 50 };
  });
  t.after(() => srv.close());
  const root = tmp(t);
  const manifest = {
    name: 'wave-demo',
    tasks: [
      { path: 'src/base.js', prompt: 'base utilities' },
      { path: 'src/upper.js', prompt: 'upper layer', deps: ['src/base.js'] },
      { path: 'src/side.js', prompt: 'side layer', deps: ['src/base.js'] },
    ],
    verify: { commands: ['node --check src/base.js'] },
  };
  const report = await MB.runMegaBuild(root, manifest, { client: clientFor(srv), workers: 3, maxFixRounds: 0 });
  assert.equal(report.status, 'PASS');
  assert.equal(report.metrics.filesDone, 3);
  assert.equal(report.metrics.failedTasks, 0);
  assert.equal(report.waves.length, 2);
  // wave order: all calls for src/base.js happen before any call for upper/side
  const fileCalls = srv.calls.map((c) => fileFromPrompt(c.userText)).filter(Boolean);
  assert.equal(fileCalls[0], 'src/base.js');
  assert.ok(fileCalls.slice(1).every((f) => f !== 'src/base.js'));
  // verification checks: 3 syntax files + 1 command
  assert.equal(report.verification.ok, true);
  const names = report.verification.checks.map((c) => c.name);
  assert.ok(names.includes('syntax:3 files'), `expected syntax summary check, got ${names.join(', ')}`);
  assert.ok(names.includes('node --check src/base.js'));
  assert.ok(report.verification.proof && report.verification.proof.verdict === 'PASS');
  // proof ledger + report on disk
  assert.equal(VF.readProofs(require(path.join(ROOT, 'src', 'state.cjs')).open(root)).length, 1);
  const saved = U.readJson(path.join(root, '.forge', 'megabuild-report.json'));
  assert.equal(saved.name, 'wave-demo');
  assert.equal(saved.status, 'PASS');
  for (const k of ['wallMs', 'lines', 'linesPerSec', 'effectiveParallelism', 'avgCallMs', 'sumTaskMs']) assert.ok(typeof report.metrics[k] === 'number', k);
  assert.ok(report.metrics.normalAgent.speedupVsNormal >= 0);
  assert.equal(report.metrics.normalAgent.normalLinesPerCall, 250);
  assert.ok(report.metrics.est100kMinutesAtThisRate >= 0);
  for (const p of ['src/base.js', 'src/upper.js', 'src/side.js']) assert.equal(VF.syntaxCheck(root, p).ok, true, p);
});

test('megabuild: failed verification triggers an AI fix pass with labelled files and re-verification', async (t) => {
  const srv = await createMockServer((ctx) => {
    if (/Verification failed/i.test(ctx.userText)) {
      return { content: '### FILE: src/value.js\n```js\nexport const value = 2;\n```\n### FILE: not-in-manifest.js\n```js\nexport const x = 1;\n```', completionTokens: 60 };
    }
    const file = fileFromPrompt(ctx.userText);
    if (file === 'src/value.js') return { content: '```js\nexport const value = 1;\n```', completionTokens: 30 };
    if (file === 'src/other.js') return { content: '```js\nexport const other = true;\n```', completionTokens: 30 };
    return { content: 'x'.repeat(200), completionTokens: 50 };
  });
  t.after(() => srv.close());
  const root = tmp(t);
  const check = 'node -e "const s=require(\'fs\').readFileSync(\'src/value.js\',\'utf8\'); process.exit(/value = 2/.test(s) ? 0 : 1)"';
  const manifest = {
    name: 'fix-demo',
    tasks: [{ path: 'src/value.js', prompt: 'value' }, { path: 'src/other.js', prompt: 'other' }],
    verify: { commands: [check] },
  };
  const report = await MB.runMegaBuild(root, manifest, { client: clientFor(srv), workers: 2, maxFixRounds: 2 });
  assert.equal(report.status, 'PASS');
  assert.equal(report.fixRounds.length, 1);
  assert.equal(report.fixRounds[0].files[0].path, 'src/value.js');
  assert.equal(report.fixRounds[0].files[0].ok, true);
  assert.equal(report.fixRounds[0].rejected[0].path, 'not-in-manifest.js');
  assert.equal(fs.readFileSync(path.join(root, 'src', 'value.js'), 'utf8'), 'export const value = 2;\n');
  assert.equal(report.metrics.fixRounds, 1);
  assert.equal(report.verification.ok, true);
});

test('megabuild: a fix that corrupts a file (syntax error) is reverted and rejected', async (t) => {
  const srv = await createMockServer((ctx) => {
    if (/Verification failed/i.test(ctx.userText)) {
      // fenced / labelled repair that truncates the file → invalid JS → must be rejected + reverted
      return { content: '### FILE: src/value.js\n```js\nexport const value = ;\n```', completionTokens: 20 };
    }
    const file = fileFromPrompt(ctx.userText);
    if (file === 'src/value.js') return { content: '```js\nexport const value = 1;\n```', completionTokens: 20 };
    return { content: 'x'.repeat(200), completionTokens: 50 };
  });
  t.after(() => srv.close());
  const root = tmp(t);
  const manifest = { name: 'revert-demo', tasks: [{ path: 'src/value.js', prompt: 'value' }], verify: { commands: ['node -e "process.exit(1)"'] } };
  const report = await MB.runMegaBuild(root, manifest, { client: clientFor(srv), workers: 1, maxFixRounds: 1 });
  assert.equal(report.status, 'FAIL');
  assert.equal(report.fixRounds.length, 1);
  assert.equal(report.fixRounds[0].files.length, 0, 'corrupt fix must not be applied');
  assert.match(report.fixRounds[0].rejected[0].error, /fix rejected \(syntax\)/);
  assert.equal(fs.readFileSync(path.join(root, 'src', 'value.js'), 'utf8'), 'export const value = 1;\n', 'original content restored');
});

test('megabuild: verification failure with maxFixRounds 0 reports FAIL honestly', async (t) => {
  const srv = await createMockServer((ctx) => {
    const file = fileFromPrompt(ctx.userText);
    if (file) return { content: '```js\nexport const n = 1;\n```', completionTokens: 20 };
    return { content: 'x'.repeat(200), completionTokens: 50 };
  });
  t.after(() => srv.close());
  const root = tmp(t);
  const report = await MB.runMegaBuild(root, { name: 'failing', tasks: [{ path: 'src/n.js', prompt: 'n' }], verify: { commands: ['node -e "process.exit(3)"'] } }, { client: clientFor(srv), workers: 1, maxFixRounds: 0 });
  assert.equal(report.status, 'FAIL');
  assert.equal(report.verification.ok, false);
  assert.equal(report.fixRounds.length, 0);
  assert.ok(report.verification.checks.some((c) => !c.ok && c.code === 3));
  assert.equal(report.verification.proof.verdict, 'FAIL');
});

test('megabuild: auto-tune decides workers when the caller does not set them', async (t) => {
  const srv = await createMockServer((ctx) => {
    const file = fileFromPrompt(ctx.userText);
    if (file) return { delayMs: 20, content: '```js\n' + synthJsModule(8, 'w') + '```', completionTokens: 60 };
    return { delayMs: 25, content: 'x'.repeat(256), completionTokens: 64 };
  });
  t.after(() => srv.close());
  const root = tmp(t);
  const tasks = Array.from({ length: 6 }, (_, i) => ({ path: `src/w${i}.js`, prompt: 'module ' + i }));
  const report = await MB.runMegaBuild(root, { name: 'auto', tasks }, { client: clientFor(srv) });
  assert.equal(report.status, 'PASS');
  assert.ok(report.tune && report.tune.ok, 'tune summary present');
  assert.equal(report.tune.cached, false);
  assert.ok(report.tune.recommendedWorkers > 1, `recommended ${report.tune.recommendedWorkers}`);
  assert.ok(report.metrics.filesDone === 6);
});

/* ================================================================== MCP tools with a mock provider */
test('registry tools: cf_ai_providers / cf_ai_probe / cf_ai_generate / cf_ai_build work end to end against a mock provider', async (t) => {
  const srv = await createMockServer((ctx) => {
    if (/^FILE: /m.test(ctx.userText)) {
      const file = fileFromPrompt(ctx.userText);
      return { delayMs: 15, content: '```js\n' + synthJsModule(10, 'm') + '```', completionTokens: 70 };
    }
    if (/Verification failed/.test(ctx.userText)) return { content: '### FILE: src/ai1.js\n```js\nexport const v = 9;\n```', completionTokens: 30 };
    return { delayMs: 10, content: 'x'.repeat(256), completionTokens: 64 };
  });
  t.after(() => srv.close());
  const root = tmp(t);
  const prov = await REG.callTool('cf_ai_providers', {});
  assert.ok(Array.isArray(prov.providers) && prov.providers.length >= 5);
  for (const p of prov.providers) assert.equal(typeof p.keyPresent, 'boolean');

  const probe = await REG.callTool('cf_ai_probe', { root, provider: 'custom', baseUrl: srv.url, model: 'mock', maxWorkers: 8, sampleTokens: 16, force: true });
  assert.equal(probe.ok, true);
  assert.ok(probe.recommendedWorkers >= 1 && probe.recommendedWorkers <= 8);
  assert.ok(typeof probe.summary === 'string' && probe.summary.includes('auto-tune'));
  assert.equal(probe.cached, false);

  const gen = await REG.callTool('cf_ai_generate', { root, provider: 'custom', baseUrl: srv.url, model: 'mock', tasks: [{ path: 'src/ai1.js', prompt: 'module 1' }, { path: 'src/ai2.js', prompt: 'module 2' }], workers: 2, resume: false });
  assert.equal(gen.ok, true);
  assert.equal(gen.done, 2);
  assert.equal(gen.tasks[0].status, 'done');
  assert.equal(VF.syntaxCheck(root, 'src/ai1.js').ok, true);

  const build = await REG.callTool('cf_ai_build', {
    root, provider: 'custom', baseUrl: srv.url, model: 'mock', workers: 1, maxFixRounds: 0,
    manifest: { name: 'tool-build', tasks: [{ path: 'src/t1.js', prompt: 'tool module' }], verify: { commands: ['node --check src/t1.js'] } },
  });
  assert.equal(build.status, 'PASS');
  assert.equal(build.metrics.filesDone, 1);
  assert.equal(build.verification.ok, true);
  assert.equal(REG.TOOLS.length, 32);
});
