'use strict';
/**
 * codeforge/aigen.cjs — parallel AI code-generation engine.
 *
 * One task = one source file. A worker pool of `concurrency` AI workers runs tasks in parallel:
 *   1. build a strict codegen prompt (path, language, target length, contract, project context);
 *   2. call the LLM (src/llm.cjs: retries, model fallback, thinking-off);
 *   3. extract the code (src/extract.cjs: single block, labelled multifile, JSON);
 *   4. CONTINUATION loop: a 3,000+ line file is assembled from several "continue where you stopped"
 *      calls whenever the answer is cut off (finish_reason=length or unbalanced code);
 *   5. write through the crash-safe writer (src/writer.cjs: temp part -> verify -> atomic rename);
 *   6. VERIFY the written file (src/verifier.cjs: JS via vm.Script / ESM stdin check, JSON, Python
 *      compile; balanced-brace gate for TS/TSX/Vue/Svelte);
 *   7. SELF-REPAIR loop: if verification fails, the error + previous code go back to the model
 *      ("fix this and return the complete file"), up to `maxRepair` rounds;
 *   8. RESUME: every task transition is persisted to `.forge/aigen-state.json` atomically; a crashed
 *      or aborted run resumes by skipping completed tasks and retrying the rest.
 *
 * Metrics: lines, files, calls, tokens, wall ms, lines/sec, effective parallelism
 * (sum of per-task ms / wall ms), repairs, continuations, per-task timings.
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

const STATE_FILE = 'aigen-state.json';
const SYSTEM_PROMPT = [
  'You are codeforge\'s code-generation worker. You write ONE complete, production-quality source file per reply.',
  'Rules:',
  '- Reply with exactly one fenced code block (```<lang> ... ```) containing the WHOLE file, and nothing else.',
  '- Complete, runnable code: no placeholders, no TODOs, no "..." omissions, no pseudo-code, no prose outside the block.',
  '- Follow the requested file path, language, exported API contract and line target exactly.',
  '- Use only the language standard library and the files listed in the contract; do not import packages that are not named there.',
  '- Validate inputs at boundaries, handle edge cases, and fail loudly with actionable error messages.',
  '- The code block is written to disk verbatim: it must be syntactically valid on its own.',
  '- Prefer clear, dense, real implementations over comments; short JSDoc/docstrings on exported symbols are welcome.',
].join('\n');

function extLanguage(rel) {
  const ext = path.extname(rel).toLowerCase();
  const map = { '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript', '.ts': 'typescript', '.tsx': 'typescript', '.py': 'python', '.go': 'go', '.rs': 'rust', '.json': 'json', '.md': 'markdown', '.css': 'css', '.html': 'html', '.sql': 'sql', '.yaml': 'yaml', '.yml': 'yaml', '.sh': 'shell', '.vue': 'vue', '.svelte': 'svelte' };
  return map[ext] || 'text';
}

function fenceLang(language) {
  const map = { javascript: 'js', typescript: 'ts', python: 'python', go: 'go', rust: 'rust', json: 'json', markdown: 'markdown', css: 'css', html: 'html', sql: 'sql', yaml: 'yaml', shell: 'bash', vue: 'vue', svelte: 'svelte' };
  return map[language] || '';
}

/** Target tokens for a file: ~18 tokens per line of code + prompt overhead, clamped to the output cap. */
function tokensForLines(targetLines, maxOutputTokens = LLM.DEFAULT_MAX_OUTPUT_TOKENS) {
  if (!targetLines) return Math.min(4000, maxOutputTokens);
  return U.clampInt(Math.round(Number(targetLines) * 18 + 400), 800, maxOutputTokens, Math.min(4000, maxOutputTokens));
}

