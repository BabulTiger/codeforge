'use strict';
/**
 * codeforge/verifier.cjs — verification gates and proof records.
 *
 *  - runCommand():      spawn a check with timeout, capture real output and exit code.
 *  - runChecks():       run many checks (bounded parallelism), aggregate PASS/FAIL.
 *  - syntaxCheck():     quick per-file syntax gate (JS via `node --check`, JSON via parse, Python via py_compile if available).
 *  - parseTestOutput(): extract pass/fail counts from node:test / TAP / pytest output.
 *  - errorHint():       pull the first actionable error (file, line, message) out of stderr/stdout.
 *  - recordProof():     append a hash-chained proof record to `.forge/proofs.jsonl` and return it.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');
const U = require('./util.cjs');

/* ------------------------------------------------------------------ command runner */
function runCommand(cmd, opts = {}) {
  const r = U.runCommand(cmd, { cwd: opts.cwd, timeoutMs: opts.timeoutMs || 120000, env: opts.env });
  return { name: opts.name || cmd, cmd, ok: r.ok, code: r.code, ms: r.ms, timedOut: r.timedOut, stdoutTail: U.truncate(r.stdout.slice(-4000), 4000), stderrTail: U.truncate(r.stderr.slice(-4000), 4000) };
}

/** Run checks with bounded concurrency (async). Each check: string | {name, cmd, timeoutMs}. */
async function runChecks(checks, opts = {}) {
  const concurrency = U.clampInt(opts.concurrency, 1, 16, 4);
  const cwd = opts.cwd || process.cwd();
  const list = (checks || []).map((c) => (typeof c === 'string' ? { name: c, cmd: c } : c));
  const results = new Array(list.length);
  let next = 0;
  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= list.length) return;
      const c = list[i];
      results[i] = runCommand(c.cmd, { name: c.name, cwd, timeoutMs: c.timeoutMs || opts.timeoutMs });
      if (opts.onResult) opts.onResult(results[i], c);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, list.length)) }, worker));
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const t0 = opts.startedAt || Date.now();
  return { ok: failed === 0, passed, failed, total: results.length, results, ms: Date.now() - t0 };
}

/* ------------------------------------------------------------------ syntax gates */
/**
 * How Node would load a JS file: 'esm' | 'cjs' | 'auto' (syntax detection applies).
 * `node --check <file>` alone is unreliable: for a .js file with no ancestor package.json, Node 20.19+/22/24.18
 * can exit 0 on an ESM syntax error (module-detection path). So CJS is parsed in-process with vm.Script and
 * ESM is checked through stdin with an explicit --input-type=module.
 */
function moduleKind(abs) {
  const ext = path.extname(abs).toLowerCase();
  if (ext === '.mjs') return 'esm';
  if (ext === '.cjs') return 'cjs';
  let dir = path.dirname(abs);
  for (let i = 0; i < 64; i++) {
    const pj = path.join(dir, 'package.json');
    if (U.exists(pj)) {
      const pkg = U.readJson(pj, null);
      if (pkg && pkg.type === 'module') return 'esm';
      if (pkg && pkg.type === 'commonjs') return 'cjs';
      return 'auto';
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return 'auto';
}

function parseCjs(text, filename) {
  try { new vm.Script(text, { filename }); return { ok: true }; }
  catch (e) { return { ok: false, error: e && e.message ? e.message : String(e) }; }
}

function parseEsm(text) {
  const r = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: text, encoding: 'utf8', timeout: 20000 });
  if (r.status === 0) return { ok: true };
  const out = `${r.stderr || ''}\n${r.stdout || ''}`.trim();
  return { ok: false, error: out.split('\n').filter((l) => l.trim()).slice(0, 4).join(' | ') || 'syntax error' };
}

function checkJavaScript(abs, text) {
  const kind = moduleKind(abs);
  if (kind === 'esm') return parseEsm(text);
  const cjs = parseCjs(text, abs);
  if (cjs.ok || kind === 'cjs') return cjs;
  // 'auto': an ESM-syntax failure in script mode is retried as a module (mirrors Node's syntax detection)
  if (/Unexpected token 'export'|Unexpected token 'import'|Cannot use import statement outside a module|await is only valid|Cannot use 'import\.meta'/i.test(cjs.error)) return parseEsm(text);
  return cjs;
}

function syntaxCheck(root, rel) {
  const abs = U.safeJoin(root, rel);
  const ext = path.extname(rel).toLowerCase();
  if (ext === '.json') {
    try { JSON.parse(U.readText(abs, '')); return { ok: true, path: rel, kind: 'json' }; }
    catch (e) { return { ok: false, path: rel, kind: 'json', error: e.message }; }
  }
  if (['.js', '.cjs', '.mjs'].includes(ext)) {
    const text = U.readText(abs, null);
    if (text === null) return { ok: false, path: rel, kind: 'javascript', error: 'cannot read file' };
    const r = checkJavaScript(abs, text);
    return { ok: r.ok, path: rel, kind: 'javascript', error: r.ok ? undefined : r.error };
  }
  if (ext === '.py') {
    const r = U.runCommand(`python -m py_compile "${abs.replace(/"/g, '\\"')}"`, { timeoutMs: 20000 });
    return { ok: r.ok, path: rel, kind: 'python', error: r.ok ? undefined : (r.stderr || r.stdout).trim().split('\n').slice(0, 4).join(' | ') };
  }
  return { ok: true, path: rel, kind: 'skipped' };
}

function syntaxCheckMany(root, files) {
  const results = files.map((f) => syntaxCheck(root, f));
  return { ok: results.every((r) => r.ok), checked: results.length, failed: results.filter((r) => !r.ok), results };
}

