'use strict';
/**
 * codeforge/scheduler.cjs — dependency-aware parallel job runner.
 *
 * - runs up to `concurrency` jobs at once; a job starts only when all its dependencies are done
 * - per-job file locks (through state.locks) so two workers never own the same file
 * - per-job timeout + retries with an `attempt` number so the handler can switch approach
 * - events for progress (start / done / retry / fail) + summary ledger
 * - command pool for running independent shell checks in parallel
 */
const { spawn } = require('child_process');
const U = require('./util.cjs');

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms${label ? ' (' + label + ')' : ''}`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Run DAG jobs in parallel.
 * @param {Array<{id:string, deps?:string[], files?:string[], title?:string}>} jobs
 * @param {(job:object, ctx:{attempt:number, signal:AbortSignal, log:Function}) => Promise<any>} handler
 */
async function runQueue(jobs, handler, opts = {}) {
  const concurrency = U.clampInt(opts.concurrency, 1, 64, 4);
  const retries = U.clampInt(opts.retries, 0, 6, 2);
  const timeoutMs = U.clampInt(opts.timeoutMs, 1000, 3600000, 120000);
  const state = opts.state || null;
  const onEvent = opts.onEvent || (() => {});
  const owner = opts.owner || 'scheduler';
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const status = new Map(jobs.map((j) => [j.id, 'pending'])); // pending | running | done | failed | blocked
  const results = new Map(); const errors = new Map(); const attempts = new Map();
  const started = Date.now();
  let running = 0; let doneCount = 0; const total = jobs.length;
  const failedSet = new Set();

  return new Promise((resolve) => {
    let finished = false;
    const finishIfDone = () => {
      if (finished) return;
      if (doneCount >= total || (running === 0 && [...status.values()].every((s) => ['done', 'failed', 'blocked'].includes(s)))) {
        finished = true;
        const summary = { total, done: [...status.values()].filter((s) => s === 'done').length, failed: [...status.values()].filter((s) => s === 'failed').length, blocked: [...status.values()].filter((s) => s === 'blocked').length, ms: Date.now() - started, concurrency };
        if (opts.onDone) opts.onDone(summary);
        resolve({ ok: summary.failed === 0 && summary.blocked === 0, summary, results: Object.fromEntries(results), errors: Object.fromEntries(errors), status: Object.fromEntries(status) });
      }
    };

    const depsReady = (job) => (job.deps || []).every((d) => status.get(d) === 'done');
    const depsBlocked = (job) => (job.deps || []).some((d) => status.get(d) === 'failed' || status.get(d) === 'blocked' || !byId.has(d));

    const lockFiles = (job) => {
      if (!state || !job.files || !job.files.length) return true;
      const acquired = [];
      for (const f of job.files) {
        const r = state.lock('file:' + U.toPosix(f), owner + ':' + job.id);
        if (!r.ok) { for (const prev of acquired) state.unlock('file:' + prev, owner + ':' + job.id); return false; }
        acquired.push(f);
      }
      return true;
    };
    const unlockFiles = (job) => { if (state && job.files) for (const f of job.files) state.unlock('file:' + U.toPosix(f), owner + ':' + job.id); };

    const startJob = (job) => {
      status.set(job.id, 'running'); running++; attempts.set(job.id, 0);
      const ctx = { attempt: 0, log: () => {}, owner };
      const attempt = () => {
        ctx.attempt = attempts.get(job.id) + 1; attempts.set(job.id, ctx.attempt);
        onEvent({ type: 'start', id: job.id, attempt: ctx.attempt });
        Promise.resolve().then(() => withTimeout(Promise.resolve().then(() => handler(job, ctx)), timeoutMs, job.id)).then((res) => {
          status.set(job.id, 'done'); results.set(job.id, res); running--; doneCount++;
          unlockFiles(job);
          onEvent({ type: 'done', id: job.id, ms: Date.now() - started });
          pump(); finishIfDone();
        }).catch((err) => {
          errors.set(job.id, { attempt: ctx.attempt, message: String(err && err.message ? err.message : err).slice(0, 500) });
          if (ctx.attempt <= retries) {
            onEvent({ type: 'retry', id: job.id, attempt: ctx.attempt, error: errors.get(job.id).message });
            setTimeout(attempt, Math.min(2000, 60 * Math.pow(2, ctx.attempt)));
          } else {
            status.set(job.id, 'failed'); running--; doneCount++; failedSet.add(job.id);
            unlockFiles(job);
            onEvent({ type: 'fail', id: job.id, error: errors.get(job.id).message });
            // block dependents transitively
            for (const j of jobs) if ((j.deps || []).some((d) => failedSet.has(d)) && status.get(j.id) === 'pending') status.set(j.id, 'blocked');
            pump(); finishIfDone();
          }
        });
      };
      attempt();
    };

    const pump = () => {
      if (finished) return;
      for (const job of jobs) {
        if (running >= concurrency) break;
        if (status.get(job.id) !== 'pending') continue;
        if (depsBlocked(job)) { status.set(job.id, 'blocked'); onEvent({ type: 'blocked', id: job.id }); continue; }
        if (!depsReady(job)) continue;
        if (!lockFiles(job)) continue; // another worker owns a file; try next pump
        startJob(job);
      }
      finishIfDone();
    };
    pump();
    // safety timeout for the whole queue
    const hard = setTimeout(() => {
      if (finished) return;
      for (const j of jobs) if (status.get(j.id) === 'pending') status.set(j.id, 'blocked');
      finishIfDone();
    }, U.clampInt(opts.maxTotalMs, 1000, 7200000, Math.max(timeoutMs * (retries + 1) * Math.ceil(jobs.length / concurrency), 60000)));
    hard.unref();
  });
}

/** Run shell commands in parallel (bounded); returns results in input order. */
async function spawnPool(commands, opts = {}) {
  const concurrency = U.clampInt(opts.concurrency, 1, 32, 4);
  const timeoutMs = U.clampInt(opts.timeoutMs, 1000, 3600000, 120000);
  const cwd = opts.cwd || process.cwd();
  const list = (commands || []).map((c) => (typeof c === 'string' ? { name: c, cmd: c } : c));
  const results = new Array(list.length);
  let next = 0;
  const runOne = (item) => new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(item.cmd, { cwd, shell: true, windowsHide: true });
    let out = ''; let err = '';
    let killed = false;
    const timer = setTimeout(() => { killed = true; try { child.kill(); } catch { /* ignore */ } }, item.timeoutMs || timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ name: item.name, cmd: item.cmd, ok: false, code: -1, ms: Date.now() - t0, stdout: out, stderr: err + e.message, timedOut: killed }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ name: item.name, cmd: item.cmd, ok: code === 0 && !killed, code: code === null ? -1 : code, ms: Date.now() - t0, stdout: out, stderr: err, timedOut: killed }); });
  });
  async function worker() { for (;;) { const i = next++; if (i >= list.length) return; results[i] = await runOne(list[i]); if (opts.onResult) opts.onResult(results[i]); } }
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, list.length)) }, worker));
  const passed = results.filter((r) => r.ok).length;
  return { ok: passed === list.length, passed, failed: list.length - passed, total: list.length, results };
}

/** Build jobs from a codeforge plan (tasks → DAG jobs). */
function jobsFromPlan(plan) {
  return plan.tasks.map((t) => ({ id: t.id, title: t.title, deps: t.dependsOn || [], files: t.files || [], kind: t.kind, task: t }));
}

module.exports = { runQueue, spawnPool, jobsFromPlan, withTimeout };
