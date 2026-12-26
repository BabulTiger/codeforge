'use strict';
/**
 * codeforge/registry.cjs — MCP tool catalogue (cf_* tools) and dispatch.
 * Every handler is deterministic, synchronous or async, and returns plain JSON-serialisable data.
 */
const path = require('path');
const fs = require('fs');
const U = require('./util.cjs');
const ST = require('./state.cjs');
const SP = require('./splitter.cjs');
const WR = require('./writer.cjs');
const PL = require('./planner.cjs');
const VF = require('./verifier.cjs');
const SC = require('./scheduler.cjs');
const MT = require('./metrics.cjs');
const PW = require('./parwriter.cjs');
const DG = require('./depgraph.cjs');
const CM = require('./codemetrics.cjs');
const SV = require('./semver.cjs');
const BP = require('./blueprints/index.cjs');

const VERSION = '0.2.0';
const TOOLS = [];
function tool(name, description, inputSchema, handler) { TOOLS.push({ name, description, inputSchema, handler }); }
const S = (props = {}, required = [], extra = {}) => ({ type: 'object', properties: props, required, additionalProperties: false, ...extra });
const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const num = (description, extra = {}) => ({ type: 'number', description, ...extra });
const bool = (description, extra = {}) => ({ type: 'boolean', description, ...extra });
const anyObj = (description) => ({ type: 'object', description, additionalProperties: true });

function rootOf(args) { return path.resolve(args.root || process.cwd()); }
function openState(args, project) { return ST.open(rootOf(args), { project: project || { name: args.project || undefined } }); }

/* ------------------------------------------------------------------ info / doctor */
tool('cf_info', 'codeforge server info: version, tool count, blueprints, capabilities.', S(), () => ({
  name: 'codeforge', version: VERSION, tools: TOOLS.length, blueprints: BP.listBlueprints().map((b) => b.id),
  description: 'Hyper-parallel code generation engine: spec→plan, 500-line safe chunked writes with resume, blueprint generators, dependency-aware job scheduler, verification gates and hash-chained proofs.',
  node: process.version,
}));

tool('cf_doctor', 'Check the workspace: node version, git, package managers, existing .forge state, writable root.', S({ root: str('Workspace directory (default cwd).') }), (a) => {
  const root = rootOf(a);
  const checks = [];
  checks.push({ name: 'node >= 20', ok: Number(process.versions.node.split('.')[0]) >= 20, detail: process.version });
  const git = U.runCommand('git --version', { timeoutMs: 5000 });
  checks.push({ name: 'git available', ok: git.ok, detail: git.ok ? git.stdout.trim() : 'not found' });
  checks.push({ name: 'root exists', ok: U.exists(root), detail: root });
  let writable = false; try { const probe = path.join(root, `.forge-probe-${Date.now()}`); fs.writeFileSync(probe, 'ok'); fs.unlinkSync(probe); writable = true; } catch { writable = false; }
  checks.push({ name: 'root writable', ok: writable, detail: writable ? 'yes' : 'no write permission' });
  const stateFile = path.join(root, '.forge', 'state.json');
  checks.push({ name: 'forge state', ok: true, detail: U.exists(stateFile) ? 'existing state found' : 'fresh workspace' });
  return { ok: checks.every((c) => c.ok), root: U.toPosix(root), checks };
});

