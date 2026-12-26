'use strict';
/**
 * codeforge/state.cjs — project workspace state: task graph, file ledger, write journal, file locks.
 *
 * Everything persists to `<root>/.forge/state.json` with atomic writes, so a crashed or interrupted
 * run resumes exactly where it stopped (tasks, partial chunked writes, locked files, proof results).
 */
const path = require('path');
const fs = require('fs');
const U = require('./util.cjs');

const STATE_VERSION = 1;

function emptyState(root, project = {}) {
  return {
    version: STATE_VERSION, root: path.resolve(root), project: { name: project.name || path.basename(path.resolve(root)), kind: project.kind || 'unknown', spec: project.spec || '' },
    createdAt: U.nowIso(), updatedAt: U.nowIso(),
    config: { maxChunkLines: 500, concurrency: 4, retries: 2, timeoutMs: 120000, verifyAfterWrite: true },
    tasks: {}, files: {}, journal: [], locks: {}, writes: {}, stats: { tasksAdded: 0, tasksDone: 0, tasksFailed: 0, chunksWritten: 0, linesWritten: 0, bytesWritten: 0 },
  };
}

class ForgeState {
  constructor(root, opts = {}) {
    this.root = path.resolve(root);
    this.dir = path.join(this.root, '.forge');
    this.file = path.join(this.dir, 'state.json');
    this.state = this._load(opts);
  }

  _load(opts) {
    const existing = U.readJson(this.file, null);
    if (existing && existing.version === STATE_VERSION) return existing;
    return emptyState(this.root, opts.project || {});
  }

  save() {
    this.state.updatedAt = U.nowIso();
    U.ensureDir(this.dir);
    U.writeJson(this.file, this.state);
    return this;
  }

  /* ------------------------------------------------------------ config */
  config(patch) {
    if (patch && typeof patch === 'object') { this.state.config = { ...this.state.config, ...patch }; this.save(); }
    return { ...this.state.config };
  }

  /* ------------------------------------------------------------ journal */
  log(type, data = {}) {
    const entry = { ts: U.nowIso(), type, ...data };
    this.state.journal.push(entry);
    if (this.state.journal.length > 2000) this.state.journal = this.state.journal.slice(-1500);
    return entry;
  }

  /* ------------------------------------------------------------ tasks */
  addTask(task) {
    if (!task || !task.id) throw new Error('task needs an id');
    if (this.state.tasks[task.id]) throw new Error(`task already exists: ${task.id}`);
    this.state.tasks[task.id] = {
      id: task.id, title: task.title || task.id, description: task.description || '', kind: task.kind || 'file',
      status: 'pending', owner: task.owner || null, dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn : [],
      files: Array.isArray(task.files) ? task.files : [], estimateLines: Number(task.estimateLines) || 0,
      meta: task.meta || {}, attempts: 0, result: null, proof: null, error: null, createdAt: U.nowIso(), startedAt: null, finishedAt: null,
    };
    this.state.stats.tasksAdded++;
    this.log('task:add', { id: task.id });
    this.save();
    return this.state.tasks[task.id];
  }

  getTask(id) { return this.state.tasks[id] || null; }

  updateTask(id, patch = {}) {
    const t = this.state.tasks[id];
    if (!t) throw new Error(`unknown task: ${id}`);
    Object.assign(t, patch, { updatedAt: U.nowIso() });
    if (patch.status === 'running' && !t.startedAt) t.startedAt = U.nowIso();
    if (patch.status === 'done') { t.finishedAt = U.nowIso(); this.state.stats.tasksDone++; }
    if (patch.status === 'failed') { t.finishedAt = U.nowIso(); this.state.stats.tasksFailed++; }
    this.log('task:update', { id, status: t.status });
    this.save();
    return t;
  }

  /** Tasks whose dependencies are all done and that are not yet done, in insertion order (deterministic). */
  readyTasks() {
    const tasks = Object.values(this.state.tasks);
    return tasks.filter((t) => (t.status === 'pending' || t.status === 'failed') && t.dependsOn.every((d) => this.state.tasks[d] && this.state.tasks[d].status === 'done'));
  }