function buildTaskPrompt(task, opts, repair) {
  const language = task.language || extLanguage(task.path);
  const target = Number(task.targetLines) || 0;
  const L = [];
  L.push(`FILE: ${task.path}`);
  L.push(`LANGUAGE: ${language}${fenceLang(language) ? ` (fence tag: ${fenceLang(language)})` : ''}`);
  if (target) L.push(`TARGET LENGTH: about ${target} lines (write the full file; do not stop early).`);
  L.push('');
  if (task.deps && task.deps.length) L.push(`IMPORTS AVAILABLE (already generated in this project): ${task.deps.join(', ')}`);
  if (opts.baseContext) { L.push('## Project overview'); L.push(String(opts.baseContext).trim()); L.push(''); }
  L.push('## What this file must do');
  L.push(String(task.prompt || task.brief || `Implement ${task.path} completely.`).trim());
  L.push('');
  L.push('## API contract (must match exactly)');
  L.push(String(task.contract || 'No cross-file contract; keep this file self-contained and export everything the description names.').trim());
  if (repair) {
    L.push('');
    L.push(`## REPAIR ROUND ${repair.round}`);
    L.push(`Your previous reply for ${task.path} FAILED verification: ${repair.error}`);
    L.push('Previous code:');
    L.push('```' + fenceLang(language));
    L.push(repair.previous.length > 12000 ? repair.previous.slice(0, 6000) + '\n/* ... middle omitted ... */\n' + repair.previous.slice(-5000) : repair.previous);
    L.push('```');
    L.push(`Fix the root cause and return the COMPLETE corrected file in one \`\`\`${fenceLang(language)} code block. Do not explain.`);
  } else {
    L.push('');
    L.push(`Return ONLY one \`\`\`${fenceLang(language)} code block with the complete file.`);
  }
  return L.join('\n');
}

function pickFileFromReply(reply, taskPath) {
  const all = EX.extractFiles(reply);
  if (taskPath) {
    const wanted = U.toPosix(taskPath);
    const hit = all.files.find((f) => f.path && U.toPosix(f.path) === wanted);
    if (hit) return { content: hit.content, mode: all.kind };
  }
  const single = EX.extractSingle(reply, { language: extLanguage(taskPath || '') });
  return { content: single.content, mode: all.kind };
}