/* ------------------------------------------------------------------ planning */
tool('cf_plan', 'Turn a spec (object or markdown/text) into a deterministic task plan (files, deps, phases, line estimates). Optionally save the plan and its tasks into the workspace state.', S({
  root: str('Workspace directory.'), spec: anyObj('Structured spec: {name, goal, stack, features[], entities[{name, fields[]}], files[]}.'), text: str('Free-text or markdown spec (alternative to spec).'),
  stack: str('Force a stack id (e.g. node-express-rest, ts-library, python-fastapi, react-vite, cli-tool, go-service, static-html).'), save: bool('Save tasks into .forge/state.json (default true).'), project: str('Project name override.'),
}), (a) => {
  const state = openState(a);
  const input = a.spec || a.text || { name: a.project || 'project' };
  const plan = PL.buildPlan(input, { stack: a.stack ? PL.STACKS.find((s) => s.id === a.stack) || { id: a.stack, kind: 'custom', language: 'javascript' } : undefined, name: a.project });
  const bp = BP.pickBlueprint(plan.project.stack, a.text || JSON.stringify(a.spec || ''));
  const chunks = PL.estimateChunks(plan, state.state.config.maxChunkLines);
  if (a.save !== false) {
    state.state.project = { name: plan.project.name, kind: plan.project.kind, spec: plan.project.stack, createdAt: U.nowIso() };
    for (const t of plan.tasks) if (!state.getTask(t.id)) state.addTask(t);
    state.log('plan:built', { tasks: plan.tasks.length, stack: plan.project.stack });
    state.save();
  }
  return { project: plan.project, recommendedBlueprint: bp, stats: plan.stats, phases: plan.phases, tasks: plan.tasks.map((t) => ({ id: t.id, title: t.title, kind: t.kind, path: t.path || null, phase: t.phase, dependsOn: t.dependsOn, estimateLines: t.estimateLines })), writeEstimate: { maxChunkLines: state.state.config.maxChunkLines, estimatedChunks: chunks }, projection: MT.projectBulkWrite({ totalLines: plan.stats.estimateLines, maxLines: state.state.config.maxChunkLines, concurrency: state.state.config.concurrency }) };
});

tool('cf_tasks', 'List tasks with status from the workspace state (marks blocked/running/done/failed).', S({ root: str('Workspace directory.'), status: str('Filter: pending|running|done|failed|blocked.') }), (a) => {
  const state = openState(a);
  const tasks = Object.values(state.state.tasks).filter((t) => !a.status || t.status === a.status).map((t) => ({ id: t.id, title: t.title, status: t.status, path: t.path || (t.files && t.files[0]) || null, dependsOn: t.dependsOn, attempts: t.attempts, estimateLines: t.estimateLines }));
  return { summary: state.taskSummary(), tasks };
});

tool('cf_task_next', 'Return tasks that are ready to run (dependencies done, not finished) in deterministic order.', S({ root: str('Workspace directory.'), limit: num('Max tasks to return (default 10).') }), (a) => {
  const state = openState(a);
  const ready = state.readyTasks().slice(0, U.clampInt(a.limit, 1, 100, 10)).map((t) => ({ id: t.id, title: t.title, kind: t.kind, path: t.path || null, estimateLines: t.estimateLines, files: t.files }));
  return { summary: state.taskSummary(), ready };
});

tool('cf_task_update', 'Update a task status/result/proof in the workspace state.', S({ root: str('Workspace directory.'), id: str('Task id.'), status: str('pending|running|done|failed|blocked', { enum: ['pending', 'running', 'done', 'failed', 'blocked'] }), result: str('Result summary.'), proof: str('Proof / command output reference.'), error: str('Error message when failed.') }, ['id']), (a) => {
  const state = openState(a);
  const patch = {};
  if (a.status) patch.status = a.status;
  if (a.result !== undefined) patch.result = a.result;
  if (a.proof !== undefined) patch.proof = a.proof;
  if (a.error !== undefined) patch.error = a.error;
  if (a.status === 'running') patch.attempts = (state.getTask(a.id) ? state.getTask(a.id).attempts : 0) + 1;
  const t = state.updateTask(a.id, patch);
  return { task: { id: t.id, status: t.status, attempts: t.attempts, result: t.result, proof: t.proof }, summary: state.taskSummary() };
});