/* ------------------------------------------------------------------ output parsing */
function parseTestOutput(output) {
  const text = String(output || '');
  const grab = (re) => { const m = re.exec(text); return m ? Number(m[1]) : null; };
  const nodeTest = { tests: grab(/(?:#|ℹ)\s*tests\s+(\d+)/), pass: grab(/(?:#|ℹ)\s*pass\s+(\d+)/), fail: grab(/(?:#|ℹ)\s*fail\s+(\d+)/) };
  if (nodeTest.pass !== null || nodeTest.fail !== null) return { runner: 'node:test', ...nodeTest };
  const tap = { tests: grab(/^1\.\.(\d+)/m), pass: (text.match(/^ok\s+\d+/gm) || []).length || null, fail: (text.match(/^not ok\s+\d+/gm) || []).length };
  if (tap.tests !== null) return { runner: 'tap', ...tap };
  // jest summary first: it also contains "N passed" / "N failed" that would otherwise match pytest
  const jm = /Tests:\s+(?:(\d+) failed,\s+)?(?:(\d+) skipped,\s+)?(\d+) passed/.exec(text);
  if (jm) return { runner: 'jest', pass: Number(jm[3]), fail: jm[1] ? Number(jm[1]) : 0, skipped: jm[2] ? Number(jm[2]) : 0 };
  const pytest = { pass: grab(/(\d+) passed/), fail: grab(/(\d+) failed/) };
  if (pytest.pass !== null || pytest.fail !== null) return { runner: 'pytest', ...pytest };
  return { runner: 'unknown', tests: null, pass: null, fail: null };
}

/** Pull the first actionable error from compiler/test output. */
function errorHint(output) {
  const text = String(output || '');
  let m = /^(.*?\.[a-z]{1,4}):(\d+)[\s\S]{0,400}?(SyntaxError|TypeError|ReferenceError|RangeError|Error):\s*([^\n]+)/m.exec(text);
  if (m) return { file: m[1].trim(), line: Number(m[2]), kind: m[3], message: m[4].trim().slice(0, 240) };
  m = /(SyntaxError|TypeError|ReferenceError|RangeError|Error):\s*([^\n]+)/.exec(text);
  if (m) return { file: null, line: null, kind: m[1], message: m[2].trim().slice(0, 240) };
  m = /FAIL\s+([^\n]+)/.exec(text);
  if (m) return { file: null, line: null, kind: 'TestFailure', message: m[1].trim().slice(0, 240) };
  return { file: null, line: null, kind: 'Unknown', message: text.trim().split('\n').slice(-1)[0] ? text.trim().split('\n').slice(-1)[0].slice(0, 240) : 'no output' };
}

/* ------------------------------------------------------------------ proof chain */
function proofsFile(state) { return path.join(state.dir, 'proofs.jsonl'); }

function recordProof(state, checks, meta = {}) {
  const file = proofsFile(state);
  U.ensureDir(state.dir);
  let prevHash = 'genesis';
  try {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
    if (lines.length) prevHash = JSON.parse(lines[lines.length - 1]).hash;
  } catch { /* first proof */ }
  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;
  const record = {
    id: U.uniqueId('proof'), ts: U.nowIso(), task: meta.task || null, verdict: failed === 0 ? 'PASS' : 'FAIL',
    passed, failed, total: checks.length, ms: meta.ms || null, prevHash,
    checks: checks.map((c) => ({ name: c.name, ok: c.ok, code: c.code, ms: c.ms })),
    summary: failed === 0 ? `${passed}/${checks.length} checks passed` : `${passed}/${checks.length} passed, ${failed} failed: ${checks.filter((c) => !c.ok).map((c) => c.name).slice(0, 5).join(', ')}`,
  };
  record.hash = U.sha256(`${prevHash}|${record.id}|${record.ts}|${record.verdict}|${passed}/${checks.length}`);
  fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf8');
  return record;
}

function readProofs(state, limit = 20) {
  try {
    const lines = fs.readFileSync(proofsFile(state), 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-limit).map((l) => JSON.parse(l));
  } catch { return []; }
}

/** Full verification pass for a workspace: syntax checks on changed files + configured commands. */
async function verifyWorkspace(root, opts = {}) {
  const t0 = Date.now();
  const state = opts.state || require('./state.cjs').open(root);
  const files = opts.files || Object.keys(state.state.files);
  const syntax = syntaxCheckMany(root, files.filter((f) => /\.(c?js|mjs|json|py)$/.test(f)));
  const checks = [];
  for (const f of syntax.failed) checks.push({ name: `syntax:${f.path}`, ok: false, code: 1, detail: f.error });
  if (opts.commands && opts.commands.length) {
    const res = await runChecks(opts.commands, { cwd: root, concurrency: opts.concurrency || 3 });
    checks.push(...res.results.map((r) => ({ name: r.name, ok: r.ok, code: r.code, ms: r.ms })));
  }
  const passed = checks.filter((c) => c.ok).length + (syntax.ok ? 1 : 0);
  const all = [...checks, ...(syntax.ok ? [{ name: `syntax:${syntax.checked} files`, ok: true, code: 0 }] : [])];
  const record = recordProof(state, all, { task: opts.task || 'verify', ms: Date.now() - t0 });
  return { ...record, syntax, ms: Date.now() - t0 };
}

module.exports = { runCommand, runChecks, syntaxCheck, syntaxCheckMany, parseTestOutput, errorHint, recordProof, readProofs, verifyWorkspace };
