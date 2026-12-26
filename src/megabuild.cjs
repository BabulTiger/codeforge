'use strict';
/**
 * codeforge/megabuild.cjs — project-level parallel AI build orchestrator.
 *
 *   manifest = { name, description, context, tasks:[{path, prompt, contract?, language?, targetLines?, deps?}],
 *                verify: { commands: ['node --test', ...] }, baseline: { normalLinesPerCall: 250 } }
 *
 *   1. dependency waves    tasks run in topological waves (deps first); inside a wave every worker is parallel
 *   2. AI generation       each wave goes through src/aigen.cjs (continuation, verify, self-repair, resume)
 *   3. auto-tune           worker count comes from src/autotune.cjs unless the caller sets it explicitly
 *   4. verification        syntax gate on every generated file + manifest/override commands (parallel)
 *   5. self-fix pass       if verification fails, failing output + current files go back to the model as a
 *                          labelled multi-file repair (### FILE: path), applied, re-verified — up to maxFixRounds
 *   6. proof + report      hash-chained proof record + .forge/megabuild-report.json with measured metrics:
 *                          wall ms, lines, lines/s, effective parallelism (sum task ms / wall ms),
 *                          speedup vs a normal single agent (est. small-chunk sequential time / wall time)
 */
const fs = require('fs');
const path = require('path');
const U = require('./util.cjs');
const ST = require('./state.cjs');
const WR = require('./writer.cjs');
const VF = require('./verifier.cjs');
const LLM = require('./llm.cjs');
const EX = require('./extract.cjs');
const TA = require('./autotune.cjs');
const AIGEN = require('./aigen.cjs');

const REPORT_FILE = 'megabuild-report.json';
const FIX_SYSTEM_PROMPT = [
  'You are codeforge\'s repair worker. The project verification failed.',
  'Return ONLY the files that need changes. For EVERY changed file output the COMPLETE corrected file in this exact shape:',
  '### FILE: <relative/path>',
  '```<lang>',
  '<complete corrected file content>',
  '```',
  'Rules: smallest correct change, no placeholders, no TODOs, no commentary outside the file blocks.',
  'Never return a file that did not change. Keep every existing export other code relies on.',
].join('\n');

/** Accept an array of tasks, {tasks|files}, or a {path: prompt} map. */
function normalizeManifest(manifest) {
  let m;
  if (Array.isArray(manifest)) m = { tasks: manifest };
  else if (manifest && typeof manifest === 'object' && (Array.isArray(manifest.tasks) || Array.isArray(manifest.files))) m = { ...manifest, tasks: manifest.tasks || manifest.files };
  else if (manifest && typeof manifest === 'object') {
    const entries = Object.entries(manifest).filter(([, v]) => typeof v === 'string' || (v && typeof v === 'object'));
    if (entries.length && entries.every(([, v]) => typeof v === 'string' || (v && typeof v === 'object' && (v.prompt || v.brief)))) {
      m = { tasks: entries.map(([p, v]) => (typeof v === 'string' ? { path: p, prompt: v } : { path: p, ...v })) };
    } else m = { tasks: [] };
  } else throw new Error('manifest must be an array, {tasks|files:[...]} or {path: prompt} map');
  const tasks = (m.tasks || []).map((t, i) => {
    const rel = U.toPosix(t.path || t.file || '');
    if (!rel) throw new Error(`manifest task #${i} is missing a path`);
    if (t.prompt === undefined && t.brief === undefined && t.description === undefined) throw new Error(`manifest task ${rel} is missing a prompt`);
    return { ...t, path: rel, prompt: t.prompt || t.brief || t.description };
  });
  const seen = new Set();
  for (const t of tasks) { if (seen.has(t.path)) throw new Error(`duplicate task path: ${t.path}`); seen.add(t.path); }
  for (const t of tasks) for (const d of t.deps || []) if (!seen.has(U.toPosix(d))) throw new Error(`task ${t.path} depends on unknown task ${d}`);
  return {
    name: U.slug(m.name || 'megabuild'), description: m.description || '', context: m.context || m.baseContext || '',
    tasks, verify: { commands: normalizeCommands((m.verify && m.verify.commands) || m.verify || m.commands || []) },
    baseline: { normalLinesPerCall: U.clampInt(m.baseline && m.baseline.normalLinesPerCall, 20, 2000, 250) },
  };
}