/** Strip a fence wrapper from a continuation reply and join it to the partial content. */
function joinContinuation(content, replyText) {
  let piece = String(replyText || '').trim();
  if (!piece) return content;
  const fenceHead = /^```[A-Za-z0-9_+-]*\s*\n/.exec(piece);
  if (fenceHead) piece = piece.slice(fenceHead[0].length);
  if (/```\s*$/.test(piece)) piece = piece.replace(/```\s*$/, '');
  // the model sometimes repeats the tail lines it was shown: drop a duplicated prefix
  const tailLines = content.split('\n').slice(-6).join('\n').trim();
  piece = piece.replace(/^\n+/, '');
  if (tailLines && piece.startsWith(tailLines)) piece = piece.slice(tailLines.length).replace(/^\n+/, '');
  if (!piece) return content;
  return content.endsWith('\n') ? content + piece : content + '\n' + piece;
}

/** Lightweight structural gate for files the syntax checker cannot parse (TS/TSX/Vue/Svelte). */
function lightBalanceOk(content) {
  const b = EX.braceBalance(content);
  return b.braces <= 0 && b.parens <= 0 && b.brackets <= 0 && !b.openBlockComment;
}

function verifyWritten(root, rel, content, language) {
  if (language === 'typescript' || language === 'vue' || language === 'svelte' || language === 'go' || language === 'rust') {
    // no offline parser for these: fall back to the balanced-brace gate + non-empty check
    if (!content.trim()) return { ok: false, kind: 'light', error: 'empty file' };
    return lightBalanceOk(content) ? { ok: true, kind: 'light' } : { ok: false, kind: 'light', error: 'unbalanced braces/parens/brackets — the file looks cut off or malformed' };
  }
  const r = VF.syntaxCheck(root, rel);
  if (r.kind === 'skipped') return { ok: true, kind: 'skipped' };
  return { ok: r.ok, kind: r.kind, error: r.error };
}

function statePath(root, stateFile) { return stateFile ? path.resolve(root, stateFile) : path.join(root, '.forge', STATE_FILE); }

function loadGenState(root, stateFile) {
  const file = statePath(root, stateFile);
  const existing = U.readJson(file, null);
  if (existing && existing.version === 1 && existing.tasks) return { file, data: existing };
  return { file, data: { version: 1, root: path.resolve(root), createdAt: U.nowIso(), updatedAt: U.nowIso(), tasks: {}, runs: [] } };
}

function saveGenState(gs) {
  gs.data.updatedAt = U.nowIso();
  U.writeJson(gs.file, gs.data);
}

function taskKey(task) { return U.toPosix(task.path); }

function normalizeTask(task) {
  if (!task || typeof task !== 'object') throw new Error('task must be an object with path + prompt');
  const rel = U.toPosix(task.path || task.file || '');
  if (!rel) throw new Error('task needs a path');
  return {
    ...task, path: rel,
    prompt: task.prompt || task.brief || task.description || '',
    language: task.language || extLanguage(rel),
    targetLines: Number(task.targetLines) || 0,
    deps: Array.isArray(task.deps) ? task.deps.map(U.toPosix) : [],
    maxTokens: task.maxTokens === undefined ? undefined : Number(task.maxTokens),
    temperature: task.temperature === undefined ? undefined : Number(task.temperature),
    id: task.id || rel,
  };
}

function emptyTotals() { return { tasks: 0, done: 0, skipped: 0, failed: 0, repaired: 0, continued: 0, calls: 0, tokensIn: 0, tokensOut: 0, lines: 0, bytes: 0, taskMs: 0 }; }

/**
 * Generate files with parallel AI workers.
 * @param {string} root workspace directory
 * @param {Array<{path:string, prompt:string, contract?:string, language?:string, targetLines?:number, deps?:string[], maxTokens?:number}>} tasks
 * @param {object} [opts] { client?, concurrency?, maxChunkLines?, maxRepair?, maxContinuations?, resume?, verify?, stateFile?, baseContext?, onEvent?, signal?, maxOutputTokens?, temperature?, clientOptions? }
 */
async function generateFiles(root, tasks, opts = {}) {
  const t0 = Date.now();
  root = path.resolve(root);
  const list = (tasks || []).map(normalizeTask);
  if (!list.length) return { ok: true, total: 0, message: 'no tasks' };
  const client = opts.client || LLM.createClient({ ...(opts.clientOptions || {}), maxOutputTokens: opts.maxOutputTokens || LLM.DEFAULT_MAX_OUTPUT_TOKENS, timeoutMs: opts.timeoutMs || 180000 });
  let concurrency = 4; // resolved below: explicit value, auto-tune recommendation, or default 4
  const maxChunkLines = U.clampInt(opts.maxChunkLines, 50, 10000, 2000);
  const maxRepair = U.clampInt(opts.maxRepair === undefined ? 2 : opts.maxRepair, 0, 6, 2);
  const maxContinuations = U.clampInt(opts.maxContinuations === undefined ? 8 : opts.maxContinuations, 0, 40, 8);
  const doVerify = opts.verify !== false;
  const resume = opts.resume !== false;
  const onEvent = opts.onEvent || (() => {});
  const emit = (evt) => { try { onEvent({ ...evt, ts: U.nowIso() }); } catch { /* listeners never break generation */ } };
  // AUTO-TUNE: unless a worker count was given explicitly (or autoTune:false), probe the provider for a
  // few seconds and let the measured tok/s + concurrency scaling decide how many parallel workers to run.
  let tune = null;
  const autoRequested = opts.concurrency === undefined || opts.concurrency === null || opts.concurrency === 'auto';
  if (autoRequested && opts.autoTune !== false) {
    tune = await TA.probeAndTune(client, { root, maxWorkers: opts.maxWorkers === undefined ? 16 : opts.maxWorkers, force: !!opts.forceProbe, signal: opts.signal, sampleTokens: opts.probeTokens, onEvent: opts.onEvent });
    if (tune && tune.ok) {
      concurrency = U.clampInt(tune.recommendedWorkers, 1, 64, 4);
      emit({ type: 'tune', recommendedWorkers: concurrency, singleTokPerSec: tune.single.tokPerSec, estLinesPerSec: tune.estLinesPerSec, estParallelSpeedup: tune.estParallelSpeedup, rateLimited: !!tune.rateLimited, cached: !!tune.cached, probeMs: tune.probeMs });
    } else {
      concurrency = 1; // probe failed: run safely single-threaded; the real call will surface the provider error
      emit({ type: 'tune', error: tune && tune.error ? tune.error : 'probe failed', recommendedWorkers: 1 });
    }
  } else if (autoRequested) {
    concurrency = 4;
  } else {
    concurrency = U.clampInt(opts.concurrency, 1, 64, 4);
  }
  const gs = loadGenState(root, opts.stateFile);
  const wstate = opts.state || ST.open(root, { project: { name: opts.projectName || undefined } });
  const totals = emptyTotals();
  const results = new Array(list.length);
  const maxTokensCap = client.config.maxOutputTokens || LLM.DEFAULT_MAX_OUTPUT_TOKENS;
  let next = 0; let aborted = false;

  async function runTask(task) {
    const key = taskKey(task);
    const prev = resume ? gs.data.tasks[key] : null;
    if (prev && prev.status === 'done' && prev.hash && U.exists(U.safeJoin(root, key)) && U.fileHash(U.safeJoin(root, key)) === prev.hash) {
      return { path: key, status: 'skipped', lines: prev.lines, ms: 0 };
    }
    const started = Date.now();
    const rec = { path: key, status: 'running', attempts: 0, repairs: 0, continuations: 0, calls: 0, tokensIn: 0, tokensOut: 0, ms: 0, lines: 0, bytes: 0, hash: null, model: null, error: null, startedAt: U.nowIso(), updatedAt: U.nowIso() };
    gs.data.tasks[key] = { ...(prev || {}), ...rec, previousRuns: prev && prev.status ? (prev.previousRuns || 0) + (prev.status === 'done' ? 0 : 1) : 0 };
    saveGenState(gs);
    emit({ type: 'start', path: key, targetLines: task.targetLines || null });
    let repair = null; let attempts = 0; let continuations = 0; let repairs = 0; let calls = 0; let tokensIn = 0; let tokensOut = 0; let lastModel = null;
    let content = ''; let failure = null;
    try {
      for (;;) {
        attempts++;
        if (opts.signal && opts.signal.aborted) { const e = new Error('aborted'); e.kind = 'aborted'; throw e; }
        const msgs = [
          { role: 'system', content: opts.systemPrompt || SYSTEM_PROMPT },
          { role: 'user', content: buildTaskPrompt(task, opts, repair) },
        ];
        const maxTokens = U.clampInt(task.maxTokens || tokensForLines(task.targetLines, maxTokensCap), 128, maxTokensCap, 4000);
        const res = await client.chat({ messages: msgs, maxTokens, temperature: task.temperature === undefined ? undefined : task.temperature, signal: opts.signal });
        calls++; tokensIn += res.usage.promptTokens; tokensOut += res.usage.completionTokens; lastModel = res.model;
        const picked = pickFileFromReply(res.text, task.path);
        content = picked.content || '';
        let finish = res.finishReason;
        let guard = 0;
        // A reply is CUT OFF when the provider stopped on the length limit or the code fence is still open.
        // (A complete fenced block with a syntax error inside is NOT cut off — that goes to the repair loop.)
        const cutOff = (text, fin) => fin === 'length' || ((String(text).match(/```/g) || []).length % 2 === 1);
        // continuation loop for cut-off answers (large files): ask the model to continue where it stopped
        while (continuations < maxContinuations && guard++ < maxContinuations + 1 && cutOff(content, finish)) {
          continuations++;
          emit({ type: 'continue', path: key, continuation: continuations, linesSoFar: U.countLines(content) });
          const contMsgs = [...msgs, { role: 'assistant', content: res.text }, { role: 'user', content: EX.continuePrompt(content, { path: task.path }) }];
          const cont = await client.chat({ messages: contMsgs, maxTokens, temperature: task.temperature === undefined ? undefined : task.temperature, signal: opts.signal });
          calls++; tokensIn += cont.usage.promptTokens; tokensOut += cont.usage.completionTokens; lastModel = cont.model;
          const before = content;
          content = joinContinuation(content, cont.text);
          finish = cont.finishReason;
          if (content === before) break; // model returned nothing new
          if (!cutOff(content, finish)) break;
        }
        if (!content.trim()) { failure = { kind: 'empty', error: 'model returned no code' }; throw Object.assign(new Error('model returned no code'), { soft: true }); }
        // crash-safe write
        const wr = WR.writeChunked(root, task.path, content, { state: wstate, maxChunkLines });
        if (!wr.ok) { failure = { kind: 'write', error: wr.error || 'write failed' }; throw Object.assign(new Error(wr.error || 'write failed'), { soft: true }); }
        // verify
        if (doVerify) {
          const v = verifyWritten(root, task.path, content, task.language);
          if (!v.ok) {
            if (repairs < maxRepair) {
              repairs++;
              emit({ type: 'repair', path: key, round: repairs, error: v.error });
              repair = { round: repairs, error: v.error, previous: content };
              continue;
            }
            failure = { kind: 'verify', error: 'verification failed after repairs: ' + v.error };
            throw Object.assign(new Error(failure.error), { soft: true });
          }
        }
        // done
        const lines = U.countLines(content);
        const hash = U.sha256(content);
        Object.assign(rec, { status: 'done', attempts, repairs, continuations, calls, tokensIn, tokensOut, ms: Date.now() - started, lines, bytes: U.byteLength(content), hash, model: lastModel, error: null, finishedAt: U.nowIso(), updatedAt: U.nowIso() });
        gs.data.tasks[key] = rec; saveGenState(gs);
        emit({ type: 'done', path: key, lines, ms: rec.ms, calls, repairs, continuations, model: lastModel });
        return { path: key, status: 'done', lines, bytes: rec.bytes, ms: rec.ms, calls, repairs, continuations, tokensIn, tokensOut, model: lastModel, hash };
      }
    } catch (e) {
      const abortedNow = e && (e.kind === 'aborted' || (opts.signal && opts.signal.aborted));
      const status = abortedNow ? 'pending' : (failure && failure.kind === 'write' ? 'failed' : 'failed');
      Object.assign(rec, { status, attempts, repairs, continuations, calls, tokensIn, tokensOut, ms: Date.now() - started, lines: U.countLines(content), model: lastModel, error: failure ? failure.error : (e && e.message ? e.message : String(e)), finishedAt: U.nowIso(), updatedAt: U.nowIso() });
      gs.data.tasks[key] = rec; saveGenState(gs);
      emit({ type: status === 'pending' ? 'aborted' : 'fail', path: key, error: rec.error });
      return { path: key, status, error: rec.error, ms: rec.ms, calls, repairs, continuations, aborted: !!abortedNow };
    }
  }

  const worker = async () => {
    for (;;) {
      if (aborted) return;
      const i = next++;
      if (i >= list.length) return;
      const r = await runTask(list[i]);
      results[i] = r;
      totals.tasks++;
      if (r.status === 'done') { totals.done++; totals.lines += r.lines || 0; totals.bytes += r.bytes || 0; }
      else if (r.status === 'skipped') { totals.skipped++; totals.lines += r.lines || 0; }
      else if (r.status === 'pending' && r.aborted) { aborted = true; }
      else totals.failed++;
      totals.repaired += r.repairs || 0; totals.continued += r.continuations || 0;
      totals.calls += r.calls || 0; totals.tokensIn += r.tokensIn || 0; totals.tokensOut += r.tokensOut || 0; totals.taskMs += r.ms || 0;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, list.length)) }, worker));

  const wallMs = Date.now() - t0;
  const done = results.filter((r) => r && r.status === 'done');
  const skipped = results.filter((r) => r && r.status === 'skipped');
  const failed = results.filter((r) => r && r.status === 'failed');
  const pending = results.filter((r) => r && r.status === 'pending');
  const sumTaskMs = results.reduce((n, r) => n + (r && r.ms ? r.ms : 0), 0);
  const summary = {
    ok: failed.length === 0 && pending.length === 0,
    aborted: pending.length > 0 || (opts.signal && opts.signal.aborted) || false,
    total: list.length, done: done.length, skipped: skipped.length, failed: failed.length, pending: pending.length,
    lines: totals.lines, bytes: totals.bytes, repaired: totals.repaired, continued: totals.continued,
    calls: totals.calls, tokensIn: totals.tokensIn, tokensOut: totals.tokensOut,
    workers: Math.min(concurrency, Math.max(1, list.length)), wallMs, sumTaskMs,
    effectiveParallelism: Number((sumTaskMs / Math.max(1, wallMs)).toFixed(2)),
    linesPerSec: Number((totals.lines / Math.max(0.001, wallMs / 1000)).toFixed(1)),
    failedTasks: failed.concat(pending).map((r) => ({ path: r.path, error: r.error || null })),
    tasks: results.filter(Boolean),
    tune: tune ? {
      ok: !!tune.ok, recommendedWorkers: tune.ok ? tune.recommendedWorkers : 1,
      singleTokPerSec: tune.ok ? tune.single.tokPerSec : null, estLinesPerSec: tune.ok ? tune.estLinesPerSec : null,
      estParallelSpeedup: tune.ok ? tune.estParallelSpeedup : null, rateLimited: !!tune.rateLimited,
      levels: tune.ok ? tune.levels.map((l) => ({ concurrency: l.concurrency, ok: l.ok, failed: l.failed, tokPerSec: l.tokPerSec })) : [],
      probeMs: tune.probeMs || 0, cached: !!tune.cached, error: tune.error || null,
    } : null,
    client: { stats: client.stats, model: client.config.model, models: client.models, provider: client.config.provider },
  };
  gs.data.runs = (gs.data.runs || []).slice(-19).concat([{ startedAt: new Date(t0).toISOString(), finishedAt: U.nowIso(), wallMs, total: summary.total, done: summary.done, skipped: summary.skipped, failed: summary.failed, lines: summary.lines, calls: summary.calls, tokensOut: summary.tokensOut, effectiveParallelism: summary.effectiveParallelism }]);
  saveGenState(gs);
  return summary;
}

module.exports = { STATE_FILE, SYSTEM_PROMPT, extLanguage, fenceLang, tokensForLines, buildTaskPrompt, joinContinuation, lightBalanceOk, verifyWritten, loadGenState, saveGenState, statePath, generateFiles };