tool('cf_task_brief', 'Build a self-contained worker brief for a task (owner, files, contract, chunk rule, done criteria).', S({ root: str('Workspace directory.'), id: str('Task id.'), owner: str('Worker/owner name.'), maxChunkLines: num('Chunk size limit (default 500).'), text: str('Spec text (if plan not saved)') }, ['id']), (a) => {
  const state = openState(a);
  const plan = PL.buildPlan(a.text || { name: state.state.project.name }, {});
  const task = state.getTask(a.id);
  let brief;
  if (task) {
    const planObj = { project: { name: state.state.project.name, stack: state.state.project.spec || plan.project.stack, language: plan.project.language }, tasks: Object.values(state.state.tasks), byId: state.state.tasks };
    brief = PL.taskBrief(planObj, a.id, { owner: a.owner || 'worker', maxChunkLines: a.maxChunkLines || state.state.config.maxChunkLines });
  } else brief = PL.taskBrief(plan, a.id, { owner: a.owner || 'worker', maxChunkLines: a.maxChunkLines || 500 });
  return { id: a.id, brief };
});

/* ------------------------------------------------------------------ splitter */
tool('cf_split', 'Split content into ≤maxLines chunks at safe code boundaries (bracket depth 0, defs/classes, headings, JSON keys) and verify reassembly. Pass `path` for language detection, or `language`.', S({
  content: str('Full file content.'), path: str('File path/name for language detection.'), language: str('Language override (javascript, typescript, python, go, rust, json, markdown, css, html, sql, yaml, shell).'),
  maxLines: num('Max lines per chunk (default 500).'), minLines: num('Soft minimum chunk size.'), preview: bool('Return chunk previews instead of full chunk contents (default true when total > 50KB).'),
}, ['content']), (a) => {
  const split = SP.splitIntoChunks(a.content, { file: a.path, language: a.language, maxLines: a.maxLines || 500, minLines: a.minLines });
  const big = split.totalBytes > 50000; const showFull = a.preview === false && (a.preview !== undefined ? true : !big);
  return { language: split.language, totalLines: split.totalLines, totalBytes: split.totalBytes, chunkCount: split.chunkCount, verified: split.verified, hash: split.hash, chunks: split.chunks.map((c) => ({ index: c.index, startLine: c.startLine, endLine: c.endLine, lines: c.lines, bytes: c.bytes, reason: c.reason, content: showFull ? c.content : undefined, preview: showFull ? undefined : U.truncate(c.content.split('\n').slice(0, 3).join(' / '), 120) })) };
});

/* ------------------------------------------------------------------ writer (single + chunked) */
tool('cf_write', 'Write a file safely. Single write when content fits ≤maxLines; larger content is automatically split into safe chunks and written via a resume-capable session. To continue a session, pass session + chunk (+ index/last).', S({
  root: str('Workspace directory.'), path: str('Relative file path.'), content: str('Full content, or the next chunk when continuing a session.'),
  maxLines: num('Chunk size limit for chunked mode (default 500).'), expectedLines: num('Expected total lines for chunked sessions.'), expectedHash: str('Expected sha256 of the final content (conflict guard).'),
  taskId: str('Task id to associate in the ledger.'), session: str('Continue an open chunked session id.'), index: num('Chunk index when continuing a session.'), last: bool('Mark this chunk as the final one.'), dryRun: bool('Plan only, do not write.'), force: bool('Overwrite even if expectedHash differs.'),
}, ['content']), (a) => {
  const root = rootOf(a); const state = openState(a);
  if (a.session) {
    if (!a.path && state.getWrite(a.session)) a.path = state.getWrite(a.session).rel;
    const r = WR.writeChunk(root, a.session, a.content, { state, index: a.index, last: !!a.last });
    return { ...r, resume: r.done ? null : WR.resumeInfo(root, a.session, { state }) };
  }
  if (!a.path) throw new Error('cf_write requires path (or session to continue)');
  const maxChunkLines = U.clampInt(a.maxLines, 50, 10000, state.state.config.maxChunkLines || 500);
  const split = SP.splitIntoChunks(a.content, { file: a.path, maxLines: maxChunkLines });
  if (split.chunkCount === 1 && !a.expectedLines) {
    const r = WR.writeFile(root, a.path, a.content, { state, taskId: a.taskId, expectedHash: a.expectedHash, dryRun: !!a.dryRun, force: !!a.force });
    return { ...r, chunked: false, chunks: 1 };
  }
  // chunked path: for API ergonomics, write the whole content through one session in this call
  const r = WR.writeChunked(root, a.path, a.content, { state, maxChunkLines, taskId: a.taskId, force: !!a.force, dryRun: !!a.dryRun });
  return { ...r, chunked: r.chunked !== false, chunks: Math.max(split.chunkCount, 1), splitVerified: split.verified };
});

