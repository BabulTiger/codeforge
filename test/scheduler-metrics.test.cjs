'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const SC = require(path.join(__dirname, '..', 'src', 'scheduler.cjs'));
const MT = require(path.join(__dirname, '..', 'src', 'metrics.cjs'));
const ST = require(path.join(__dirname, '..', 'src', 'state.cjs'));
const PL = require(path.join(__dirname, '..', 'src', 'planner.cjs'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmp(t, prefix = 'cf-sm-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/* ================================================================== scheduler */
test('runQueue runs independent jobs in parallel up to the concurrency limit', async () => {
  const jobs = Array.from({ length: 6 }, (_, i) => ({ id: `j${i}` }));
  let running = 0; let maxRunning = 0;
  const t0 = Date.now();
  const res = await SC.runQueue(jobs, async (job) => {
    running++; maxRunning = Math.max(maxRunning, running);
    await sleep(60);
    running--;
    return { id: job.id };
  }, { concurrency: 2 });
  const elapsed = Date.now() - t0;
  assert.equal(res.ok, true);
  assert.equal(res.summary.total, 6);
  assert.equal(res.summary.done, 6);
  assert.equal(res.summary.failed, 0);
  assert.equal(res.summary.blocked, 0);
  assert.equal(maxRunning, 2, 'never more than 2 jobs at once');
  assert.equal(res.results.j5.id, 'j5');
  assert.ok(elapsed < 2500, `parallel run took ${elapsed}ms`);
});

test('runQueue respects dependency order and passes attempt numbers', async () => {
  const order = [];
  const jobs = [
    { id: 'c', deps: ['b'] },
    { id: 'a' },
    { id: 'b', deps: ['a'] },
  ];
  const res = await SC.runQueue(jobs, async (job) => { order.push(job.id); return job.id; }, { concurrency: 4 });
  assert.equal(res.ok, true);
  assert.deepEqual(order, ['a', 'b', 'c']);
  assert.deepEqual(res.status, { c: 'done', a: 'done', b: 'done' });
});

test('runQueue retries a failing job with an incremented attempt and succeeds', async () => {
  const attemptsSeen = [];
  const events = [];
  const jobs = [{ id: 'flaky' }, { id: 'other' }];
  const res = await SC.runQueue(jobs, async (job, ctx) => {
    if (job.id === 'flaky') {
      attemptsSeen.push(ctx.attempt);
      if (ctx.attempt < 2) throw new Error('transient');
    }
    return { ok: job.id, attempt: ctx.attempt };
  }, { concurrency: 2, retries: 1, onEvent: (e) => events.push(e) });
  assert.equal(res.ok, true);
  assert.deepEqual(attemptsSeen, [1, 2]);
  assert.equal(res.results.flaky.attempt, 2);
  assert.ok(events.some((e) => e.type === 'retry' && e.id === 'flaky' && e.attempt === 1));
  assert.ok(events.some((e) => e.type === 'done' && e.id === 'flaky'));
});

test('runQueue fails a job after retries and blocks direct + transitive dependents', async () => {
  const jobs = [
    { id: 'root' },
    { id: 'bad', deps: ['root'] },
    { id: 'child', deps: ['bad'] },
    { id: 'grandchild', deps: ['child'] },
    { id: 'independent' },
  ];
  const ran = [];
  const res = await SC.runQueue(jobs, async (job) => {
    ran.push(job.id);
    if (job.id === 'bad') throw new Error('boom');
    return job.id;
  }, { concurrency: 2, retries: 0 });
  assert.equal(res.ok, false);
  assert.equal(res.summary.failed, 1);
  assert.equal(res.summary.blocked, 2);
  assert.equal(res.summary.done, 2);
  assert.equal(res.status.bad, 'failed');
  assert.equal(res.status.child, 'blocked');
  assert.equal(res.status.grandchild, 'blocked');
  assert.equal(res.status.independent, 'done');
  assert.ok(!ran.includes('child') && !ran.includes('grandchild'));
  assert.match(res.errors.bad.message, /boom/);
  assert.equal(res.results.independent, 'independent');
});

test('runQueue locks files so two jobs never write the same file at once', async (t) => {
  const root = tmp(t);
  const st = ST.open(root);
  const jobs = [
    { id: 'w1', files: ['src/shared.js'] },
    { id: 'w2', files: ['src/shared.js'] },
    { id: 'w3', files: ['src/other.js'] },
  ];
  let activeShared = 0; let maxShared = 0; let activeOther = 0; let overlapWithShared = false;
  await SC.runQueue(jobs, async (job) => {
    if (job.files[0] === 'src/shared.js') { activeShared++; maxShared = Math.max(maxShared, activeShared); if (activeOther > 0) overlapWithShared = true; await sleep(80); activeShared--; }
    else { activeOther++; await sleep(40); activeOther--; }
    return job.id;
  }, { concurrency: 3, state: st });
  assert.equal(maxShared, 1, 'shared file is never written by two jobs at once');
  assert.equal(overlapWithShared, false, 'the other file still runs while shared lock is held');
  assert.deepEqual(st.state.locks, {}, 'all locks released after completion');
});

test('runQueue enforces the per-job timeout and counts it as a failure', async () => {
  const res = await SC.runQueue([{ id: 'hang' }], () => new Promise(() => {}), { concurrency: 1, retries: 0, timeoutMs: 1000 });
  assert.equal(res.ok, false);
  assert.equal(res.status.hang, 'failed');
  assert.match(res.errors.hang.message, /timeout after 1000ms \(hang\)/);
});

test('withTimeout resolves fast promises and rejects slow ones', async () => {
  assert.equal(await SC.withTimeout(Promise.resolve('done'), 500), 'done');
  await assert.rejects(() => SC.withTimeout(sleep(300).then(() => 'late'), 50, 't'), /timeout after 50ms \(t\)/);
});

test('spawnPool runs commands in parallel, keeps input order and captures failures', async (t) => {
  const root = tmp(t);
  const t0 = Date.now();
  const res = await SC.spawnPool([
    { name: 'one', cmd: 'node -e "setTimeout(()=>console.log(1), 150)"' },
    { name: 'two', cmd: 'node -e "console.log(2)"' },
    { name: 'fail', cmd: 'node -e "process.exit(5)"' },
  ], { cwd: root, concurrency: 3 });
  const elapsed = Date.now() - t0;
  assert.equal(res.ok, false);
  assert.equal(res.passed, 2);
  assert.equal(res.failed, 1);
  assert.equal(res.total, 3);
  assert.deepEqual(res.results.map((r) => r.name), ['one', 'two', 'fail']);
  assert.equal(res.results[0].stdout.trim(), '1');
  assert.equal(res.results[1].stdout.trim(), '2');
  assert.equal(res.results[2].code, 5);
  assert.ok(elapsed < 5000, `pool took ${elapsed}ms`);
  const timeout = await SC.spawnPool([{ name: 'slow', cmd: 'node -e "setTimeout(()=>{}, 4000)"', timeoutMs: 300 }], { cwd: root });
  assert.equal(timeout.ok, false);
  assert.equal(timeout.results[0].timedOut, true);
  assert.equal((await SC.spawnPool([], {})).ok, true);
});

test('jobsFromPlan converts plan tasks into DAG jobs with deps and files', () => {
  const plan = PL.buildPlan('name: jobs\nstack: express rest api\n- entity: Task: title:string');
  const jobs = SC.jobsFromPlan(plan);
  assert.equal(jobs.length, plan.tasks.length);
  const routes = jobs.find((j) => j.id === 'entity-task-routes');
  assert.deepEqual(routes.deps, ['entity-task-model']);
  assert.deepEqual(routes.files, ['src/routes/task.js']);
  assert.equal(routes.kind, 'file');
  assert.equal(routes.title, 'Task routes');
  const plan2 = PL.buildPlan('name: jobs\nstack: express rest api\n- entity: Task: title:string');
  assert.deepEqual(SC.jobsFromPlan(plan2).map((j) => j.id), jobs.map((j) => j.id));
});

/* ================================================================== metrics */
test('metrics: formatDuration and estimateTokens', () => {
  assert.equal(MT.formatDuration(0), '0 ms');
  assert.equal(MT.formatDuration(500), '500 ms');
  assert.equal(MT.formatDuration(1500), '1.5 s');
  assert.equal(MT.formatDuration(60000), '1m 0s');
  assert.equal(MT.formatDuration(1375000), '22m 55s');
  assert.equal(MT.formatDuration(7200000), '2.00 h');
  assert.equal(MT.formatDuration('bad'), '0 ms');
  assert.equal(MT.estimateTokens('abcdefgh'), 2);
  assert.equal(MT.estimateTokens(''), 0);
  assert.equal(MT.estimateTokens(null), 0);
});

test('metrics: throughput computes per-second, per-minute and per-worker rates', () => {
  const th = MT.throughput({ lines: 1000, chunks: 2, ms: 2000, workers: 2 });
  assert.equal(th.linesPerSec, 500);
  assert.equal(th.linesPerMin, 30000);
  assert.equal(th.chunksPerMin, 60);
  assert.equal(th.perWorkerLinesPerSec, 250);
  const zero = MT.throughput({ lines: 0, chunks: 0, ms: 0, workers: 0 });
  assert.equal(zero.linesPerSec, 0);
  assert.equal(zero.perWorkerLinesPerSec, 0);
});

test('metrics: projectBulkWrite math for 100k lines across waves', () => {
  const p = MT.projectBulkWrite({ totalLines: 100000, maxLines: 500, concurrency: 8, secondsPerChunk: 45 });
  assert.equal(p.chunks, 200);
  assert.equal(p.workers, 8);
  assert.equal(p.waves, 25);
  assert.equal(p.wallSeconds, 1375);
  assert.equal(p.wallHuman, '22m 55s');
  assert.equal(p.sequentialSeconds, 11000);
  assert.equal(p.speedup, 8);
  assert.equal(p.effectiveLinesPerSec, 72.7);
  assert.equal(p.tokenEstimate, 800000);
  const four = MT.projectBulkWrite({ totalLines: 100000, maxLines: 500, workers: 4, secondsPerChunk: 45 });
  assert.equal(four.waves, 50);
  assert.equal(four.wallSeconds, 2750);
  assert.equal(four.speedup, 4);
  const tiny = MT.projectBulkWrite({ totalLines: 120, maxLines: 500, concurrency: 1, secondsPerChunk: 45 });
  assert.equal(tiny.chunks, 1);
  assert.equal(tiny.waves, 1);
  assert.equal(tiny.wallSeconds, 55);
});

test('metrics: fromState reports workspace throughput and task progress', (t) => {
  const root = tmp(t);
  const st = ST.open(root, { project: { name: 'metrics' } });
  st.addTask({ id: 'a' });
  st.updateTask('a', { status: 'done' });
  st.addStats({ linesWritten: 600, chunksWritten: 2, bytesWritten: 20000 });
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'm.js'), 'export const m = 1;\n');
  st.recordFile('src/m.js');
  const m = MT.fromState(st);
  assert.equal(m.lines, 600);
  assert.equal(m.chunks, 2);
  assert.equal(m.tasks.total, 1);
  assert.equal(m.tasks.byStatus.done, 1);
  assert.equal(m.files, 1);
  assert.ok(m.linesPerSec > 0);
  assert.ok(m.elapsedMs >= 1);
  assert.match(m.elapsedHuman, /ms|s$/);
});

test('metrics: bar renders proportional blocks with clamping', () => {
  assert.equal(MT.bar(5, 10, 10), '█████░░░░░');
  assert.equal(MT.bar(0, 10, 4), '░░░░');
  assert.equal(MT.bar(20, 10, 4), '████');
  assert.equal(MT.bar(5, 0, 4), '░░░░');
  assert.equal(MT.bar(1, 3, 6), '██░░░░');
});