function normalizeCommands(cmds) {
  const list = Array.isArray(cmds) ? cmds : [];
  return list.map((c) => (typeof c === 'string' ? { name: c, cmd: c } : { name: c.name || c.cmd, cmd: c.cmd, timeoutMs: c.timeoutMs }));
}

/** Topological waves: tasks whose deps are satisfied in the same or an earlier wave. */
function waveSort(tasks) {
  const byPath = new Map(tasks.map((t) => [U.toPosix(t.path), t]));
  const placed = new Set(); const waves = []; let remaining = tasks.slice(); let guard = 0;
  while (remaining.length && guard++ < tasks.length + 2) {
    const wave = remaining.filter((t) => (t.deps || []).every((d) => placed.has(U.toPosix(d))));
    if (!wave.length) throw new Error(`dependency cycle or unknown dependency among: ${remaining.map((t) => t.path).join(', ')}`);
    for (const t of wave) placed.add(U.toPosix(t.path));
    waves.push(wave);
    const ids = new Set(wave.map((t) => U.toPosix(t.path)));
    remaining = remaining.filter((t) => !ids.has(U.toPosix(t.path)));
  }
  return waves;
}

/** Normalize a probe result into the compact tune summary stored in reports. */
function tuneSummary(t) {
  if (!t) return null;
  return {
    ok: !!t.ok, recommendedWorkers: t.ok ? t.recommendedWorkers : 1,
    singleTokPerSec: t.ok && t.single ? t.single.tokPerSec : null, estLinesPerSec: t.ok ? t.estLinesPerSec : null,
    estParallelSpeedup: t.ok ? t.estParallelSpeedup : null, rateLimited: !!t.rateLimited, saturated: !!t.saturated,
    levels: t.ok && t.levels ? t.levels.map((l) => ({ concurrency: l.concurrency, ok: l.ok, failed: l.failed, tokPerSec: l.tokPerSec })) : [],
    probeMs: t.probeMs || 0, cached: !!t.cached, error: t.error || null,
  };
}

async function runVerify(root, manifest, generatedPaths, opts, wstate) {
  const t0 = Date.now();
  const files = generatedPaths.filter((f) => /\.(c?js|mjs|json|py)$/.test(f));
  const syntax = VF.syntaxCheckMany(root, files);
  const checks = [];
  for (const f of syntax.failed) checks.push({ name: `syntax:${f.path}`, ok: false, code: 1, stderrTail: String(f.error || '').slice(0, 2000), stdoutTail: '' });
  const cmds = normalizeCommands([...(manifest.verify.commands || []), ...(opts.verifyCommands || [])]);
  const cmdRes = cmds.length ? await VF.runChecks(cmds, { cwd: root, concurrency: Math.min(4, Math.max(1, cmds.length)) }) : { results: [], passed: 0, failed: 0 };
  for (const r of cmdRes.results) checks.push({ name: r.name, ok: r.ok, code: r.code, ms: r.ms, stdoutTail: r.stdoutTail, stderrTail: r.stderrTail });
  if (syntax.ok) checks.push({ name: `syntax:${syntax.checked} files`, ok: true, code: 0 });
  const ok = checks.every((c) => c.ok);
  const record = wstate ? VF.recordProof(wstate, checks, { task: `megabuild:${manifest.name}:${opts._phase || 'verify'}`, ms: Date.now() - t0 }) : null;
  return { ok, checks, syntax, commands: { total: cmdRes.results.length, passed: cmdRes.passed, failed: cmdRes.failed }, proof: record, ms: Date.now() - t0 };
}

/** Read the exact source lines of the first failing test assertions (file:line references in the output). */
function failingAssertionContext(root, out) {
  const linesOut = String(out || '').split(/\r?\n/);
  const refs = [];
  const seen = new Set();
  const re = /((?:test[\\/][\w.\-/]+|\b[\w.\-/]+)\.test\.[cm]?[jt]s):(\d+)(?::(\d+))?/g;
  let m;
  while ((m = re.exec(out)) !== null && refs.length < 6) {
    const file = m[1].replace(/\\/g, '/').replace(/^.*?(test\/)/, 'test/');
    const line = Number(m[2]);
    const key = file + ':' + line;
    if (seen.has(key)) continue;
    seen.add(key);
    const abs = U.safeJoin(root, file);
    const content = U.readText(abs, null);
    if (!content) continue;
    const src = content.split(/\r?\n/);
    const snippet = src.slice(Math.max(0, line - 2), Math.min(src.length, line + 2)).join('\n');
    refs.push(`--- ${file}:${line} (first failing assertion) ---\n${snippet}`);
  }
  return refs.join('\n');
}