tool('cf_write_begin', 'Start a resumable chunked write session for a large file. Returns sessionId; then call cf_write_chunk for each chunk and finalize with last=true.', S({ root: str('Workspace directory.'), path: str('Relative file path.'), expectedLines: num('Total expected lines.'), expectedHash: str('Expected sha256 of full content.'), maxChunkLines: num('Chunk limit (default 500).'), taskId: str('Task id.') }, ['path']), (a) => {
  const root = rootOf(a); const state = openState(a);
  return WR.beginWrite(root, a.path, { state, expectedLines: a.expectedLines, expectedHash: a.expectedHash, maxChunkLines: U.clampInt(a.maxChunkLines, 50, 10000, state.state.config.maxChunkLines || 500), taskId: a.taskId });
});

tool('cf_write_chunk', 'Append one chunk to an open chunked write session. Set last=true (or reach expectedLines) to verify and atomically finalize the file.', S({ root: str('Workspace directory.'), session: str('Session id from cf_write_begin.'), content: str('Chunk content.'), index: num('Chunk index (must equal nextIndex).'), last: bool('Final chunk.'), allowOversize: bool('Allow chunk larger than session limit.') }, ['session', 'content']), (a) => {
  const root = rootOf(a); const state = openState(a);
  return WR.writeChunk(root, a.session, a.content, { state, index: a.index, last: !!a.last, allowOversize: !!a.allowOversize });
});

tool('cf_write_resume', 'Show where an interrupted chunked write session stands (next index, lines so far, remaining).', S({ root: str('Workspace directory.'), session: str('Session id.') }), (a) => {
  const root = rootOf(a); const state = openState(a);
  if (a.session) return WR.resumeInfo(root, a.session, { state });
  return { open: WR.listWrites(root, { state }) };
});

tool('cf_write_abort', 'Abort a chunked write session and delete its partial temp file.', S({ root: str('Workspace directory.'), session: str('Session id.') }, ['session']), (a) => {
  const root = rootOf(a); const state = openState(a);
  return WR.abortWrite(root, a.session, { state });
});

tool('cf_write_many', 'Write a file map ({path: content} or [{path, content}]) atomically; optionally only matching paths, no-overwrite mode.', S({ root: str('Workspace directory.'), files: anyObj('Map of path → content, or array of {path, content}.'), only: { type: 'array', items: { type: 'string' }, description: 'Only write paths containing one of these substrings.' }, noOverwrite: bool('Skip existing files.'), taskId: str('Task id.') }, ['files']), (a) => {
  const root = rootOf(a); const state = openState(a);
  return WR.writeMany(root, a.files, { state, only: a.only, noOverwrite: !!a.noOverwrite, taskId: a.taskId });
});

/* ------------------------------------------------------------------ blueprints */
tool('cf_blueprints', 'List built-in project blueprints (complete stack generators).', S(), () => ({ count: BP.count(), blueprints: BP.listBlueprints() }));

