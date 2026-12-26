'use strict';
/**
 * codeforge/planner.cjs — turn a spec (object or markdown/text) into a deterministic task plan.
 *
 * Plan = ordered list of tasks with ids, file paths, dependencies, phases, owners and line estimates.
 * The plan is the input for the scheduler (parallel workers) and for blueprint generators.
 */
const U = require('./util.cjs');

const STACKS = [
  { id: 'nextjs', detect: /\b(next\.?js|app router|nextjs)\b/i, kind: 'fullstack', language: 'javascript', test: 'vitest', build: 'next build' },
  { id: 'react-vite', detect: /\b(react|vite|jsx|tsx|spa)\b/i, kind: 'frontend', language: 'javascript', test: 'vitest', build: 'vite build' },
  { id: 'vue-vite', detect: /\b(vue|nuxt|sfc)\b/i, kind: 'frontend', language: 'javascript', test: 'vitest', build: 'vite build' },
  { id: 'sveltekit', detect: /\b(svelte|sveltekit)\b/i, kind: 'frontend', language: 'javascript', test: 'vitest', build: 'vite build' },
  { id: 'express-api', detect: /\b(express|rest api|node api|fastify)\b/i, kind: 'backend', language: 'javascript', test: 'node --test', build: '' },
  { id: 'fastapi', detect: /\b(fastapi|python api)\b/i, kind: 'backend', language: 'python', test: 'pytest', build: '' },
  { id: 'django', detect: /\bdjango\b/i, kind: 'fullstack', language: 'python', test: 'pytest', build: '' },
  { id: 'flask', detect: /\bflask\b/i, kind: 'backend', language: 'python', test: 'pytest', build: '' },
  { id: 'go-service', detect: /\bgolang\b|\bgo (service|api|cli|module)\b/i, kind: 'backend', language: 'go', test: 'go test ./...', build: 'go build ./...' },
  { id: 'rust-cli', detect: /\brust\b|\bcargo\b/i, kind: 'cli', language: 'rust', test: 'cargo test', build: 'cargo build' },
  { id: 'ts-library', detect: /\b(typescript library|npm package|sdk|logger|parser|utility library)\b/i, kind: 'library', language: 'typescript', test: 'vitest', build: 'tsc --noEmit' },
  { id: 'html-static', detect: /\b(static site|landing page|html only)\b/i, kind: 'static', language: 'html', test: '', build: '' },
  { id: 'cli-tool', detect: /\b(cli|command line tool|command-line)\b/i, kind: 'cli', language: 'javascript', test: 'node --test', build: '' },
];

function detectStack(text) {
  const t = String(text || '');
  for (const s of STACKS) if (s.detect.test(t)) return s;
  return { id: 'ts-library', detect: null, kind: 'library', language: 'typescript', test: 'vitest', build: 'tsc --noEmit' };
}

/** Parse a plain-text/markdown spec into a structured object. Tolerant: every section optional. */
function parseSpec(input) {
  if (input && typeof input === 'object') {
    const o = { ...input, name: input.name || 'project' };
    o.features = Array.isArray(o.features) ? o.features : [];
    o.files = Array.isArray(o.files) ? o.files : [];
    o.constraints = Array.isArray(o.constraints) ? o.constraints : [];
    o.entities = (Array.isArray(o.entities) ? o.entities : []).map((e) => (typeof e === 'string' ? parseEntityLine(e) : e)).filter((e) => e && e.name);
    return o;
  }
  const text = String(input || '');
  const spec = { name: 'project', goal: '', stack: '', features: [], files: [], entities: [], constraints: [], raw: text };
  const lines = text.split(/\r?\n/);
  let section = '';
  let titleTaken = false;
  for (const raw of lines) {
    const line = raw.trim(); if (!line) continue;
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) {
      section = h[2].toLowerCase();
      if (/^(project|name|title)\b/.test(section)) { spec.name = U.slug(h[2].replace(/^(project|name|title)[:\s-]*/i, '')) || spec.name; titleTaken = true; continue; }
      // first H1 is the document title → becomes the project name unless a section word
      if (h[1].length === 1 && !titleTaken && spec.name === 'project' && !/^(features?|requirements?|entities|files|constraints?|rules?)\b/.test(section)) { spec.name = U.slug(h[2]) || spec.name; titleTaken = true; }
      continue;
    }
    const kv = /^(name|goal|stack|framework|language|description)\s*[:=]\s*(.+)$/i.exec(line);
    if (kv) { const k = kv[1].toLowerCase(); if (k === 'name') spec.name = U.slug(kv[2]); else spec[k === 'framework' ? 'stack' : k === 'language' ? 'stack' : k] = kv[2].trim(); continue; }
    const bullet = /^[-*+]\s+(.*)$/.exec(line) || /^\d+[.)]\s+(.*)$/.exec(line);
    if (bullet) {
      const item = bullet[1].trim();
      if (/^file:\s*/i.test(item) || /^(src|app|lib|test|tests|docs)\//i.test(item)) spec.files.push(item.replace(/^file:\s*/i, '').split(/\s+[—-]\s+|\s+#/)[0].trim());
      else if (/^entity\s*:\s*/i.test(item)) spec.entities.push(parseEntityLine(item.replace(/^entity\s*:\s*/i, '')));
      else if (section.includes('feature') || section.includes('requirement') || !section) spec.features.push(item);
      else if (section.includes('constraint') || section.includes('rule')) spec.constraints.push(item);
      else spec.features.push(item);
      continue;
    }
    if (!spec.goal) spec.goal = line;
  }
  if (!spec.stack) spec.stack = text.slice(0, 400);
  return spec;
}