  /** Topological order of all tasks; throws on cycles / missing deps. */
  topoOrder() {
    const tasks = this.state.tasks; const order = []; const temp = new Set(); const perm = new Set();
    const visit = (id, stack) => {
      if (perm.has(id)) return;
      if (temp.has(id)) throw new Error(`dependency cycle: ${[...stack, id].join(' → ')}`);
      const t = tasks[id]; if (!t) throw new Error(`unknown dependency: ${id}`);
      temp.add(id);
      for (const d of t.dependsOn) visit(d, [...stack, id]);
      temp.delete(id); perm.add(id); order.push(id);
    };
    for (const id of Object.keys(tasks)) visit(id, []);
    return order;
  }

  taskSummary() {
    const tasks = Object.values(this.state.tasks);
    const byStatus = { pending: 0, running: 0, done: 0, failed: 0, blocked: 0 };
    for (const t of tasks) byStatus[t.status] = (byStatus[t.status] || 0) + 1;
    return { total: tasks.length, byStatus, donePct: tasks.length ? Math.round((byStatus.done / tasks.length) * 100) : 0 };
  }

  /* ------------------------------------------------------------ file ledger */
  recordFile(rel, info = {}) {
    const key = U.toPosix(rel);
    const abs = U.safeJoin(this.root, key);
    const content = U.readText(abs, null);
    const entry = {
      path: key, hash: content === null ? null : U.sha256(U.normalizeEol(content)), lines: content === null ? 0 : U.countLines(content), bytes: content === null ? 0 : U.byteLength(content),
      taskId: info.taskId || null, chunks: info.chunks || 1, writtenAt: U.nowIso(), verified: info.verified !== false,
    };
    this.state.files[key] = entry;
    this.log('file:record', { path: key, lines: entry.lines });
    this.save();
    return entry;
  }

  fileChangedExternally(rel, expectedHash) {
    const abs = U.safeJoin(this.root, rel);
    const cur = U.fileHash(abs);
    return expectedHash !== undefined && expectedHash !== null && cur !== expectedHash;
  }

  /* ------------------------------------------------------------ locks */
  lock(resource, owner) {
    const held = this.state.locks[resource];
    if (held && held !== owner) return { ok: false, heldBy: held };
    this.state.locks[resource] = owner;
    this.save();
    return { ok: true };
  }

  unlock(resource, owner) {
    if (this.state.locks[resource] === owner || !owner) { delete this.state.locks[resource]; this.save(); return true; }
    return false;
  }

  unlockAllFor(owner) {
    let n = 0;
    for (const [res, o] of Object.entries(this.state.locks)) if (o === owner) { delete this.state.locks[res]; n++; }
    if (n) this.save();
    return n;
  }

  /* ------------------------------------------------------------ partial writes registry */
  setWrite(sessionId, info) { this.state.writes[sessionId] = { ...(this.state.writes[sessionId] || {}), ...info, updatedAt: U.nowIso() }; this.save(); return this.state.writes[sessionId]; }
  getWrite(sessionId) { return this.state.writes[sessionId] || null; }
  clearWrite(sessionId) { if (this.state.writes[sessionId]) { delete this.state.writes[sessionId]; this.save(); } }

  addStats(patch) { for (const [k, v] of Object.entries(patch || {})) this.state.stats[k] = (this.state.stats[k] || 0) + Number(v || 0); this.save(); }

  snapshot() {
    return { root: this.root, project: this.state.project, config: this.state.config, tasks: this.taskSummary(), files: Object.keys(this.state.files).length, locks: this.state.locks, pendingWrites: Object.keys(this.state.writes).length, stats: this.state.stats, updatedAt: this.state.updatedAt };
  }
}

/** Open (or create) the state for a workspace root. */
function open(root, opts) { return new ForgeState(root, opts); }

/** Find a `.forge` directory walking upward from `start`; null if not found. */
function findRoot(start) {
  let dir = path.resolve(start);
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(path.join(dir, '.forge')) || fs.existsSync(path.join(dir, 'package.json')) || fs.existsSync(path.join(dir, 'pyproject.toml')) || fs.existsSync(path.join(dir, 'go.mod'))) return dir;
    const up = path.dirname(dir); if (up === dir) break; dir = up;
  }
  return path.resolve(start);
}

module.exports = { STATE_VERSION, ForgeState, open, findRoot, emptyState };