tool('cf_blueprint', 'Generate a complete project file map from a blueprint (no files written): express REST API, TypeScript library, FastAPI service, React app, CLI tool, Go service, static HTML site.', S({
  blueprint: str('Blueprint id (see cf_blueprints).'), spec: anyObj('{name, description, entities:[{name, fields:[{name,type,required}]}], commands}'), write: bool('Write the files into root (default false).'), root: str('Workspace directory when write=true.'), noOverwrite: bool('Skip existing files on write.'), maxChunkLines: num('Chunk limit for chunked writes.'),
}, ['blueprint']), (a) => {
  const spec = a.spec || {};
  if (!a.write) {
    const gen = BP.generateBlueprint(a.blueprint, spec);
    return { blueprint: gen.blueprint, name: gen.name, project: gen.project, stats: gen.stats, commands: gen.commands, notes: gen.notes, placeholders: gen.placeholders, files: gen.files.map((f) => ({ path: f.path, lines: f.lines, bytes: f.bytes })), contents: Object.fromEntries(gen.files.map((f) => [f.path, f.content])) };
  }
  const root = rootOf(a); const state = openState(a, { name: spec.name || a.blueprint });
  const r = BP.writeBlueprint(a.blueprint, spec, root, { state, noOverwrite: !!a.noOverwrite, maxChunkLines: a.maxChunkLines });
  return { ...r, files: r.written };
});

/* ------------------------------------------------------------------ state, verify, proofs, schedule, metrics */
tool('cf_state', 'Workspace state snapshot: project, tasks summary, files ledger, locks, pending writes, stats.', S({ root: str('Workspace directory.') }), (a) => { const state = openState(a); const snap = state.snapshot(); snap.recentJournal = state.state.journal.slice(-12); return snap; });

tool('cf_resume', 'Resume info for an interrupted run: open write sessions, ready tasks, files written so far.', S({ root: str('Workspace directory.') }), (a) => {
  const state = openState(a);
  return { snapshot: state.snapshot(), openWrites: WR.listWrites(rootOf(a), { state }), readyTasks: state.readyTasks().map((t) => ({ id: t.id, title: t.title, estimateLines: t.estimateLines })), files: Object.values(state.state.files).slice(-30) };
});

tool('cf_verify', 'Run verification gates: syntax check on tracked files + configured commands; records a hash-chained proof in .forge/proofs.jsonl.', S({ root: str('Workspace directory.'), files: { type: 'array', items: { type: 'string' }, description: 'Files to syntax-check (default: all ledger files).' }, commands: { type: 'array', items: { type: 'string' }, description: 'Shell commands to run (e.g. ["node --test"]).' }, task: str('Task id to tag the proof.'), concurrency: num('Command concurrency (default 3).') }), async (a) => {
  const root = rootOf(a); const state = openState(a);
  return VF.verifyWorkspace(root, { state, files: a.files, commands: a.commands, task: a.task, concurrency: a.concurrency || 3 });
});

tool('cf_syntax', 'Fast syntax gate for files (node --check for JS, JSON.parse for JSON, python -m py_compile for Python).', S({ root: str('Workspace directory.'), files: { type: 'array', items: { type: 'string' }, description: 'Relative file paths.' } }, ['files']), (a) => VF.syntaxCheckMany(rootOf(a), a.files));

tool('cf_proofs', 'List recent proof records (hash-chained) from .forge/proofs.jsonl.', S({ root: str('Workspace directory.'), limit: num('How many (default 10).') }), (a) => { const state = openState(a); return { proofs: VF.readProofs(state, U.clampInt(a.limit, 1, 100, 10)) }; });