/**
 * Function-level targeting for the fix pass: from the failing assertion source lines, find the
 * identifiers that are CALLED (e.g. balanceSheet(journal, chart), deserializeLedger(...)) and map them to
 * the manifest source file that exports them. Those files go first in the fix prompt.
 */
function targetedFiles(root, manifest, verify) {
  const out = verify.checks.filter((x) => !x.ok).map((c) => [c.stdoutTail, c.stderrTail].filter(Boolean).join('\n')).join('\n');
  const ctx = failingAssertionContext(root, out);
  const allLines = ctx.split('\n').filter((l) => l && !l.startsWith('---'));
  const assertionLines = allLines.filter((l) => /assert\s*\.|expect\s*\(/.test(l)).map((l) => l.trim()).filter(Boolean);
  const called = new Set();
  // scan the assertion lines AND the surrounding ±2 lines (the call that produced the failing value is usually one line above)
  for (const l of allLines) { const re = /\b([A-Za-z_$][\w$]*)\(/g; let m; while ((m = re.exec(l)) !== null) called.add(m[1]); }
  for (const k of ['assert', 'strictEqual', 'deepStrictEqual', 'deepEqual', 'equal', 'notStrictEqual', 'throws', 'rejects', 'ok', 'if', 'for', 'while', 'expect']) called.delete(k);
  const scored = [];
  for (const t of manifest.tasks || []) {
    if (/\.test\.|^test\/|tests\//.test(t.path)) continue;
    const content = U.readText(U.safeJoin(root, t.path), '');
    if (!content) continue;
    let score = 0;
    for (const name of called) {
      // ESM exports + CommonJS exports (module.exports = { name } / exports.name =)
      const re = new RegExp(`export\\s+(?:async\\s+)?(?:function|const|let|class)\\s+${name}\\b|export\\s*\\{[^}]*\\b${name}\\b|exports\\.${name}\\b|module\\.exports\\s*=\\s*\\{[^}]*\\b${name}\\b`);
      if (re.test(content)) score++;
    }
    if (score > 0) scored.push({ path: t.path, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const hits = scored.map((s) => s.path);
  const hitScores = Object.fromEntries(scored.map((s) => [s.path, s.score]));
  return { assertionLines, called: [...called], hits, hitScores };
}

function failureText(verify, root) {
  const parts = [];
  for (const c of verify.checks.filter((x) => !x.ok)) {
    parts.push(`### ${c.name} (exit ${c.code})`);
    const out = [c.stdoutTail, c.stderrTail].filter(Boolean).join('\n').trim();
    parts.push(out.length > 3500 ? out.slice(0, 1800) + '\n...\n' + out.slice(-1600) : out);
    if (root) {
      const ctx = failingAssertionContext(root, [c.stdoutTail, c.stderrTail].filter(Boolean).join('\n'));
      if (ctx) parts.push('Failing assertion source lines:\n' + ctx.slice(0, 1500));
    }
    if (parts.join('\n').length > 8000) break;
  }
  return parts.join('\n').slice(0, 11000);
}

/** One AI repair round: failing output + contracts + current files → labelled multi-file fix → write. */
async function fixPass(root, manifest, verify, opts, client, wstate, round) {
  const text = failureText(verify, root);
  const allPaths = manifest.tasks.map((t) => t.path);
  const contractByPath = new Map(manifest.tasks.map((t) => [t.path, String(t.contract || '')]));
  const mentioned = allPaths.filter((p) => text.includes(p) || text.includes(path.posix.basename(p)));
  const targeted = targetedFiles(root, manifest, verify);
  const applied = []; const rejected = [];
  let calls = 0; let tokensOut = 0; let msTotal = 0; let model = null;
  const maxOut = Math.min(client.config.maxOutputTokens || 16000, opts.fixMaxTokens || 6000);

  async function writeFixed(rel, content) {
    const abs = U.safeJoin(root, rel);
    const before = U.readText(abs, null);
    const lang = AIGEN.extLanguage(rel);
    const wr = WR.writeChunked(root, rel, content, { state: wstate, maxChunkLines: opts.maxChunkLines || 2000 });
    if (wr.ok) {
      // syntax gate: a fix that corrupts the file is reverted and rejected, never left on disk
      let v;
      if (['javascript', 'json', 'python'].includes(lang)) v = VF.syntaxCheck(root, rel);
      else { const b = EX.braceBalance(content); v = { ok: b.braces <= 0 && b.parens <= 0 && b.brackets <= 0 && !b.openBlockComment && content.trim().length > 0, error: 'unbalanced or empty content' }; }
      if (!v.ok) {
        if (before !== null) WR.writeFile(root, rel, before, { state: wstate, force: true });
        rejected.push({ path: rel, error: 'fix rejected (syntax): ' + String(v.error || '').slice(0, 150) });
        return false;
      }
    }
    applied.push({ path: rel, ok: !!wr.ok, lines: wr.lines || U.countLines(content), error: wr.ok ? null : (wr.error || 'write failed') });
    return !!wr.ok;
  }

  const focused = targeted.hits.length > 0 && !opts.fixBroad;
  if (focused) {
    // FOCUSED repair: one small request per implementation file that exports the function called by the
    // failing assertion. A single-file prompt keeps the model on the bug instead of wandering to other files.
    // Only the top-scoring file(s) are targeted (highest number of called-and-exported identifiers).
    const topScore = targeted.hitScores ? Math.max(...targeted.hits.map((p) => targeted.hitScores[p] || 0)) : 0;
    const focusFiles = targeted.hits.filter((p) => (targeted.hitScores ? targeted.hitScores[p] : 0) === topScore).slice(0, 2);
    for (const rel of focusFiles) {
      const abs = U.safeJoin(root, rel);
      const content = U.readText(abs, '');
      if (!content) continue;
      const lang = AIGEN.fenceLang(AIGEN.extLanguage(rel));
      const contract = contractByPath.get(rel) || '';
      const body = content.length > 20000 ? content.slice(0, 12000) + '\n/* ... middle omitted ... */\n' + content.slice(-7000) : content;
      const userText = [
        `Failing assertion lines (trace the FIRST failing one into the function it calls):\n${targeted.assertionLines.slice(0, 6).join('\n')}`,
        `Verification output (tail):\n${text.slice(0, 3000)}`,
        contract ? `Contract for ${rel} (authoritative):\n${contract.slice(0, 2500)}` : '',
        `File ${rel} (complete current content):\n\`\`\`${lang}\n${body}\n\`\`\``,
        `Find the bug inside this file and return the COMPLETE corrected ${rel} in one \`\`\`${lang} code block. Do not change anything else.`,
      ].filter(Boolean).join('\n\n');
      try {
        const res = await client.chat({ messages: [{ role: 'system', content: FIX_SYSTEM_PROMPT + ' In this request reply with ONLY one code block containing the complete corrected file — no "### FILE" labels, no prose.' }, { role: 'user', content: userText }], maxTokens: maxOut, temperature: 0.1, signal: opts.signal });
        calls++; tokensOut += res.usage.completionTokens; msTotal += res.ms; model = res.model;
        const picked = EX.extractSingle(res.text, { language: AIGEN.extLanguage(rel) });
        const fixed = picked.content || '';
        if (fixed.length > 40 && fixed !== content) await writeFixed(rel, fixed);
        else rejected.push({ path: rel, error: 'focused repair returned no usable change' });
      } catch (e) {
        rejected.push({ path: rel, error: String(e && e.message ? e.message : e).slice(0, 160) });
      }
    }
  }
  if (!focused || applied.length === 0) {
    // GENERIC repair: labelled multi-file fix across the relevant files (also the fallback when the
    // focused single-file repair produced no usable change)
    const pick = [];
    const push = (p) => { if (!pick.includes(p)) pick.push(p); };
    for (const p of targeted.hits) push(p);
    for (const p of mentioned) push(p);
    const importRe = /(?:from\s+['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"])/g;
    for (const rel of mentioned.slice(0, 6)) {
      const content = U.readText(U.safeJoin(root, rel), '');
      let im; let guard = 0;
      while ((im = importRe.exec(content)) !== null && guard++ < 60) {
        const spec = im[1] || im[2] || im[3];
        if (!spec || !spec.startsWith('.')) continue;
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
        const stripped = resolved.replace(/\.(js|cjs|mjs|ts)$/, '');
        const hit = allPaths.find((p) => p === resolved || p.replace(/\.(js|cjs|mjs|ts)$/, '') === stripped);
        if (hit) push(hit);
      }
    }
    for (const p of allPaths) if (!/\.test\.|^test\/|tests\//.test(p)) push(p);
    for (const p of allPaths) if (!pick.includes(p)) push(p);
    const maxFixFiles = U.clampInt(opts.maxFixFiles === undefined ? 8 : opts.maxFixFiles, 1, 20, 8);
    const chosen = pick.slice(0, maxFixFiles);
    // editable closure: manifest paths + existing source files imported by manifest files (ESM/CJS relative imports)
    const editable = new Set(allPaths);
    const closureExtra = [];
    for (const rel of allPaths) {
      const content = U.readText(U.safeJoin(root, rel), '');
      if (!content) continue;
      let im; let guard = 0; const re = /(?:from\s+['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"])/g;
      while ((im = re.exec(content)) !== null && guard++ < 60) {
        const spec = im[1] || im[2] || im[3];
        if (!spec || !spec.startsWith('.')) continue;
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
        const cands = [resolved, resolved + '.js', resolved + '.cjs', resolved + '.mjs', resolved.replace(/\.js$/, '.cjs'), resolved.replace(/\.js$/, '.ts')];
        const hit = cands.find((c) => U.exists(U.safeJoin(root, c)));
        if (!hit) continue;
        editable.add(hit);
        if (!allPaths.includes(hit) && !closureExtra.includes(hit) && !chosen.includes(hit)) closureExtra.push(hit);
      }
    }
    const dumps = []; const contracts = [];
    for (const rel of [...chosen, ...closureExtra.slice(0, 6)]) {
      const content = U.readText(U.safeJoin(root, rel), '');
      if (!content) continue;
      const lang = AIGEN.fenceLang(AIGEN.extLanguage(rel));
      const body = content.length > 16000 ? content.slice(0, 9000) + '\n/* ... middle omitted for brevity ... */\n' + content.slice(-6000) : content;
      dumps.push(`### FILE: ${rel}\n\`\`\`${lang}\n${body}\n\`\`\``);
      const c = contractByPath.get(rel);
      if (c) contracts.push(`- ${rel}: ${c.length > 700 ? c.slice(0, 700) + ' …' : c}`);
    }
    const intro = [
      `Verification failed:\n\n${text}`,
      targeted.assertionLines.length ? `Failing assertion lines:\n${targeted.assertionLines.slice(0, 6).join('\n')}` : '',
      contracts.length ? `File contracts from the manifest:\n${contracts.join('\n')}` : '',
      `Current files:\n\n${dumps.join('\n\n')}`,
      'Fix the root cause(s); contracts are authoritative. If a test contradicts the contract (typo in a function name, wrong expected value), fix the TEST. Change an implementation file only when the implementation contradicts the contract — and when you do, return that file COMPLETE (never truncated). Return ONLY the files that need changes, each as "### FILE: <path>" followed by one complete code block — no prose.',
    ].filter(Boolean).join('\n\n');
    const messages = [{ role: 'system', content: FIX_SYSTEM_PROMPT }, { role: 'user', content: intro }];
    let res = await client.chat({ messages, maxTokens: maxOut, temperature: 0.1, signal: opts.signal });
    let extracted = EX.extractFiles(res.text);
    calls++; tokensOut += res.usage.completionTokens; msTotal += res.ms; model = res.model;
    if (!extracted.files.some((f) => f.path)) {
      const retryMessages = [...messages, { role: 'assistant', content: res.text.slice(0, 3000) }, { role: 'user', content: 'Your previous reply did not contain any "### FILE: <path>" blocks. Reply again with ONLY "### FILE: <path>" followed by one complete ```<lang> code block per file that must change. No explanation.' }];
      const res2 = await client.chat({ messages: retryMessages, maxTokens: maxOut, temperature: 0.1, signal: opts.signal });
      calls++; tokensOut += res2.usage.completionTokens; msTotal += res2.ms; model = res2.model;
      res = res2; extracted = EX.extractFiles(res.text);
    }
    for (const f of extracted.files) {
      if (!f.path) { rejected.push({ path: null, error: 'unlabelled block ignored' }); continue; }
      const rel = U.toPosix(f.path);
      let abs;
      try { abs = U.safeJoin(root, rel); } catch (e) { rejected.push({ path: rel, error: e.message }); continue; }
      if (!editable.has(rel) && !opts.allowNewFilesInFix) { rejected.push({ path: rel, error: 'path not in manifest or its import closure' }); continue; }
      await writeFixed(rel, f.content);
    }
  }

  // keep the aigen resume state in sync with files changed by a fix round, so a later resume keeps the fix
  // instead of regenerating the file from its pre-fix hash
  try {
    const gs = AIGEN.loadGenState(root, opts.stateFile);
    let touched = 0;
    for (const a of applied) {
      if (!a.ok) continue;
      const abs = U.safeJoin(root, a.path);
      const content = U.readText(abs, '');
      if (content === null) continue;
      const prev = gs.data.tasks[a.path] || { path: a.path };
      gs.data.tasks[a.path] = { ...prev, status: 'done', hash: U.sha256(content), lines: U.countLines(content), bytes: U.byteLength(content), fixedBy: 'fixRound' + round, updatedAt: U.nowIso() };
      touched++;
    }
    if (touched) AIGEN.saveGenState(gs);
  } catch (e) { if (process.env.CODEFORGE_DEBUG) console.error('fixPass state sync failed:', e && e.message); }
  return { round, files: applied, rejected, calls, tokensOut, ms: msTotal, model, mode: focused ? 'focused' : 'generic', hadLabelledFiles: applied.length > 0 };
}

/**
 * Run a full project build from a manifest.
 * @param {string} root workspace directory
 * @param {object|array} manifestArg manifest object / task array / {path: prompt} map
 * @param {object} [opts] { workers? (undefined=auto-tune), autoTune?, maxWorkers?, client?, clientOptions?, maxRepair?, maxContinuations?, maxFixRounds?=1, verifyCommands?, resume?, onEvent?, signal?, forceProbe?, stateFile?, maxChunkLines?, projectName? }
 */
async function runMegaBuild(root, manifestArg, opts = {}) {
  const t0 = Date.now();
  root = path.resolve(root);
  const manifest = normalizeManifest(manifestArg);
  if (!manifest.tasks.length) throw new Error('manifest has no tasks');
  const onEvent = opts.onEvent || (() => {});
  const emit = (e) => { try { onEvent({ ...e, ts: U.nowIso() }); } catch { /* ignore */ } };
  const waves = waveSort(manifest.tasks);
  emit({ type: 'megabuild:start', name: manifest.name, tasks: manifest.tasks.length, waves: waves.length });
  const wstate = opts.state || ST.open(root, { project: { name: opts.projectName || manifest.name, kind: 'megabuild' } });
  const client = opts.client || LLM.createClient({ ...(opts.clientOptions || {}), timeoutMs: opts.timeoutMs || 180000 });
  const stateFile = opts.stateFile || path.join('.forge', 'aigen-state.json');
  // AUTO-TUNE ONCE for the whole build: one few-second probe decides the worker count, every wave
  // reuses it (no per-wave re-probing). Explicit `workers` skips the probe.
  const explicitWorkers = opts.workers === undefined || opts.workers === null || opts.workers === 'auto' ? undefined : opts.workers;
  let tune = null; let waveWorkers;
  if (explicitWorkers !== undefined) {
    waveWorkers = U.clampInt(explicitWorkers, 1, 64, 4);
  } else if (opts.autoTune !== false) {
    tune = await TA.probeAndTune(client, { root, maxWorkers: opts.maxWorkers === undefined ? 16 : opts.maxWorkers, force: !!opts.forceProbe, signal: opts.signal, onEvent });
    waveWorkers = tune && tune.ok ? U.clampInt(tune.recommendedWorkers, 1, 64, 4) : 1;
    emit({ type: 'tune', recommendedWorkers: waveWorkers, singleTokPerSec: tune && tune.single ? tune.single.tokPerSec : null, estLinesPerSec: tune && tune.estLinesPerSec ? tune.estLinesPerSec : null, estParallelSpeedup: tune && tune.estParallelSpeedup ? tune.estParallelSpeedup : null, rateLimited: !!(tune && tune.rateLimited), cached: !!(tune && tune.cached), probeMs: (tune && tune.probeMs) || 0 });
  } else {
    waveWorkers = 4;
  }
  const shared = {
    client, state: wstate, stateFile: opts.stateFile,
    concurrency: waveWorkers, autoTune: false,
    maxRepair: opts.maxRepair === undefined ? 2 : opts.maxRepair, maxContinuations: opts.maxContinuations === undefined ? 8 : opts.maxContinuations,
    maxChunkLines: opts.maxChunkLines || 2000, verify: true, resume: opts.resume !== false, baseContext: manifest.context,
    onEvent, signal: opts.signal, projectName: opts.projectName || manifest.name,
  };

  const genResults = []; let aborted = false;
  for (let w = 0; w < waves.length; w++) {
    emit({ type: 'megabuild:wave', wave: w + 1, waves: waves.length, tasks: waves[w].map((t) => t.path) });
    const res = await AIGEN.generateFiles(root, waves[w], shared);
    genResults.push({ wave: w + 1, ok: res.ok, done: res.done, skipped: res.skipped, failed: res.failed, lines: res.lines, wallMs: res.wallMs, calls: res.calls, tokensIn: res.tokensIn, tokensOut: res.tokensOut, tasks: res.tasks });
    if (res.tune && !tune) tune = res.tune;
    if (res.aborted) { aborted = true; break; }
  }
  const tasks = genResults.flatMap((g) => g.tasks || []);
  const generatedPaths = manifest.tasks.map((t) => t.path).filter((p) => U.exists(U.safeJoin(root, p)));
  const donePaths = tasks.filter((t) => t.status === 'done' || t.status === 'skipped').map((t) => t.path);
  const failedTasks = tasks.filter((t) => t.status === 'failed' || t.status === 'pending');

  // verification + optional AI fix rounds
  let verify = null; const fixRounds = []; let fixRoundsUsed = 0;
  if (!aborted && generatedPaths.length) {
    verify = await runVerify(root, manifest, manifest.tasks.map((t) => t.path), opts, wstate);
    emit({ type: 'megabuild:verify', ok: verify.ok, checks: verify.checks.map((c) => ({ name: c.name, ok: c.ok })) });
    const maxFix = U.clampInt(opts.maxFixRounds === undefined ? 1 : opts.maxFixRounds, 0, 4, 1);
    while (!verify.ok && fixRoundsUsed < maxFix && !(opts.signal && opts.signal.aborted)) {
      fixRoundsUsed++;
      emit({ type: 'megabuild:fix', round: fixRoundsUsed });
      opts._phase = 'fix' + fixRoundsUsed;
      const fix = await fixPass(root, manifest, verify, { ...opts, ...shared }, client, wstate, fixRoundsUsed);
      if (!fix.hadLabelledFiles || fix.files.length === 0) { fixRounds.push(fix); break; }
      fixRounds.push(fix);
      verify = await runVerify(root, manifest, manifest.tasks.map((t) => t.path), opts, wstate);
      emit({ type: 'megabuild:verify', ok: verify.ok, checks: verify.checks.map((c) => ({ name: c.name, ok: c.ok })), afterFixRound: fixRoundsUsed });
    }
  }

  const wallMs = Date.now() - t0;
  const lines = genResults.reduce((n, g) => n + (g.lines || 0), 0);
  const sumTaskMs = tasks.reduce((n, t) => n + (t.ms || 0), 0);
  const calls = tasks.reduce((n, t) => n + (t.calls || 0), 0);
  const tokensIn = tasks.reduce((n, t) => n + (t.tokensIn || 0), 0);
  const tokensOut = tasks.reduce((n, t) => n + (t.tokensOut || 0), 0);
  const repaired = tasks.reduce((n, t) => n + (t.repairs || 0), 0);
  const continued = tasks.reduce((n, t) => n + (t.continuations || 0), 0);
  const fixCalls = fixRounds.reduce((n, f) => n + (f.calls || 0), 0);
  const fixTokensOut = fixRounds.reduce((n, f) => n + (f.tokensOut || 0), 0);
  const avgCallMs = calls > 0 ? Math.round(sumTaskMs / calls) : 0;
  const efficiency = tune && tune.ok ? Math.min(1, tune.estParallelSpeedup / Math.max(1, tune.recommendedWorkers)) : null;
  const normalChunk = manifest.baseline.normalLinesPerCall;
  const generatedCalls = tasks.filter((t) => t.status === 'done').reduce((n, t) => n + (t.calls || 0), 0);
  const normalCallsForLines = lines / normalChunk;
  const genAvgCallMs = generatedCalls > 0 ? Math.round(sumTaskMs / generatedCalls) : 0;
  const estNormalMs = generatedCalls > 0 ? Math.round(normalCallsForLines * Math.max(genAvgCallMs, 1000)) : null;
  const metrics = {
    wallMs, lines, filesDone: donePaths.length, failedTasks: failedTasks.length, aborted,
    waves: waves.length, calls: calls + fixCalls, tokensIn, tokensOut: tokensOut + fixTokensOut,
    repaired, continued, fixRounds: fixRoundsUsed, resumedFiles: tasks.filter((t) => t.status === 'skipped').length,
    linesPerSec: Number((lines / Math.max(0.001, wallMs / 1000)).toFixed(1)),
    avgCallMs: generatedCalls > 0 ? genAvgCallMs : avgCallMs, sumTaskMs, effectiveParallelism: Number((sumTaskMs / Math.max(1, wallMs)).toFixed(2)),
    normalAgent: generatedCalls > 0 ? {
      model: 'single agent writing ~' + normalChunk + '-line files sequentially with the same model',
      normalLinesPerCall: normalChunk, normalCalls: Math.round(normalCallsForLines),
      estNormalMs, estNormalMinutes: Number((estNormalMs / 60000).toFixed(1)),
      speedupVsNormal: Number((estNormalMs / Math.max(1, wallMs)).toFixed(1)),
    } : {
      model: 'resume / verify-only run: no generation calls in this run (files were generated earlier)',
      normalLinesPerCall: normalChunk, speedupVsNormal: null, estNormalMs: null, note: 'speedup is measured on the generation run, not on resume runs',
    },
    est100kMinutesAtThisRate: Number((100000 / Math.max(0.001, lines / Math.max(0.001, wallMs / 1000)) / 60).toFixed(1)),
  };
  const report = {
    name: manifest.name, source: 'codeforge megabuild', generatedAt: U.nowIso(), root: U.toPosix(root),
    tasks: manifest.tasks.length, waves: waves.map((w) => w.map((t) => t.path)),
    status: aborted ? 'aborted' : (failedTasks.length ? 'failed' : (verify ? (verify.ok ? 'PASS' : 'FAIL') : 'unverified')),
    verification: verify ? { ok: verify.ok, commands: verify.commands, checks: verify.checks.map((c) => ({ name: c.name, ok: c.ok, code: c.code })), proof: verify.proof ? { id: verify.proof.id, verdict: verify.proof.verdict, hash: verify.proof.hash } : null } : null,
    fixRounds: fixRounds.map((f) => ({ round: f.round, files: f.files, rejected: f.rejected, tokensOut: f.tokensOut })),
    metrics, tune: tuneSummary(tune), workers: waveWorkers, client: { provider: client.config.provider, model: client.config.model, stats: client.stats },
    taskResults: tasks.map((t) => ({ path: t.path, status: t.status, lines: t.lines || 0, ms: t.ms || 0, calls: t.calls || 0, repairs: t.repairs || 0, continuations: t.continuations || 0, model: t.model || null, error: t.error || null })),
  };
  try { U.writeJson(path.join(root, '.forge', REPORT_FILE), report); } catch { /* report write must not fail the build */ }
  emit({ type: 'megabuild:done', status: report.status, lines, wallMs, speedupVsNormal: metrics.normalAgent.speedupVsNormal });
  return report;
}

module.exports = { REPORT_FILE, normalizeManifest, normalizeCommands, waveSort, runVerify, failureText, failingAssertionContext, targetedFiles, fixPass, runMegaBuild };
