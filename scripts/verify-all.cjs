#!/usr/bin/env node
'use strict';
/**
 * codeforge verify-all — one command that proves the whole project works.
 *   1. selftest          node scripts/selftest.cjs
 *   2. test suite        node scripts/run-tests.cjs
 *   3. protocol selftest node src/server.cjs --selftest
 *   4. blueprint sweep   all blueprints generate placeholder-free output
 *   5. tool sweep        every MCP tool is callable and returns ok
 *   6. line-count gate   total lines >= --min (default 4000)
 *   node scripts/verify-all.cjs [--min N] [--json]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VF = require(path.join(ROOT, 'src', 'verifier.cjs'));
const BP = require(path.join(ROOT, 'src', 'blueprints', 'index.cjs'));
const REG = require(path.join(ROOT, 'src', 'registry.cjs'));
const U = require(path.join(ROOT, 'src', 'util.cjs'));

const argv = process.argv.slice(2);
const minIdx = argv.indexOf('--min');
const MIN_LINES = minIdx >= 0 ? Number(argv[minIdx + 1]) || 0 : 4000;

function run(cmd, args, opts = {}) {
  const r = spawnSync(process.execPath, [cmd, ...args], { cwd: ROOT, encoding: 'utf8', timeout: opts.timeout || 180000 });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', ms: 0 };
}

async function toolSweep() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-sweep-'));
  const failed = [];
  const calledNames = new Set();
  const results = [];
  const call = async (name, args) => {
    calledNames.add(name);
    try {
      const out = await REG.callTool(name, args);
      const isObj = out && typeof out === 'object';
      const bad = isObj && (out.ok === false || out.error !== undefined);
      results.push({ name, ok: !bad, detail: bad ? JSON.stringify(out.error || out).slice(0, 120) : '' });
      if (bad) failed.push(name);
      return out;
    } catch (e) { results.push({ name, ok: false, detail: e.message.slice(0, 160) }); failed.push(name); return null; }
  };
  try {
    await call('cf_info', {});
    await call('cf_doctor', { root });
    await call('cf_plan', { root, text: 'name: sweep\nstack: cli tool\n- entity: Note: body:text' });
    await call('cf_tasks', { root });
    await call('cf_task_next', { root });
    await call('cf_task_update', { root, id: 'plan', status: 'running' });
    await call('cf_task_brief', { root, id: 'plan' });
    await call('cf_split', { content: 'export const a = 1;\nexport const b = 2;\n', path: 'a.js' });
    await call('cf_write', { root, path: 'src/a.js', content: 'export const a = 1;\n' });
    const b1 = await call('cf_write_begin', { root, path: 'src/b.js', expectedLines: 1 });
    if (b1 && b1.sessionId) await call('cf_write_chunk', { root, session: b1.sessionId, content: 'export const b = 2;\n', last: true });
    await call('cf_write_resume', { root });
    const b2 = await call('cf_write_begin', { root, path: 'src/c.js' });
    if (b2 && b2.sessionId) await call('cf_write_abort', { root, session: b2.sessionId });
    await call('cf_write_many', { root, files: { 'src/d.js': 'export const d = 4;\n', 'README.md': '# sweep\n' } });
    await call('cf_blueprints', {});
    await call('cf_blueprint', { blueprint: 'cli-tool', spec: { name: 'sweeptool' } });
    await call('cf_state', { root });
    await call('cf_resume', { root });
    await call('cf_verify', { root, commands: ['node --check src/a.js', 'node --check src/b.js'] });
    await call('cf_syntax', { root, files: ['src/a.js', 'src/b.js', 'src/d.js'] });
    await call('cf_proofs', { root });
    await call('cf_schedule', { root, concurrency: 4 });
    await call('cf_metrics', { root });
    await call('cf_jobs_plan', { root });
    await call('cf_write_parallel', { root, files: { 'src/par1.js': 'export const p1 = 1;\n', 'src/par2.js': 'export function p2() { return 2; }\n' }, concurrency: 4 });
    await call('cf_depgraph', { root });
    await call('cf_codemetrics', { root });
    await call('cf_semver', { op: 'bump', version: '1.2.3', type: 'minor' });
    // AI tools against an in-process mock OpenAI-compatible server (no network, no real provider needed)
    const { createMockServer } = require('../test/helpers/mock-llm.cjs');
    const mock = await createMockServer((ctx) => {
      if (/^FILE: /m.test(ctx.userText)) return { content: '```js\nexport const mockValue = 1;\n```', completionTokens: 20 };
      return { content: 'x'.repeat(64), completionTokens: 16 };
    });
    try {
      await call('cf_ai_providers', {});
      await call('cf_ai_probe', { root, provider: 'custom', baseUrl: mock.url, model: 'mock', maxWorkers: 8, sampleTokens: 16, force: true });
      await call('cf_ai_generate', { root, provider: 'custom', baseUrl: mock.url, model: 'mock', tasks: [{ path: 'src/ai_sweep.js', prompt: 'ai sweep module' }], workers: 1, resume: false });
      await call('cf_ai_build', { root, provider: 'custom', baseUrl: mock.url, model: 'mock', manifest: { name: 'sweep', tasks: [{ path: 'src/ai_sweep2.js', prompt: 'second module' }], verify: { commands: [] } }, workers: 1, maxFixRounds: 0, resume: false });
    } finally { await mock.close(); }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  const missing = REG.TOOLS.map((t) => t.name).filter((n) => !calledNames.has(n));
  return { total: calledNames.size, expected: REG.TOOLS.length, failed, missing, results };
}

async function main() {
  const t0 = Date.now();
  const checks = [];
  const record = (name, ok, detail) => { checks.push({ name, ok, detail }); };

  // 1. selftest
  const self = run('scripts/selftest.cjs', []);
  const selfLine = (self.stdout.match(/RESULT: (PASS|FAIL) (\d+\/\d+)/) || [])[0] || 'no RESULT line';
  record('selftest', self.status === 0 && /RESULT: PASS/.test(self.stdout), selfLine);

  // 2. test suite
  const tests = run('scripts/run-tests.cjs', []);
  const parsed = VF.parseTestOutput(tests.stdout + '\n' + tests.stderr);
  record('test suite', tests.status === 0 && parsed.fail === 0 && parsed.pass > 0, `pass ${parsed.pass ?? '?'} / fail ${parsed.fail ?? '?'} (${parsed.runner})`);

  // 3. protocol selftest
  const proto = run('src/server.cjs', ['--selftest']);
  const protoLine = (proto.stdout.match(/RESULT: (PASS|FAIL) (\d+\/\d+)/) || [])[0] || 'no RESULT line';
  record('protocol selftest', proto.status === 0 && /RESULT: PASS/.test(proto.stdout), protoLine);

  // 4. blueprint sweep
  let bpFiles = 0; let bpLines = 0; const bpBad = [];
  for (const b of BP.listBlueprints()) {
    try {
      const g = BP.generateBlueprint(b.id, { name: 'sweep', entities: [{ name: 'Task', fields: [{ name: 'title', type: 'string', required: true }] }] });
      bpFiles += g.stats.files; bpLines += g.stats.lines;
      if (g.placeholders.length) bpBad.push(`${b.id}:${g.placeholders.length} placeholders`);
      if (g.stats.files < 5 || g.stats.lines < 150) bpBad.push(`${b.id}: too small`);
    } catch (e) { bpBad.push(`${b.id}: ${e.message}`); }
  }
  record('blueprint sweep', bpBad.length === 0, `${BP.count()} blueprints · ${bpFiles} files · ${bpLines} lines · problems: ${bpBad.length}`);

  // 5. tool sweep
  const sweep = await toolSweep();
  record('tool sweep', sweep.failed.length === 0 && sweep.missing.length === 0 && sweep.total === sweep.expected, `${sweep.total}/${sweep.expected} unique tools called · failed: ${sweep.failed.join(', ') || 'none'} · missing: ${sweep.missing.join(', ') || 'none'}`);

  // 6. line count gate
  const loc = run('scripts/linecount.cjs', ['--json']);
  let locTotal = 0; let locFiles = 0; let locCode = 0;
  try { const j = JSON.parse(loc.stdout); locTotal = j.total.lines; locFiles = j.total.files; locCode = j.total.code; } catch { /* keep zeros */ }
  record('line-count gate', locTotal >= MIN_LINES, `${locTotal} lines (${locCode} code) in ${locFiles} files · gate >= ${MIN_LINES}`);

  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;
  const ms = Date.now() - t0;
  if (argv.includes('--json')) {
    process.stdout.write(JSON.stringify({ ok: failed === 0, passed, failed, total: checks.length, ms, checks, sweep: sweep.results }, null, 2) + '\n');
  } else {
    console.log(`codeforge verify-all (${U.formatDuration ? ms + ' ms' : ms + ' ms'})`);
    for (const c of checks) console.log(`  ${c.ok ? 'PASS' : 'FAIL'} ${c.name.padEnd(18)} ${c.detail}`);
    if (sweep.failed.length) for (const r of sweep.results.filter((x) => !x.ok)) console.log(`     tool FAIL ${r.name}: ${r.detail}`);
    console.log(`\nVERIFY-ALL: ${failed === 0 ? 'PASS' : 'FAIL'} — ${passed}/${checks.length} checks`);
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('verify-all crashed:', e && e.stack ? e.stack : e); process.exit(1); });