tool('cf_schedule', 'Plan a parallel schedule for the saved tasks: dependency waves, workers per wave, estimated wall time at a given seconds-per-chunk.', S({ root: str('Workspace directory.'), concurrency: num('Workers (default state config).'), secondsPerChunk: num('Average seconds per chunk (default 45).'), maxChunkLines: num('Chunk size (default 500).') }), (a) => {
  const state = openState(a); const plan = PL.buildPlan({ name: state.state.project.name }, {});
  const tasks = Object.values(state.state.tasks).length ? Object.values(state.state.tasks) : plan.tasks;
  const concurrency = U.clampInt(a.concurrency, 1, 64, state.state.config.concurrency || 4);
  const waves = []; const done = new Set(); let remaining = tasks.slice();
  let guard = 0;
  while (remaining.length && guard++ < 200) {
    const wave = remaining.filter((t) => (t.dependsOn || []).every((d) => done.has(d)));
    if (!wave.length) break;
    for (const t of wave) done.add(t.id);
    waves.push(wave.map((t) => t.id));
    remaining = remaining.filter((t) => !done.has(t.id));
  }
  const totalLines = tasks.filter((t) => t.kind === 'file').reduce((n, t) => n + (t.estimateLines || 0), 0);
  const chunks = Math.max(1, Math.ceil(totalLines / (a.maxChunkLines || 500)));
  const spc = Number(a.secondsPerChunk) || 45;
  const wallSeconds = waves.reduce((sum, w) => sum + Math.ceil(w.length / concurrency) * spc, 0);
  return { concurrency, waves, waveCount: waves.length, totalLines, chunks, secondsPerChunk: spc, projectedWallSeconds: wallSeconds, projectedWallHuman: MT.formatDuration(wallSeconds * 1000), blockedOrCyclic: remaining.map((t) => t.id), effectiveLinesPerSec: Number((totalLines / Math.max(1, wallSeconds)).toFixed(1)) };
});

tool('cf_metrics', 'Throughput metrics: workspace stats (lines/chunks written, lines per second) or a projection for a target line count.', S({ root: str('Workspace directory.'), totalLines: num('For a projection: total lines to write.'), maxLines: num('Chunk size (default 500).'), concurrency: num('Workers (default 4).'), secondsPerChunk: num('Seconds per chunk (default 45).') }), (a) => {
  if (a.totalLines) return { projection: MT.projectBulkWrite({ totalLines: Number(a.totalLines), maxLines: a.maxLines || 500, concurrency: a.concurrency || 4, secondsPerChunk: a.secondsPerChunk || 45 }) };
  const state = openState(a);
  return { workspace: MT.fromState(state), projectionExample: MT.projectBulkWrite({ totalLines: 100000, maxLines: 500, concurrency: 8, secondsPerChunk: 45 }) };
});

tool('cf_jobs_plan', 'Convert the saved task list into DAG jobs for the scheduler (id, deps, files) and return the queue shape.', S({ root: str('Workspace directory.') }), (a) => {
  const state = openState(a);
  const tasks = Object.values(state.state.tasks);
  const alreadyDone = new Set(tasks.filter((t) => t.status === 'done').map((t) => t.id));
  const jobs = SC.jobsFromPlan({ tasks }).filter((j) => !alreadyDone.has(j.id)).map((j) => ({ id: j.id, title: j.title, deps: j.deps.filter((d) => !alreadyDone.has(d)), files: j.files, kind: j.kind }));
  return { jobCount: jobs.length, jobs };
});

/* ------------------------------------------------------------------ parallel write + analyzers */
tool('cf_write_parallel', 'Write many files at once in parallel: async worker pool, per-file safe chunk assembly (≤ maxChunkLines, up to 5000), sha256 + line verification, atomic rename, one batched state save. Use for 3,000+ line files or hundreds of files in one call.', S({
  root: str('Workspace directory.'),
  files: anyObj('Map {path: content} or array [{path, content}].'),
  concurrency: num('Workers (default 8, max 64).'),
  maxChunkLines: num('Chunk size per file (default 500, max 5000).'),
  only: { type: 'array', items: { type: 'string' }, description: 'Only write paths containing one of these substrings.' },
  noOverwrite: bool('Skip existing files.'),
  taskId: str('Task id stored in the ledger.'),
}, ['files']), async (a) => {
  const root = rootOf(a); const state = openState(a);
  return PW.writeFilesParallel(root, a.files, { state, concurrency: a.concurrency || 8, maxChunkLines: a.maxChunkLines || state.state.config.maxChunkLines || 500, only: a.only, noOverwrite: !!a.noOverwrite, taskId: a.taskId });
});

