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

function failureText(verify) {
  const parts = [];
  for (const c of verify.checks.filter((x) => !x.ok)) {
    parts.push(`### ${c.name} (exit ${c.code})`);
    const out = [c.stdoutTail, c.stderrTail].filter(Boolean).join('\n').trim();
    parts.push(out.length > 3500 ? out.slice(0, 1800) + '\n...\n' + out.slice(-1600) : out);
  }
  return parts.join('\n').slice(0, 9000);
}

/** One AI repair round: failing output + affected files → labelled multi-file fix → write → syntax gate. */
async function fixPass(root, manifest, verify, opts, client, wstate, round) {
  const text = failureText(verify);
  const allPaths = manifest.tasks.map((t) => t.path);
  const mentioned = allPaths.filter((p) => text.includes(p) || text.includes(path.posix.basename(p)));
  const pick = [];
  for (const p of mentioned) if (!pick.includes(p)) pick.push(p);
  for (const p of allPaths) { if (pick.length >= (opts.maxFixFiles || 6)) break; if (!pick.includes(p)) pick.push(p); }
  const dumps = [];
  for (const rel of pick) {
    const abs = U.safeJoin(root, rel);
    const content = U.readText(abs, '');
    if (!content) continue;
    const lang = AIGEN.fenceLang(AIGEN.extLanguage(rel));
    const body = content.length > 14000 ? content.slice(0, 10000) + '\n/* ... middle omitted for brevity ... */\n' + content.slice(-3500) : content;
    dumps.push(`### FILE: ${rel}\n\`\`\`${lang}\n${body}\n\`\`\``);
  }
  const messages = [
    { role: 'system', content: FIX_SYSTEM_PROMPT },
    { role: 'user', content: `Verification failed:\n\n${text}\n\nCurrent files:\n\n${dumps.join('\n\n')}\n\nReturn ONLY the files that need changes, each as "### FILE: <path>" followed by one complete code block.` },
  ];
  const res = await client.chat({ messages, maxTokens: Math.min(client.config.maxOutputTokens || 16000, opts.fixMaxTokens || 8000), temperature: 0.1, signal: opts.signal });
  const extracted = EX.extractFiles(res.text);
  const applied = []; const rejected = [];
  for (const f of extracted.files) {
    if (!f.path) { rejected.push({ path: null, error: 'unlabelled block ignored' }); continue; }
    const rel = U.toPosix(f.path);
    let abs;
    try { abs = U.safeJoin(root, rel); } catch (e) { rejected.push({ path: rel, error: e.message }); continue; }
    if (!allPaths.includes(rel) && !opts.allowNewFilesInFix) { rejected.push({ path: rel, error: 'path not in manifest' }); continue; }
    const wr = WR.writeChunked(root, rel, f.content, { state: wstate, maxChunkLines: opts.maxChunkLines || 2000 });
    applied.push({ path: rel, ok: !!wr.ok, lines: wr.lines || U.countLines(f.content), error: wr.ok ? null : (wr.error || 'write failed') });
  }
  return { round, files: applied, rejected, calls: 1, tokensOut: res.usage.completionTokens, ms: res.ms, model: res.model, hadLabelledFiles: extracted.files.some((f) => f.path) };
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
  const shared = {
    client, state: wstate, stateFile: opts.stateFile,
    concurrency: opts.workers === undefined || opts.workers === null || opts.workers === 'auto' ? undefined : opts.workers,
    autoTune: opts.autoTune !== false, maxWorkers: opts.maxWorkers === undefined ? 16 : opts.maxWorkers, forceProbe: !!opts.forceProbe,
    maxRepair: opts.maxRepair === undefined ? 2 : opts.maxRepair, maxContinuations: opts.maxContinuations === undefined ? 8 : opts.maxContinuations,
    maxChunkLines: opts.maxChunkLines || 2000, verify: true, resume: opts.resume !== false, baseContext: manifest.context,
    onEvent, signal: opts.signal, projectName: opts.projectName || manifest.name,
  };

  const genResults = []; let tune = null; let aborted = false;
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
      if (!fix.hadLabelledFiles || fix.files.length === 0) { fix.fixRounds.push; fixRounds.push(fix); break; }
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
  const normalCallsForLines = lines / normalChunk;
  const estNormalMs = normalCallsForLines * Math.max(avgCallMs, 1000);
  const metrics = {
    wallMs, lines, filesDone: donePaths.length, failedTasks: failedTasks.length, aborted,
    waves: waves.length, calls: calls + fixCalls, tokensIn, tokensOut: tokensOut + fixTokensOut,
    repaired, continued, fixRounds: fixRoundsUsed,
    linesPerSec: Number((lines / Math.max(0.001, wallMs / 1000)).toFixed(1)),
    avgCallMs, sumTaskMs, effectiveParallelism: Number((sumTaskMs / Math.max(1, wallMs)).toFixed(2)),
    normalAgent: {
      model: 'single agent writing ~' + normalChunk + '-line files sequentially with the same model',
      normalLinesPerCall: normalChunk, llamaCalls: Math.round(normalCallsForLines),
      estNormalMs: Math.round(estNormalMs), estNormalMinutes: Number((estNormalMs / 60000).toFixed(1)),
      speedupVsNormal: Number((estNormalMs / Math.max(1, wallMs)).toFixed(1)),
    },
    est100kMinutesAtThisRate: Number((100000 / Math.max(0.001, lines / Math.max(0.001, wallMs / 1000)) / 60).toFixed(1)),
  };
  const report = {
    name: manifest.name, source: 'codeforge megabuild', generatedAt: U.nowIso(), root: U.toPosix(root),
    tasks: manifest.tasks.length, waves: waves.map((w) => w.map((t) => t.path)),
    status: aborted ? 'aborted' : (failedTasks.length ? 'failed' : (verify ? (verify.ok ? 'PASS' : 'FAIL') : 'unverified')),
    verification: verify ? { ok: verify.ok, commands: verify.commands, checks: verify.checks.map((c) => ({ name: c.name, ok: c.ok, code: c.code })), proof: verify.proof ? { id: verify.proof.id, verdict: verify.proof.verdict, hash: verify.proof.hash } : null } : null,
    fixRounds: fixRounds.map((f) => ({ round: f.round, files: f.files, rejected: f.rejected, tokensOut: f.tokensOut })),
    metrics, tune, client: { provider: client.config.provider, model: client.config.model, stats: client.stats },
    taskResults: tasks.map((t) => ({ path: t.path, status: t.status, lines: t.lines || 0, ms: t.ms || 0, calls: t.calls || 0, repairs: t.repairs || 0, continuations: t.continuations || 0, model: t.model || null, error: t.error || null })),
  };
  try { U.writeJson(path.join(root, '.forge', REPORT_FILE), report); } catch { /* report write must not fail the build */ }
  emit({ type: 'megabuild:done', status: report.status, lines, wallMs, speedupVsNormal: metrics.normalAgent.speedupVsNormal });
  return report;
}

module.exports = { REPORT_FILE, normalizeManifest, normalizeCommands, waveSort, runVerify, failureText, fixPass, runMegaBuild };