/** "User: id, name:string, email:string(unique), createdAt:date" → entity object. */
function parseEntityLine(line) {
  const text = String(line || '').trim();
  const m = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(text);
  const bare = m ? null : /^([A-Za-z][\w-]*)/.exec(text);
  const name = U.pascal(m ? m[1] : bare ? bare[1] : 'Item');
  const fieldText = m ? m[2] : '';
  const fields = fieldText.split(/[;,]/).map((f) => f.trim()).filter(Boolean).map((f) => {
    const fm = /^([A-Za-z_][\w]*)\s*(?::\s*([\w<>[\]|]+))?\s*(\(.*\))?$/.exec(f);
    if (!fm) return null;
    const fname = fm[1]; const ftype = (fm[2] || (fname.toLowerCase() === 'id' ? 'id' : 'string')).toLowerCase();
    return { name: fname, type: normalizeFieldType(ftype), required: !/optional|nullable|\?/.test((fm[3] || '') + ftype), unique: /unique/.test(fm[3] || ''), raw: ftype };
  }).filter(Boolean);
  return { name: U.pascal(name), table: U.kebab(name).replace(/-/g, '_') + 's', fields };
}

function normalizeFieldType(t) {
  if (/^int|integer|bigint/.test(t)) return 'integer';
  if (/^float|double|decimal|number|numeric/.test(t)) return 'number';
  if (/^bool/.test(t)) return 'boolean';
  if (/^date|time|timestamp/.test(t)) return 'date';
  if (/^uuid|id$/.test(t)) return 'id';
  if (/^json|object|array/.test(t)) return 'json';
  if (/^text|long/.test(t)) return 'text';
  return 'string';
}