tool('cf_depgraph', 'Module dependency graph of a workspace (JS/TS import+require, Python import, Go imports): edges, external packages, cycles, topological order (deps first), orphans, unresolved imports.', S({ root: str('Workspace directory.'), files: { type: 'array', items: { type: 'string' }, description: 'Optional explicit file list (workspace-relative).' } }), (a) => {
  const root = rootOf(a);
  const g = DG.buildGraph(root, { files: a.files ? a.files.map((f) => path.resolve(root, f)) : undefined });
  return { root: g.root, stats: g.stats, external: g.external, cycles: g.cycles, orphans: g.orphans, unresolved: g.unresolved, topoOrder: g.topoOrder, edges: g.edges };
});

tool('cf_codemetrics', 'Code quality metrics for files or the whole workspace: lines/code/comment/blank, functions, classes, decision points + per-function cyclomatic estimate, TODOs, long lines, by-language and by-directory totals.', S({ root: str('Workspace directory.'), files: { type: 'array', items: { type: 'string' }, description: 'Optional file list instead of the whole workspace.' }, top: num('Top N lists (default 15).'), includeFiles: bool('Include per-file metrics array.') }), (a) => {
  const root = rootOf(a);
  const out = CM.analyzeWorkspace(root, { files: a.files ? a.files.map((f) => path.resolve(root, f)) : undefined, top: a.top || 15, includeFiles: !!a.includeFiles });
  return out;
});

tool('cf_semver', 'Semantic versioning 2.0: parse, compare, bump (major|minor|patch|premajor|preminor|prepatch|prerelease), satisfies(version, range), sort, maxSatisfying. Ranges: ^ ~ >= <= > < = x * (space = AND, || = OR, hyphen).', S({
  op: str('parse|compare|bump|satisfies|sort|maxSatisfying', { enum: ['parse', 'compare', 'bump', 'satisfies', 'sort', 'maxSatisfying'] }),
  version: str('Version (or first version for compare).'),
  other: str('Second version for compare.'),
  versions: { type: 'array', items: { type: 'string' }, description: 'Version list for sort/maxSatisfying.' },
  range: str('Range for satisfies/maxSatisfying.'),
  type: str('Bump type.', { enum: ['major', 'minor', 'patch', 'premajor', 'preminor', 'prepatch', 'prerelease'] }),
  preid: str('Prerelease identifier (default beta).'),
}, ['op']), (a) => {
  switch (a.op) {
    case 'parse': return { version: a.version, parsed: SV.parse(a.version), valid: SV.valid(a.version) };
    case 'compare': return { a: a.version, b: a.other, result: SV.compare(a.version, a.other) };
    case 'bump': return { version: a.version, type: a.type || 'patch', next: SV.bump(a.version, a.type || 'patch', a.preid) };
    case 'satisfies': return { version: a.version, range: a.range, satisfies: SV.satisfies(a.version, a.range) };
    case 'sort': return { sorted: SV.sortVersions(a.versions || []), descending: SV.sortVersions(a.versions || [], true) };
    case 'maxSatisfying': return { range: a.range, max: SV.maxSatisfying(a.versions || [], a.range) };
    default: throw new Error(`unknown semver op: ${a.op}`);
  }
});

/* ------------------------------------------------------------------ public API */
const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));
function listTools() { return TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })); }
async function callTool(name, args) {
  const t = TOOL_MAP.get(name);
  if (!t) throw new Error(`unknown tool: ${name}. Available: ${TOOLS.map((x) => x.name).join(', ')}`);
  return t.handler(args || {});
}

module.exports = { VERSION, TOOLS, TOOL_MAP, listTools, callTool };