/** Build task graph from structured spec. Deterministic ids and order. */
function buildPlan(input, opts = {}) {
  const spec = parseSpec(input);
  const stack = opts.stack || detectStack(`${spec.stack || ''} ${spec.raw || ''}`);
  const name = U.slug(spec.name || opts.name || 'project');
  const tasks = [];
  const add = (t) => { tasks.push({ estimateLines: 60, dependsOn: [], ...t }); return t; };

  add({ id: 'plan', title: 'Project plan & structure', kind: 'plan', phase: 0, files: [], estimateLines: 20, meta: { stack: stack.id, spec: { name, goal: spec.goal, features: spec.features.length, entities: spec.entities.length } } });

  const baseFiles = [
    { id: 'pkg', title: 'Package manifest & config', path: 'package.json', phase: 1, dependsOn: ['plan'], estimateLines: 40 },
    { id: 'readme', title: 'README', path: 'README.md', phase: 1, dependsOn: ['plan'], estimateLines: 90 },
    { id: 'gitignore', title: 'Git ignore', path: '.gitignore', phase: 1, dependsOn: ['plan'], estimateLines: 15 },
  ];
  for (const f of baseFiles) add({ ...f, kind: 'file', files: [f.path] });

  for (const ent of spec.entities) {
    const slugE = U.kebab(ent.name);
    add({ id: `entity-${slugE}-model`, title: `${ent.name} model`, kind: 'file', path: `src/models/${slugE}.js`, phase: 2, dependsOn: ['pkg'], files: [`src/models/${slugE}.js`], estimateLines: 90, meta: { generator: 'model', entity: ent } });
    add({ id: `entity-${slugE}-routes`, title: `${ent.name} routes`, kind: 'file', path: `src/routes/${slugE}.js`, phase: 3, dependsOn: [`entity-${slugE}-model`], files: [`src/routes/${slugE}.js`], estimateLines: 140, meta: { generator: 'routes', entity: ent } });
    add({ id: `entity-${slugE}-tests`, title: `${ent.name} tests`, kind: 'file', path: `test/${slugE}.test.js`, phase: 4, dependsOn: [`entity-${slugE}-routes`], files: [`test/${slugE}.test.js`], estimateLines: 120, meta: { generator: 'tests', entity: ent } });
  }
  for (const f of spec.files) add({ id: 'file:' + U.slug(f), title: f, kind: 'file', path: f, phase: 2, dependsOn: ['pkg'], files: [f], estimateLines: 80, meta: { generator: 'custom' } });
  add({ id: 'verify', title: 'Run verification gates', kind: 'check', phase: 5, dependsOn: tasks.filter((t) => t.kind === 'file').map((t) => t.id), files: [], estimateLines: 10, meta: { commands: [stack.test, stack.build].filter(Boolean) } });

  const phases = [...new Set(tasks.map((t) => t.phase))].sort((a, b) => a - b).map((p) => ({ phase: p, tasks: tasks.filter((t) => t.phase === p).map((t) => t.id) }));
  const byId = Object.fromEntries(tasks.map((t) => [t.id, t]));
  const lines = tasks.reduce((n, t) => n + (t.estimateLines || 0), 0);
  return {
    project: { name, goal: spec.goal || '', stack: stack.id, kind: stack.kind, language: stack.language, testCommand: stack.test, buildCommand: stack.build },
    spec: { features: spec.features, entities: spec.entities, filesRequested: spec.files, constraints: spec.constraints },
    tasks, byId, phases,
    stats: { tasks: tasks.length, files: tasks.filter((t) => t.kind === 'file').length, phases: phases.length, estimateLines: lines },
    createdAt: U.nowIso(),
  };
}

/** Estimate the number of chunked writes a plan needs at maxLines per chunk. */
function estimateChunks(plan, maxLines = 500) {
  let chunks = 0;
  for (const t of plan.tasks) if (t.kind === 'file') chunks += Math.max(1, Math.ceil((t.estimateLines || 0) / maxLines));
  return chunks;
}

/** Worker brief text for a single task (self-contained prompt block for a coding agent). */
function taskBrief(plan, taskId, opts = {}) {
  const t = plan.byId ? plan.byId[taskId] : plan.tasks.find((x) => x.id === taskId);
  if (!t) throw new Error(`unknown task: ${taskId}`);
  const maxLines = opts.maxChunkLines || 500;
  const owner = opts.owner || 'worker';
  const L = [
    `# Task ${t.id} — ${t.title}`,
    `Project: ${plan.project.name} (${plan.project.stack}, ${plan.project.language})`,
    `Owner: ${owner} · Phase: ${t.phase} · Depends on: ${(t.dependsOn || []).join(', ') || 'none'}`,
    t.path ? `File: ${t.path}` : 'Files: —',
    t.estimateLines ? `Estimated lines: ~${t.estimateLines}${t.estimateLines > maxLines ? ` (write in ${Math.ceil(t.estimateLines / maxLines)} chunks of ≤${maxLines} lines)` : ''}` : '',
    '',
    '## Contract',
    '- Only write the files listed above. Do not touch other files (file ownership is exclusive).',
    '- Use the codeforge chunked writer: begin → write chunk 1..N (≤' + maxLines + ' lines each) → finalize (hash verified).',
    '- After writing, run the verification command and report PASS/FAIL with the real output.',
    '',
    '## Done means',
    '- File exists, syntax valid, tests/commands pass, no TODOs or placeholders.',
  ].filter(Boolean);
  if (t.meta && t.meta.entity) L.push('', `## Entity: ${t.meta.entity.name}`, 'Fields: ' + t.meta.entity.fields.map((f) => `${f.name}:${f.type}`).join(', '));
  return L.join('\n');
}

module.exports = { STACKS, detectStack, parseSpec, parseEntityLine, normalizeFieldType, buildPlan, estimateChunks, taskBrief };
